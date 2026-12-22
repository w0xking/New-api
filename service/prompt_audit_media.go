package service

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

// Prompt-audit media archive: generated videos are served by the upstream as
// short-lived signed URLs, so on task completion we copy the file locally.
// The audit list keeps the original result_url and adds a signed, short-lived
// local_media_url whenever the archive exists.

const (
	promptAuditMediaURLPrefix   = "/prompt-audit-media/"
	promptAuditMediaURLKey      = "prompt-audit-media-v1:"
	promptAuditMediaURLTTL      = 6 * time.Hour
	promptAuditMediaDirEnv      = "PROMPT_AUDIT_MEDIA_DIR"
	promptAuditMediaMaxMBEnv    = "PROMPT_AUDIT_MEDIA_MAX_MB"
	promptAuditMediaTimeoutEnv  = "PROMPT_AUDIT_MEDIA_TIMEOUT_SECONDS"
	promptAuditMediaDefaultMB   = 200
	promptAuditMediaDefaultSecs = 300
)

var promptAuditTaskIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

var promptAuditMediaExtensions = []string{".mp4", ".webm", ".mov", ".m4v"}

var (
	promptAuditMediaMu      sync.Mutex
	promptAuditMediaPending = map[string]struct{}{}
)

func init() {
	model.SetPromptAuditMediaSaver(savePromptAuditTaskMediaAsync)
}

func promptAuditSaveMediaEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PROMPT_AUDIT_SAVE_MEDIA"))) {
	case "0", "false", "no", "off":
		return false
	default:
		return true
	}
}

func promptAuditMediaDir() string {
	if dir := strings.TrimSpace(os.Getenv(promptAuditMediaDirEnv)); dir != "" {
		return dir
	}
	if dbPath := strings.TrimSpace(common.SQLitePath); dbPath != "" {
		path := dbPath
		if i := strings.IndexByte(path, '?'); i >= 0 {
			path = path[:i]
		}
		path = strings.TrimPrefix(path, "file:")
		if path != "" && !strings.EqualFold(path, ":memory:") {
			if abs, err := filepath.Abs(filepath.Dir(path)); err == nil {
				return filepath.Join(abs, "prompt-audit-media")
			}
		}
	}
	return filepath.Join("data", "prompt-audit-media")
}

func promptAuditMediaMaxBytes() int64 {
	if raw := strings.TrimSpace(os.Getenv(promptAuditMediaMaxMBEnv)); raw != "" {
		if mb, err := strconv.ParseInt(raw, 10, 64); err == nil && mb > 0 {
			return mb * 1024 * 1024
		}
	}
	return promptAuditMediaDefaultMB * 1024 * 1024
}

func promptAuditMediaTimeout() time.Duration {
	if raw := strings.TrimSpace(os.Getenv(promptAuditMediaTimeoutEnv)); raw != "" {
		if secs, err := strconv.Atoi(raw); err == nil && secs > 0 {
			return time.Duration(secs) * time.Second
		}
	}
	return promptAuditMediaDefaultSecs * time.Second
}

func isValidPromptAuditTaskID(taskID string) bool {
	return promptAuditTaskIDPattern.MatchString(taskID)
}

func isPromptAuditSelfMediaPath(path string) bool {
	if path == "" {
		return false
	}
	if strings.HasPrefix(path, promptAuditMediaURLPrefix) {
		return true
	}
	if strings.HasPrefix(path, "/v1/videos/") && strings.HasSuffix(path, "/content") {
		return true
	}
	return strings.HasPrefix(path, "/v1/tasks/") && strings.Contains(path, "/artifacts/") && strings.HasSuffix(path, "/content")
}

func validatePromptAuditMediaSourceURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return nil, err
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" || parsed.Host == "" {
		return nil, errors.New("unsupported media url")
	}
	if isPromptAuditSelfMediaPath(parsed.Path) {
		return nil, errors.New("refusing to archive the gateway's own media proxy url")
	}
	if err := ValidateSSRFProtectedFetchURL(parsed.String()); err != nil {
		return nil, err
	}
	return parsed, nil
}

func claimPromptAuditMediaDownload(taskID string) bool {
	promptAuditMediaMu.Lock()
	defer promptAuditMediaMu.Unlock()
	if _, ok := promptAuditMediaPending[taskID]; ok {
		return false
	}
	promptAuditMediaPending[taskID] = struct{}{}
	return true
}

func releasePromptAuditMediaDownload(taskID string) {
	promptAuditMediaMu.Lock()
	delete(promptAuditMediaPending, taskID)
	promptAuditMediaMu.Unlock()
}

func savePromptAuditTaskMediaAsync(taskID, sourceURL string) {
	if !promptAuditSaveMediaEnabled() || !isValidPromptAuditTaskID(taskID) {
		return
	}
	if _, ok := PromptAuditMediaFilePath(taskID); ok {
		return
	}
	// Tasks submitted while prompt audit was off have no row to attach to.
	if !model.PromptAuditTaskExists(taskID) {
		return
	}
	parsed, err := validatePromptAuditMediaSourceURL(sourceURL)
	if err != nil {
		common.SysError(common.LogText("prompt audit: skip archiving media for task %s: %s", taskID, err.Error()))
		return
	}
	if !claimPromptAuditMediaDownload(taskID) {
		return
	}
	go func() {
		defer releasePromptAuditMediaDownload(taskID)
		if _, ok := PromptAuditMediaFilePath(taskID); ok {
			return
		}
		dir := promptAuditMediaDir()
		maxBytes := promptAuditMediaMaxBytes()
		ctx, cancel := context.WithTimeout(context.Background(), promptAuditMediaTimeout())
		defer cancel()
		client := promptAuditMediaHTTPClient()

		var lastErr error
		for attempt := 0; attempt < 2; attempt++ {
			path, err := downloadPromptAuditMediaFile(ctx, client, parsed.String(), dir, taskID, maxBytes)
			if err == nil {
				info, _ := os.Stat(path)
				size := int64(0)
				if info != nil {
					size = info.Size()
				}
				common.SysLog(common.LogText("prompt audit: archived media task=%s bytes=%d file=%s", taskID, size, path))
				return
			}
			lastErr = err
			if attempt == 0 {
				select {
				case <-ctx.Done():
					common.SysError(common.LogText("prompt audit: archive media failed task=%s error=%s", taskID, ctx.Err().Error()))
					return
				case <-time.After(3 * time.Second):
				}
			}
		}
		if lastErr != nil {
			common.SysError(common.LogText("prompt audit: archive media failed task=%s error=%s", taskID, lastErr.Error()))
		}
	}()
}

func promptAuditMediaHTTPClient() *http.Client {
	base := GetSSRFProtectedHTTPClient()
	if base == nil {
		base = GetHttpClient()
	}
	if base == nil {
		return &http.Client{}
	}
	client := *base
	return &client
}

func promptAuditMediaExtension(contentType string) string {
	switch strings.ToLower(strings.TrimSpace(contentType)) {
	case "video/webm":
		return ".webm"
	case "video/quicktime":
		return ".mov"
	case "video/x-m4v", "video/m4v":
		return ".m4v"
	default:
		return ".mp4"
	}
}

// downloadPromptAuditMediaFile streams the remote media into dir/<taskID>.<ext>
// atomically. It is separate from the async wrapper so it can be tested with
// a local HTTP server and client.
func downloadPromptAuditMediaFile(ctx context.Context, client *http.Client, rawURL, dir, taskID string, maxBytes int64) (string, error) {
	if client == nil {
		return "", errors.New("nil http client")
	}
	if !isValidPromptAuditTaskID(taskID) {
		return "", errors.New("invalid task id")
	}
	if maxBytes <= 0 {
		maxBytes = promptAuditMediaDefaultMB * 1024 * 1024
	}
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return "", errors.New("unsupported media url")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("create media dir: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "video/*,*/*;q=0.8")
	req.Header.Set("User-Agent", "new-api-prompt-audit-archiver")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("upstream status %d", resp.StatusCode)
	}
	if resp.ContentLength > maxBytes {
		return "", fmt.Errorf("media exceeds %d bytes", maxBytes)
	}
	contentType := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if contentType == "text/html" || strings.HasPrefix(contentType, "text/") || strings.HasPrefix(contentType, "application/json") {
		return "", fmt.Errorf("unexpected content type %q", contentType)
	}

	tmp, err := os.CreateTemp(dir, taskID+".*.part")
	if err != nil {
		return "", fmt.Errorf("create temp file: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	n, copyErr := io.Copy(tmp, io.LimitReader(resp.Body, maxBytes+1))
	closeErr := tmp.Close()
	if copyErr != nil {
		return "", copyErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	if n == 0 {
		return "", errors.New("empty media body")
	}
	if n > maxBytes {
		return "", fmt.Errorf("media exceeds %d bytes", maxBytes)
	}
	_ = os.Chmod(tmpName, 0o644)

	finalPath := filepath.Join(dir, taskID+promptAuditMediaExtension(contentType))
	if err := os.Rename(tmpName, finalPath); err != nil {
		if _, statErr := os.Stat(finalPath); statErr == nil {
			return finalPath, nil
		}
		return "", fmt.Errorf("store media file: %w", err)
	}
	cleanup = false
	return finalPath, nil
}

// PromptAuditMediaFilePath returns the archived file for taskID when present.
func PromptAuditMediaFilePath(taskID string) (string, bool) {
	if !isValidPromptAuditTaskID(taskID) {
		return "", false
	}
	dir := promptAuditMediaDir()
	for _, ext := range promptAuditMediaExtensions {
		path := filepath.Join(dir, taskID+ext)
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			return path, true
		}
	}
	return "", false
}

// PromptAuditMediaContentType maps an archived file extension to its MIME type.
func PromptAuditMediaContentType(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".m4v":
		return "video/x-m4v"
	default:
		return "video/mp4"
	}
}

func promptAuditMediaSignature(taskID string, exp int64) string {
	key := []byte(promptAuditMediaURLKey + common.SessionSecret)
	return common.GenerateHMACWithKey(key, fmt.Sprintf("%s|%d", taskID, exp))
}

// PromptAuditMediaURL returns a short-lived signed URL for the archived media
// of taskID, or empty when no archived file exists.
func PromptAuditMediaURL(taskID string) string {
	if _, ok := PromptAuditMediaFilePath(taskID); !ok {
		return ""
	}
	exp := time.Now().Add(promptAuditMediaURLTTL).Unix()
	sig := promptAuditMediaSignature(taskID, exp)
	return fmt.Sprintf("%s%s?exp=%d&sig=%s", promptAuditMediaURLPrefix, url.PathEscape(taskID), exp, sig)
}

// VerifyPromptAuditMediaSignature validates a signed media URL query.
func VerifyPromptAuditMediaSignature(taskID, expRaw, sig string) bool {
	if !isValidPromptAuditTaskID(taskID) || expRaw == "" || sig == "" {
		return false
	}
	exp, err := strconv.ParseInt(expRaw, 10, 64)
	if err != nil || exp < time.Now().Unix() {
		return false
	}
	expected := promptAuditMediaSignature(taskID, exp)
	return subtle.ConstantTimeCompare([]byte(expected), []byte(strings.ToLower(sig))) == 1
}
