package router

import (
	"github.com/QuantumNous/new-api/controller"

	"github.com/gin-gonic/gin"
)

// SetPromptAuditMediaRouter serves archived prompt-audit videos outside the API
// group so range requests and video streaming are not wrapped by API gzip or
// rate-limit middleware. The handler validates a short-lived signed URL.
func SetPromptAuditMediaRouter(router *gin.Engine) {
	router.GET("/prompt-audit-media/:task_id", controller.GetPromptAuditMedia)
}
