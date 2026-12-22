package service

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDownloadPromptAuditMediaFileAndSignedURL(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(promptAuditMediaDirEnv, dir)
	previousSecret := common.SessionSecret
	common.SessionSecret = "test-session-secret"
	t.Cleanup(func() { common.SessionSecret = previousSecret })

	payload := []byte("fake-mp4-payload")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(payload)
	}))
	defer server.Close()

	path, err := downloadPromptAuditMediaFile(context.Background(), server.Client(), server.URL+"/video.mp4", dir, "task_demo", 1024*1024)
	require.NoError(t, err)
	assert.Equal(t, filepath.Join(dir, "task_demo.mp4"), path)
	got, err := os.ReadFile(path)
	require.NoError(t, err)
	assert.Equal(t, payload, got)

	found, ok := PromptAuditMediaFilePath("task_demo")
	require.True(t, ok)
	assert.Equal(t, path, found)
	assert.Equal(t, "video/mp4", PromptAuditMediaContentType(found))

	signed := PromptAuditMediaURL("task_demo")
	require.True(t, strings.HasPrefix(signed, promptAuditMediaURLPrefix+"task_demo?"))
	parsed, err := url.Parse(signed)
	require.NoError(t, err)
	exp := parsed.Query().Get("exp")
	sig := parsed.Query().Get("sig")
	assert.True(t, VerifyPromptAuditMediaSignature("task_demo", exp, sig))
	assert.False(t, VerifyPromptAuditMediaSignature("task_other", exp, sig))
	assert.False(t, VerifyPromptAuditMediaSignature("task_demo", exp, sig[:len(sig)-1]+"0"))
	assert.False(t, VerifyPromptAuditMediaSignature("task_demo", "1", sig))
	assert.Empty(t, PromptAuditMediaURL("task_missing"))
	assert.Empty(t, PromptAuditMediaURL("../escape"))

	// A task id with path characters is never accepted.
	_, ok = PromptAuditMediaFilePath("../task_demo")
	assert.False(t, ok)

	// Expired signature.
	expired := time.Now().Add(-time.Minute).Unix()
	expiredSig := promptAuditMediaSignature("task_demo", expired)
	assert.False(t, VerifyPromptAuditMediaSignature("task_demo", "1", expiredSig))
}

func TestDownloadPromptAuditMediaFileRejectsBadResponses(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(promptAuditMediaDirEnv, dir)

	htmlServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte("<html>expired</html>"))
	}))
	defer htmlServer.Close()
	_, err := downloadPromptAuditMediaFile(context.Background(), htmlServer.Client(), htmlServer.URL+"/v.mp4", dir, "task_html", 1024)
	require.Error(t, err)

	bigServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("0123456789"))
	}))
	defer bigServer.Close()
	_, err = downloadPromptAuditMediaFile(context.Background(), bigServer.Client(), bigServer.URL+"/v.mp4", dir, "task_big", 4)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "exceeds")

	_, ok := PromptAuditMediaFilePath("task_html")
	assert.False(t, ok)
	_, ok = PromptAuditMediaFilePath("task_big")
	assert.False(t, ok)

	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	assert.Empty(t, entries, "failed downloads must not leave temp files behind")
}
