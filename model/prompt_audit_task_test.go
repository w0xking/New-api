package model

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// TestTaskPromptAuditRecorder verifies that a task submission record keeps the
// client prompt, the public task id and the generated video link.
func TestTaskPromptAuditRecorder(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&PromptAudit{}, &Task{}))
	previous := DB
	DB = db
	t.Cleanup(func() { DB = previous })

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/tasks/doubao",
		strings.NewReader(`{"model":"doubao-seedance-1-5-pro-251215","prompt":"一只橘猫在雪地里奔跑","duration":5}`))
	c.Request.Header.Set("Content-Type", "application/json")

	rec := StartTaskPromptAudit(c)
	rec.CaptureTaskRequest(c)
	task := &Task{TaskID: "task_new", Status: TaskStatusSuccess}
	task.PrivateData.ResultURL = "https://example.com/out.mp4"
	rec.SetTask(task)
	rec.Finish()

	var row PromptAudit
	require.NoError(t, DB.Order("id DESC").First(&row).Error)
	require.Equal(t, promptAuditFormatTask, row.Format)
	require.Equal(t, "task_new", row.TaskId)
	require.Equal(t, "https://example.com/out.mp4", row.ResultUrl)
	require.Contains(t, row.ReplyText, "[视频生成完成]")
	require.Equal(t, "doubao-seedance-1-5-pro-251215", row.Model)
	require.Contains(t, row.RequestJson, "一只橘猫在雪地里奔跑")
	require.Equal(t, http.StatusOK, row.Status)

	// An async task that is still running keeps its id and shows pending text.
	w2 := httptest.NewRecorder()
	c2, _ := gin.CreateTestContext(w2)
	c2.Request = httptest.NewRequest(http.MethodPost, "/v1/tasks/doubao",
		strings.NewReader(`{"model":"doubao-seedance-1-5-pro-251215","prompt":"海边日落"}`))
	rec2 := StartTaskPromptAudit(c2)
	rec2.CaptureTaskRequest(c2)
	running := &Task{TaskID: "task_pending", Status: TaskStatusInProgress}
	rec2.SetTask(running)
	rec2.Finish()

	var pending PromptAudit
	require.NoError(t, DB.Where("task_id = ?", "task_pending").First(&pending).Error)
	require.Contains(t, pending.ReplyText, "[视频任务处理中]")
	require.Empty(t, pending.ResultUrl)
}

// TestPromptAuditTaskBackfill verifies that a task audit row created at
// submission gets its final video link (or failure reason) backfilled when
// the task reaches a terminal state.
func TestPromptAuditTaskBackfill(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&PromptAudit{}, &Task{}))

	previous := DB
	DB = db
	t.Cleanup(func() { DB = previous })

	row := PromptAudit{
		Format:    promptAuditFormatTask,
		TaskId:    "task_abc",
		ReplyText: "[视频任务处理中] task_abc",
	}
	require.NoError(t, DB.Create(&row).Error)

	done := &Task{TaskID: "task_abc", Status: TaskStatusSuccess}
	done.PrivateData.ResultURL = "https://example.com/generated.mp4"
	UpdatePromptAuditTaskResult(done)

	var got PromptAudit
	require.NoError(t, DB.First(&got, row.Id).Error)
	require.Equal(t, "https://example.com/generated.mp4", got.ResultUrl)
	require.Contains(t, got.ReplyText, "[视频生成完成]")
	require.Contains(t, got.ReplyText, "https://example.com/generated.mp4")

	failed := &Task{TaskID: "task_abc", Status: TaskStatusFailure, FailReason: "内容审核未通过"}
	UpdatePromptAuditTaskResult(failed)

	require.NoError(t, DB.First(&got, row.Id).Error)
	require.Contains(t, got.ReplyText, "[视频生成失败]")
	require.Contains(t, got.ReplyText, "内容审核未通过")

	// A task without an audit row must be a silent no-op.
	UpdatePromptAuditTaskResult(&Task{TaskID: "task_unknown", Status: TaskStatusSuccess})
}

func TestPromptAuditMediaSaverCallback(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&PromptAudit{}, &Task{}))
	previous := DB
	DB = db
	t.Cleanup(func() { DB = previous })

	previousSaver := promptAuditMediaSaver
	var calls []string
	SetPromptAuditMediaSaver(func(taskID, sourceURL string) {
		calls = append(calls, taskID+"|"+sourceURL)
	})
	t.Cleanup(func() { promptAuditMediaSaver = previousSaver })

	row := PromptAudit{Format: promptAuditFormatTask, TaskId: "task_polled"}
	require.NoError(t, DB.Create(&row).Error)
	done := &Task{TaskID: "task_polled", Status: TaskStatusSuccess}
	done.PrivateData.ResultURL = "https://cdn.example/polled.mp4"
	UpdatePromptAuditTaskResult(done)
	require.Equal(t, []string{"task_polled|https://cdn.example/polled.mp4"}, calls)

	// Failure backfill must not trigger an archive download.
	failed := &Task{TaskID: "task_polled", Status: TaskStatusFailure, FailReason: "failed"}
	UpdatePromptAuditTaskResult(failed)
	require.Len(t, calls, 1)

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/tasks/doubao",
		strings.NewReader(`{"model":"doubao-seedance-1-5-pro-251215","prompt":"hi"}`))
	rec := StartTaskPromptAudit(c)
	rec.CaptureTaskRequest(c)
	immediate := &Task{TaskID: "task_immediate", Status: TaskStatusSuccess}
	immediate.PrivateData.ResultURL = "https://cdn.example/immediate.mp4"
	rec.SetTask(immediate)
	rec.Finish()
	require.Equal(t, []string{
		"task_polled|https://cdn.example/polled.mp4",
		"task_immediate|https://cdn.example/immediate.mp4",
	}, calls)
}
