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
