package controller

import (
	"fmt"
	"net/http"
	"path/filepath"

	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// GetPromptAuditMedia serves an archived video for the prompt-audit page.
// <video> requests cannot send the dashboard's Authorization header, so access
// is granted by the short-lived HMAC signature carried in the URL that
// GetPromptAudits handed to the admin page.
func GetPromptAuditMedia(c *gin.Context) {
	taskID := c.Param("task_id")
	if !service.VerifyPromptAuditMediaSignature(taskID, c.Query("exp"), c.Query("sig")) {
		c.String(http.StatusForbidden, "invalid or expired media link")
		return
	}
	path, ok := service.PromptAuditMediaFilePath(taskID)
	if !ok {
		c.String(http.StatusNotFound, "media not found")
		return
	}
	c.Header("Content-Type", service.PromptAuditMediaContentType(path))
	c.Header("Content-Disposition", fmt.Sprintf(`inline; filename="%s"`, filepath.Base(path)))
	c.Header("Cache-Control", "private, max-age=3600")
	c.File(path)
}
