package model

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"

	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
)

// PromptAudit stores the complete request (including conversation messages)
// and the reply a client exchanged with the relay API, for post-hoc auditing.
// It is intentionally kept separate from the billing-oriented `logs` table.
type PromptAudit struct {
	Id               int64  `json:"id" gorm:"primaryKey;autoIncrement"`
	CreatedAt        int64  `json:"created_at" gorm:"index;not null"`
	UserId           int    `json:"user_id" gorm:"index"`
	Username         string `json:"username" gorm:"index;default:''"`
	TokenId          int    `json:"token_id" gorm:"index"`
	TokenName        string `json:"token_name" gorm:"index;default:''"`
	Model            string `json:"model" gorm:"index;default:''"`
	RequestId        string `json:"request_id" gorm:"index;default:''"`
	Ip               string `json:"ip" gorm:"default:''"`
	Path             string `json:"path" gorm:"default:''"`
	Format           string `json:"format" gorm:"default:''"`
	Status           int    `json:"status" gorm:"default:0"`
	PromptTokens     int    `json:"prompt_tokens" gorm:"default:0"`
	CompletionTokens int    `json:"completion_tokens" gorm:"default:0"`
	Quota            int    `json:"quota" gorm:"default:0"`
	RequestJson      string `json:"request_json" gorm:"type:text"`
	ResponseJson     string `json:"response_json" gorm:"type:text"`
	ReplyText        string `json:"reply_text" gorm:"type:text"`
}

func (PromptAudit) TableName() string {
	return "prompt_audit"
}

// PROMPT_AUDIT_ENABLED=false turns the recorder off without a rebuild.
var promptAuditEnabled = func() bool {
	v := os.Getenv("PROMPT_AUDIT_ENABLED")
	return v == "" || v == "1" || v == "true" || v == "True"
}()

// PROMPT_AUDIT_MAX_BYTES caps stored request and reply text (default 512 KiB).
var promptAuditMaxBytes = func() int {
	v := os.Getenv("PROMPT_AUDIT_MAX_BYTES")
	if n, err := strconv.Atoi(v); err == nil && n > 0 {
		return n
	}
	return 512 * 1024
}()

// promptAuditWriter passes everything to the client unchanged and keeps a
// bounded copy of the response for the audit record. It is installed as the
// innermost writer so plugin writers layered on top still flow through it.
type promptAuditWriter struct {
	gin.ResponseWriter
	mu  sync.Mutex
	buf []byte
	max int
}

func (w *promptAuditWriter) keep(data []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) < w.max {
		w.buf = append(w.buf, data[:min(len(data), w.max-len(w.buf))]...)
	}
}

func (w *promptAuditWriter) Write(data []byte) (int, error) {
	n, err := w.ResponseWriter.Write(data)
	if n > 0 {
		w.keep(data[:n])
	}
	return n, err
}

func (w *promptAuditWriter) WriteString(s string) (int, error) {
	n, err := w.ResponseWriter.WriteString(s)
	if n > 0 {
		w.keep([]byte(s[:n]))
	}
	return n, err
}

// Unwrap lets http.ResponseController reach the connection.
func (w *promptAuditWriter) Unwrap() gin.ResponseWriter {
	return w.ResponseWriter
}

// extractToolCalls pulls tool-call names and arguments out of one response chunk.
// Streaming SSE delivers a tool call in pieces: the function name arrives in the
// first chunk and arguments are concatenated across several chunks, so callers
// accumulate the returned fragments by index before rendering them.
func extractToolCalls(j gjson.Result) []string {
	var out []string
	for _, choice := range j.Get("choices").Array() {
		for _, tc := range choice.Get("delta.tool_calls").Array() {
			name := tc.Get("function.name").String()
			args := tc.Get("function.arguments").String()
			if name == "" && args == "" {
				continue
			}
			parts := make([]string, 0, 2)
			if name != "" {
				parts = append(parts, "name="+name)
			}
			if args != "" {
				parts = append(parts, "args="+args)
			}
			out = append(out, strings.Join(parts, " "))
		}
	}
	return out
}

// renderToolCalls turns accumulated tool-call fragments into a readable label.
// Fragments with the same name are merged and their arguments concatenated.
func renderToolCalls(fragments []string) string {
	if len(fragments) == 0 {
		return ""
	}
	var names []string
	var args strings.Builder
	for _, f := range fragments {
		if strings.HasPrefix(f, "name=") {
			n := strings.TrimPrefix(f, "name=")
			found := false
			for _, x := range names {
				if x == n {
					found = true
					break
				}
			}
			if !found {
				names = append(names, n)
			}
		} else if strings.HasPrefix(f, "args=") {
			args.WriteString(strings.TrimPrefix(f, "args="))
		}
	}
	label := strings.Join(names, ", ")
	if label == "" {
		label = "tool"
	}
	a := strings.TrimSpace(args.String())
	if a != "" {
		if len(a) > 400 {
			a = a[:400] + "..."
		}
		return "[调用工具 " + label + "] " + a
	}
	return "[调用工具 " + label + "]"
}

// extractReplyText pulls readable answer text out of a captured response body,
// covering streaming SSE and non-stream JSON of the common relay formats.
// When a turn contains only tool calls (no assistant text), it renders a
// readable [调用工具 ...] label so the audit row is not shown as empty.
func extractReplyText(body []byte) string {
	s := strings.TrimSpace(string(body))
	if s == "" {
		return ""
	}
	if strings.Contains(s, "data:") || strings.HasPrefix(s, "event:") {
		var b strings.Builder
		var toolFragments []string
		for _, line := range strings.Split(s, "\n") {
			line = strings.TrimSpace(line)
			if !strings.HasPrefix(line, "data:") {
				continue
			}
			data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
			if data == "" || data == "[DONE]" || !gjson.Valid(data) {
				continue
			}
			j := gjson.Parse(data)
			for _, path := range []string{"choices.0.delta.content", "delta.text", "delta", "candidates.0.content.parts.0.text"} {
				if c := j.Get(path); c.Exists() && c.Type == gjson.String {
					b.WriteString(c.Str)
					break
				}
			}
			toolFragments = append(toolFragments, extractToolCalls(j)...)
		}
		if b.Len() > 0 {
			return b.String()
		}
		return renderToolCalls(toolFragments)
	}
	if gjson.Valid(s) {
		j := gjson.Parse(s)
		// OpenAI whole answer; content may be a string or a parts array.
		if c := j.Get("choices.0.message.content"); c.Exists() {
			if c.Type == gjson.String && c.Str != "" {
				return c.Str
			}
			if c.IsArray() {
				var b strings.Builder
				for _, part := range c.Array() {
					if t := part.Get("text"); t.Exists() {
						b.WriteString(t.Str)
					}
				}
				if b.Len() > 0 {
					return b.String()
				}
			}
		}
		for _, path := range []string{"content.0.text", "candidates.0.content.parts.0.text"} {
			if c := j.Get(path); c.Exists() && c.Type == gjson.String && c.Str != "" {
				return c.Str
			}
		}
		if c := j.Get("error.message"); c.Exists() && c.Type == gjson.String {
			return "[ERROR] " + c.Str
		}
		// Non-stream tool-call only response.
		var whole []string
		for _, choice := range j.Get("choices").Array() {
			for _, tc := range choice.Get("message.tool_calls").Array() {
				name := tc.Get("function.name").String()
				args := tc.Get("function.arguments").String()
				entry := "[调用工具"
				if name != "" {
					entry += " " + name
				}
				entry += "]"
				if args != "" {
					if len(args) > 400 {
						args = args[:400] + "..."
					}
					entry += " " + args
				}
				whole = append(whole, entry)
			}
		}
		if len(whole) > 0 {
			return strings.Join(whole, "\n")
		}
		return s
	}
	return s
}

// PromptAuditRecorder captures one relay request from start to finish.
type PromptAuditRecorder struct {
	enabled bool
	c       *gin.Context
	format  string
	writer  *promptAuditWriter
	request any
}

// StartPromptAudit installs the response capture. Call at the very start of
// Relay, then defer recorder.Finish(); call SetRequest after the body parses.
func StartPromptAudit(c *gin.Context, format string) *PromptAuditRecorder {
	r := &PromptAuditRecorder{format: format}
	if !promptAuditEnabled || c == nil {
		return r
	}
	r.enabled = true
	r.c = c
	r.writer = &promptAuditWriter{ResponseWriter: c.Writer, max: promptAuditMaxBytes}
	c.Writer = r.writer
	return r
}

func (r *PromptAuditRecorder) SetRequest(request any) {
	if r.enabled {
		r.request = request
	}
}

// Finish settles one complete audit row after the handler wrote its response
// and the billing layer published usage into the context.
func (r *PromptAuditRecorder) Finish() {
	if !r.enabled || r.c == nil {
		return
	}
	c := r.c

	requestJSON := ""
	if r.request != nil {
		if data, err := json.Marshal(r.request); err == nil {
			if len(data) > promptAuditMaxBytes {
				data = data[:promptAuditMaxBytes]
			}
			requestJSON = string(data)
		}
	}

	reply := extractReplyText(r.writer.buf)
	if len(reply) > promptAuditMaxBytes {
		reply = reply[:promptAuditMaxBytes]
	}

	// Preserve the raw upstream response (SSE chunks or full JSON) so reasoning,
	// tool calls, finish_reason and usage details are not lost.
	rawResponse := ""
	if len(r.writer.buf) > 0 {
		buf := r.writer.buf
		if len(buf) > promptAuditMaxBytes {
			buf = buf[:promptAuditMaxBytes]
		}
		rawResponse = string(buf)
	}

	row := PromptAudit{
		CreatedAt:    time.Now().Unix(),
		UserId:       c.GetInt("id"),
		Username:     c.GetString("username"),
		TokenId:      c.GetInt("token_id"),
		TokenName:    c.GetString("token_name"),
		Model:        extractModelName([]byte(requestJSON)),
		RequestId:    c.GetString(common.RequestIdKey),
		Ip:           c.ClientIP(),
		Path:         c.Request.URL.Path,
		Format:       r.format,
		Status:       r.writer.Status(),
		RequestJson:  requestJSON,
		ResponseJson: rawResponse,
		ReplyText:    reply,
	}
	if params, ok := common.GetContextKeyType[*RecordConsumeLogParams](c, constant.ContextKeyConsumeLog); ok && params != nil {
		row.PromptTokens = params.PromptTokens
		row.CompletionTokens = params.CompletionTokens
		row.Quota = params.Quota
		if params.ModelName != "" {
			row.Model = params.ModelName
		}
	}

	go func() {
		for attempt := 0; attempt < 3; attempt++ {
			if err := DB.Create(&row).Error; err == nil {
				return
			} else if attempt == 2 {
				common.SysError(common.LogText("prompt audit: insert failed: %s", err.Error()))
			}
			time.Sleep(time.Duration(attempt+1) * 50 * time.Millisecond)
		}
	}()
}

func extractModelName(data []byte) string {
	var probe struct {
		Model any `json:"model"`
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		return ""
	}
	if s, ok := probe.Model.(string); ok {
		return s
	}
	return ""
}

// PromptAuditFilter holds the query options of the audit API.
type PromptAuditFilter struct {
	Username       string
	Model          string
	Keyword        string
	StartTimestamp int64
	EndTimestamp   int64
}

// GetPromptAudits returns a page of audit rows and the total count.
func GetPromptAudits(filter PromptAuditFilter, offset, limit int) ([]*PromptAudit, int64, error) {
	q := DB.Model(&PromptAudit{})
	if filter.Username != "" {
		q = q.Where("username LIKE ?", "%"+filter.Username+"%")
	}
	if filter.Model != "" {
		q = q.Where("model LIKE ?", "%"+filter.Model+"%")
	}
	if filter.Keyword != "" {
		kw := "%" + filter.Keyword + "%"
		q = q.Where("request_json LIKE ? OR reply_text LIKE ?", kw, kw)
	}
	if filter.StartTimestamp > 0 {
		q = q.Where("created_at >= ?", filter.StartTimestamp)
	}
	if filter.EndTimestamp > 0 {
		q = q.Where("created_at <= ?", filter.EndTimestamp)
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []*PromptAudit
	if err := q.Order("id DESC").Offset(offset).Limit(limit).Find(&rows).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}
