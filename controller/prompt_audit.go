package controller

import (
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"

	"github.com/gin-gonic/gin"
)

// GetPromptAudits returns a paginated list of prompt audit records so an admin
// can see who sent what, when, with which model, usage and the reply.
func GetPromptAudits(c *gin.Context) {
	page := common.GetPageQuery(c)
	if page.Page < 1 || page.PageSize < 1 || page.Page > 100000000 {
		common.ApiErrorMsg(c, "Invalid pagination")
		return
	}
	filter := model.PromptAuditFilter{
		Username: c.Query("username"),
		Model:    c.Query("model"),
		Keyword:  c.Query("keyword"),
	}
	for name, target := range map[string]*int64{
		"start_timestamp": &filter.StartTimestamp,
		"end_timestamp":   &filter.EndTimestamp,
	} {
		if raw := c.Query(name); raw != "" {
			parsed, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || parsed < 0 {
				common.ApiErrorMsg(c, "Invalid time range")
				return
			}
			*target = parsed
		}
	}
	if filter.EndTimestamp > 0 && filter.EndTimestamp < filter.StartTimestamp {
		common.ApiErrorMsg(c, "Invalid time range")
		return
	}
	rows, total, err := model.GetPromptAudits(filter, page.GetStartIdx(), page.GetPageSize())
	if err != nil {
		common.ApiError(c, err)
		return
	}
	for _, row := range rows {
		if row.TaskId != "" {
			row.LocalMediaURL = service.PromptAuditMediaURL(row.TaskId)
		}
	}
	page.SetItems(rows)
	page.SetTotal(int(total))
	common.ApiSuccess(c, page)
}
