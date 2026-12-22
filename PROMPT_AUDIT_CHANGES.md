# Prompt Audit 功能改动说明

> 本分支基于 `QuantumNous/new-api` 上游（基线提交 `bd900c868`）新增「提示词审计」能力：
> 完整留存每一次中继调用的请求上下文、原始响应与用量，并在管理控制台提供查询、检索、详情与导出。
>
> 适用场景：需要回溯「哪个账号、什么时间、用什么模型、发了什么内容、回复了什么、消耗多少」的私有化部署环境。

---

## 一、功能概览

| # | 能力 | 说明 |
|---|---|---|
| 1 | 完整请求留存 | 保存每次 relay 的完整请求体（含 messages 全部历史上下文） |
| 2 | 原始响应留存 | 保存完整原始响应（SSE 流式分片或整块 JSON），含 reasoning、tool_calls、finish_reason 等明细 |
| 3 | 回复正文提取 | 从响应中提取可读正文；仅工具调用的轮次渲染为 `[调用工具 ...]` 标签 |
| 4 | 用量与身份 | 记录账号、令牌、模型、IP、路径、格式、状态码、prompt/completion tokens、quota |
| 5 | 管理控制台 | 新增「提示词审计」菜单，分页列表 + 关键词/账号/模型筛选 |
| 6 | 详情查看 | 弹窗分 对话 / 请求报文 / 响应报文 / 回复 四个标签；对话气泡式渲染 |
| 7 | CSV 导出 | 16 个字段可勾选导出，支持「全部记录」选项，带 UTF-8 BOM |
| 8 | 轮次识别 | 识别 Agent 工具调用轮；列表与详情显示「工具调用轮」徽章，回复为空时给出解释文案 |
| 9 | 命令行工具 | 附带 `audit-analyze.py`，支持 recent/user/search/show/stats/export 子命令 |

---

## 二、改动文件清单

### 后端（Go）

| # | 文件 | 类型 | 说明 |
|---|---|---|---|
| 1 | `model/prompt_audit.go` | 新增（405 行） | 核心审计模块：数据模型、响应捕获 writer、请求/响应落库、回复提取、分页查询 |
| 2 | `controller/prompt_audit.go` | 新增（50 行） | 管理员 API：`GET /api/prompt-audit`，分页查询审计记录 |
| 3 | `controller/relay.go` | 修改（+9） | `Relay()` 开头安装 recorder 并 `defer Finish()`；请求解析成功后 `SetRequest(request)` |
| 4 | `model/main.go` | 修改（+1） | `migrateDB()` 的 AutoMigrate 列表加入 `&PromptAudit{}`，自动建表/加列 |
| 5 | `router/api-router.go` | 修改（+1） | 注册 `GET /api/prompt-audit`，`AdminAuth` 鉴权 |

### 前端（React/TypeScript）

| # | 文件 | 类型 | 说明 |
|---|---|---|---|
| 6 | `web/src/features/prompt-audit/api.ts` | 新增（54 行） | 前端 API 类型定义与请求封装 |
| 7 | `web/src/features/prompt-audit/index.tsx` | 新增（534 行） | 审计页面：筛选、分页列表、详情弹窗、CSV 导出、轮次识别 |
| 8 | `web/src/routes/_authenticated/prompt-audit/index.tsx` | 新增 | TanStack Router 文件路由 |
| 9 | `web/src/routeTree.gen.ts` | 修改（+22） | 路由生成文件，注册 `/prompt-audit` 路由 |
| 10 | `web/src/hooks/use-sidebar-data.ts` | 修改（+7） | 侧边栏新增「提示词审计」菜单，FileSearch 图标，仅管理员可见 |
| 11 | `web/src/i18n/locales/zh.json` | 修改（+25/-3） | 中文文案 |
| 12 | `web/src/i18n/locales/en.json` | 修改（+27/-4） | 英文文案（其余语言缺失时回退英文） |

### 本地工具与脚本（可选，注意敏感信息）

| # | 文件 | 说明 |
|---|---|---|
| 13 | `audit-analyze.py` | 命令行审计查询工具 |
| 14 | `audit.bat` | audit-analyze.py 的 Windows 启动器 |
| 15 | `chat.ps1` / `chat.bat` | 本地多轮对话测试脚本（**内含 API Key，见安全须知**） |
| 16 | `test-api.ps1` / `test-api.bat` | 本地 API 连通性测试脚本（**内含 API Key，见安全须知**） |
| 17 | `start-local.bat` | Windows 本地启动脚本（**内含 SESSION_SECRET 等环境变量，见安全须知**） |

---

## 三、数据库表结构

表名 `prompt_audit`，由 GORM AutoMigrate 自动创建/扩展：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | int64 | 主键，自增 |
| `created_at` | int64 | Unix 秒时间戳 |
| `user_id` / `username` | int / string | 发起用户 |
| `token_id` / `token_name` | int / string | 使用的令牌 |
| `model` | string | 模型名 |
| `request_id` | string | 请求追踪 ID |
| `ip` / `path` / `format` | string | 客户端 IP / 请求路径 / 中继格式 |
| `status` | int | HTTP 状态码 |
| `prompt_tokens` / `completion_tokens` | int | 输入/输出 token 数 |
| `quota` | int | 计费配额消耗 |
| `request_json` | text | 完整请求体（含 messages 全部历史） |
| `response_json` | text | 完整原始响应（SSE 分片或整块 JSON） |
| `reply_text` | text | 提取的可读正文；工具调用轮为 `[调用工具 ...]` 标签 |

---

## 四、关键实现说明

### 4.1 响应捕获时机

`StartPromptAudit()` 在 `Relay()` 最开头安装一个包装 `gin.ResponseWriter` 的捕获 writer，它把数据原样写给客户端，同时保留一份有上限（默认 512 KiB，可用 `PROMPT_AUDIT_MAX_BYTES` 调整）的副本。通过 `defer auditRecorder.Finish()` 在请求结束时一次性落库——此时计费层已把用量写入 context，因此能同时拿到准确的 token/quota 数据。

### 4.2 工具调用轮的处理

Agent 联网任务会产生多轮调用：

```
用户问题
  → 轮次 A：模型发起工具调用（WebSearch），无正文
  → 轮次 B：工具/搜索结果回填为消息
  → 轮次 C：模型合成最终正文回复
```

- `reply_text` 为空的轮次不一定是异常：仅工具调用的轮次本来就没有正文。
- 本次改动让 `extractReplyText` 同时提取 `tool_calls`（含流式分片拼接），渲染为 `[调用工具 name] args`，使工具轮不再显示为空。
- 前端 `messagePreview` 优先提取 `<user_query>` 标签中的真实用户问题，避免列表被搜索结果原文占据；`requestRoundKind` 识别工具轮并显示徽章与解释文案。

### 4.3 配置项

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PROMPT_AUDIT_ENABLED` | 开启 | 设为 `false`/`0` 可关闭审计而无需重新编译 |
| `PROMPT_AUDIT_MAX_BYTES` | `524288` | 单条记录中 request/response/reply 的字节上限 |
| `PROMPT_AUDIT_SAVE_MEDIA` | 开启 | 成功后自动下载视频到本地；设 `false`/`0` 关闭 |
| `PROMPT_AUDIT_MEDIA_DIR` | SQLite 同目录 `prompt-audit-media` | 本地视频归档目录 |
| `PROMPT_AUDIT_MEDIA_MAX_MB` | `200` | 单个视频最大下载字节数（MB），超出放弃并保留上游链接 |
| `PROMPT_AUDIT_MEDIA_TIMEOUT_SECONDS` | `300` | 单个视频下载超时秒数 |

---

## 五、构建与部署

> **重要**：本项目用 `go:embed` 把 `web/dist` 编译进可执行文件。必须「先构建前端、再编译后端」，顺序反了 exe 里嵌入的会是旧前端。

```bash
# 1. 构建前端（依赖需已安装）
cd web
npm run build        # 或 bun run build

# 2. 低并发编译后端（资源受限机器建议 GOMAXPROCS=2）
cd ..
GOMAXPROCS=2 go build -o new-api.exe .

# 3. 启动（按实际环境设置）
set PORT=3000
set SQLITE_PATH=D:/share/wk/tools/new-api/data/one-api.db
set SESSION_SECRET=<your-secret>
new-api.exe
```

验证：访问首页确认 JS hash 与 `web/dist/static/js/index.*.js` 一致；访问 `/prompt-audit` 页面确认菜单与数据正常。

---

## 六、安全须知（重要）

1. **明文存储**：`prompt_audit` 表保存完整的请求与响应正文，可能包含敏感对话内容。请保护 `data/one-api.db`（及 `-wal`/`-shm` 文件）的访问权限，不要随代码一并公开。
2. **凭据泄露风险**：`test-api.ps1`、`chat.ps1`、`start-local.bat` 中含有本地测试用的 API Key 与 SESSION_SECRET。若将本分支推送到公开仓库，请先脱敏（替换为占位符）或不要提交这些脚本。
3. **上游升级**：升级 new-api 版本时，上述 5 处后端改动与 7 处前端改动需要重新应用（建议维护为 patch 文件）。
4. **合规**：审计留存可能涉及隐私与合规要求，部署前请确认符合当地法规与数据主体的知情同意。

---

## 七、命令行工具用法

```bash
python audit-analyze.py recent          # 最近记录
python audit-analyze.py user admin      # 按用户查询
python audit-analyze.py search 关键词    # 全文检索
python audit-analyze.py show 7          # 查看某条完整上下文
python audit-analyze.py stats          # 统计（模型/用户/日期分布）
python audit-analyze.py export out.csv # 导出
```

---

## 八、视频任务审计（Seedance 等异步生成模型）

> 2026-12-22 新增：把异步任务（视频/音乐生成）纳入同一套审计，可按账号回溯「谁提交了什么提示词、用了什么模型、最终生成了什么视频」。

### 工作方式

| # | 环节 | 实现 |
|---|---|---|
| 1 | 提交录制 | `controller/relay.go` 的 `RelayTask()` 开头安装 `StartTaskPromptAudit` + `CaptureTaskRequest`，提交成功后 `SetTask(outcome.Task)`；`Finish()` 同步写入审计行（format=`task`，记录完整请求体、提交响应、task_id） |
| 2 | 结果回填 | 轮询到达终态时由 `service/task_polling.go` 调用 `model.UpdatePromptAuditTaskResult(task)`，回填 `result_url`（成片链接）或失败原因；覆盖正常完成、上游失败、超时清理、批量失败等路径 |
| 3 | 数据字段 | `prompt_audit` 表新增 `task_id`（带索引）与 `result_url` 两列，AutoMigrate 自动加列 |
| 4 | 控制台展示 | 列表显示「视频任务」徽章、发送内容列显示提示词（兼容 `content` parts / `prompt` / `input` 等格式）、回复列提供「查看视频」直链；详情弹窗新增「视频预览」标签，内置 `<video controls>` 播放器与完整链接 |
| 5 | 导出 | CSV 导出新增 `task_id`、`result_url` 字段（默认勾选） |
| 6 | 自动转存 | 任务成功且审计行存在时，后台自动把视频下载到 `PROMPT_AUDIT_MEDIA_DIR`（默认 SQLite 同目录 `prompt-audit-media`）；列表接口为已转存视频生成 6 小时有效的签名播放地址 `local_media_url`，前端优先用它预览/打开并显示「已存本地」徽章；未转存或已过期时自动回退上游 `result_url` |

> 归档实现：`service/prompt_audit_media.go`（校验/下载/签名）、`controller/prompt_audit_media.go` + `router/prompt_audit_media_router.go`（`/prompt-audit-media/:task_id` 签名播放路由）、`model/prompt_audit.go`（`SetPromptAuditMediaSaver` 回调，轮询/即时终态完成都会触发）、`controller/prompt_audit.go`（返回 `local_media_url`）。

### 说明与限制

- 覆盖 `/v1/tasks/:key`、`/v1/video/generations`、`/v1/videos/:id/remix` 及各厂商原生任务端点（Kling、Vidu、Hailuo、阿里 Wan、Seedance/Doubao、Sora、Veo、Jimeng 等）。
- 仅 JSON 请求体原样留存；`multipart/form-data` 上传只记录摘要（类型与字节数），不会保存二进制。
- 自动转存默认开启，单个视频上限 200MB、超时 300s（均可用环境变量调整）；下载失败、超出限制、或结果链接本身是网关代理地址（`/v1/videos/.../content`）时不会转存，继续显示上游链接（可能过期）。
- 归档文件保存在本机磁盘；多实例/容器部署请把 `PROMPT_AUDIT_MEDIA_DIR` 指向共享持久卷，否则播放请求落到另一实例会回退上游链接。目前无自动清理，需自行按保留策略清理目录。
- 通过 OpenAI Responses 桥接（`/v1/responses` background）创建的任务，其外层请求已由对话审计记录，但终态视频链接暂不回填到该行。
- 内容特性：视频任务审计只记录**请求与结果链接**；若需对提示词/参考图做事前拦截，请启用内置 `content-moderation` 请求插件；成品视频画面审核需另行接入视频审核服务。
