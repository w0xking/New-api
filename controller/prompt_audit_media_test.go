package controller

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetPromptAuditMedia(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	t.Setenv("PROMPT_AUDIT_MEDIA_DIR", dir)
	previousSecret := common.SessionSecret
	common.SessionSecret = "test-media-secret"
	t.Cleanup(func() { common.SessionSecret = previousSecret })

	payload := []byte("fake-mp4-bytes")
	require.NoError(t, os.WriteFile(filepath.Join(dir, "task_route.mp4"), payload, 0o644))

	signed := service.PromptAuditMediaURL("task_route")
	require.NotEmpty(t, signed)
	parsed, err := url.Parse(signed)
	require.NoError(t, err)

	router := gin.New()
	router.GET("/prompt-audit-media/:task_id", GetPromptAuditMedia)

	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, parsed.RequestURI(), nil))
	require.Equal(t, http.StatusOK, w.Code)
	assert.Equal(t, "video/mp4", w.Header().Get("Content-Type"))
	assert.Equal(t, payload, w.Body.Bytes())

	// A tampered signature is rejected.
	tampered := *parsed
	query := tampered.Query()
	query.Set("sig", "deadbeef")
	tampered.RawQuery = query.Encode()
	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tampered.RequestURI(), nil))
	assert.Equal(t, http.StatusForbidden, w.Code)
}
