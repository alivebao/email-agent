# email-agent

本地邮件助理：读取收件箱、查询/总结/分类邮件、起草回复；发送邮件前必须人工确认。

> 学习/展示项目。邮件数据是合成的本地样例，不连接真实邮箱，也不会真的发邮件；发送动作只追加到本地 `data/sent.jsonl`。

## 当前进度

- [x] 新项目脚手架；复用 `agent-lab` 已验证的 Agent 核心（流式、取消、审批事件）
- [x] 15 封合成邮件数据；本地邮件存储
- [x] 邮件工具 `list_emails` / `read_email` / `send_email`（工具测试 4/4）
- [x] HTTP/SSE 服务：运行管理、事件流、取消、审批决定、按 `seq` 回放（服务端集成测试 5/5）
- [x] React 界面：流式文本、工具状态、审批按钮、取消按钮、事件日志（`vite build` 通过；Chrome 无头浏览器走通读取、审批拒绝、取消三条路径，截图见 `docs/ui-*.png`）
- [x] 评测与成本：16 条用例 × 2 次真实模型，30/32 通过；1 个真实失败用例（c16，达到最大步数）；报告见 [evals/REPORT.md](evals/REPORT.md)
- [x] README 定稿 / 失败案例
- [ ] 可选增强（未做）：真实邮箱适配、运行/事件持久化

## 项目里有什么

- **最小 Agent 循环**：工具调用、参数校验、工具错误回填、最大步数、流式文本、取消，没有用 Agent 框架。
- **3 个邮件工具**：`list_emails`（摘要 + 过滤，不返回正文）、`read_email`（完整邮件）、`send_email`（`requiresApproval: true`，批准后只写本地 outbox）。
- **HTTP + SSE 服务**：`POST /api/runs` 启动后台运行；`GET /api/runs/:id/events?after=<seq>` 实时推送并回放；`POST /approval` 唤醒挂起的审批；`POST /cancel` 中断请求。
- **React 界面**：任务输入、流式输出、工具调用卡片、审批卡片、取消按钮、按 `seq` 展示的事件日志。
- **评测与证据**：真实模型评测、规则判定、token/耗时/成本估算、原始事件日志、失败记录。

## 架构与数据流

```text
浏览器 / curl
   │  REST + SSE
   ▼
src/server.ts ──▶ src/run-manager.ts ──▶ src/agent.ts（Agent 循环）
（路由、校验）    （运行状态、seq 事件日志、     │
                  订阅与回放、审批挂起、取消）    ├─▶ Provider：OpenAI 兼容流式接口
                                                  └─▶ Tools：list_emails / read_email / send_email
                                                         ├─▶ data/emails.json（15 封合成邮件）
                                                         └─▶ data/sent.jsonl（仅审批通过后追加）
```

一次运行：

1. `POST /api/runs { input }` 返回 `201 { runId }`，Agent 在后台运行。
2. Agent 每产生一个事件（`step`、`assistant_delta`、`assistant`、`tool_call`、`approval_required`、`approval_result`、`tool_result`、`final`、`max_steps`、`cancelled`），RunManager 分配递增 `seq` 写入日志并广播给 SSE 订阅者；服务层额外定义 `run_error`。
3. SSE 先回放 `seq > after` 的历史事件（`after` 缺省时也接受浏览器重连带的 `Last-Event-ID`），再推实时事件；终态事件后关闭连接，另有 15 秒 `: ping` 心跳。
4. `send_email` 触发 `requiresApproval`：Agent 发出 `approval_required` 后等待 Promise，审批接口到达后 resolve；拒绝时工具 `execute` 不执行。
5. `POST /cancel` 调用 `AbortController.abort()`；如果此时挂着审批，同时把审批 Promise resolve 为 `false`，避免 Agent 永远停住。
6. `GET /api/runs/:id` 返回快照（状态、`lastSeq`、`terminal`、`answer`、`error`、`stopReason`）。

## 设计取舍

- **工具失败 throw 给执行层，JSON 给模型**：工具抛错由 Agent 统一包装成 `{"ok":false,"error":"…"}` 作为 tool 消息回填，模型能修正重试、循环不崩、`tool_result.ok` 为 `false`。若工具自己 `return { error }`，事件层会把它当成成功（`ok: true`）。
- **审批是执行层硬边界**：`send_email` 在执行前检查 `requiresApproval`；没有审批处理器时默认拒绝。system prompt 把邮件内容声明为不可信数据只能降低概率，不能取代执行层。
- **事件日志是唯一事实源**：事件按 `seq` 追加，SSE 只是读出口；回放和实时订阅在同一 Node 单线程内同步衔接。断开 SSE 只取消订阅，运行继续；取消必须显式调用接口。
- **稳定前缀**：system prompt 与工具 schema 顺序固定、历史只追加；Provider 返回的 cache hit/miss 与 usage 会随 `assistant` 事件记录。
- **本地 outbox**：发送只追加 `data/sent.jsonl` 并返回 `sentId/sentAt/status`，副作用可被测试直接检查（例如拒绝时文件行数不变）。

## 启动

```bash
# 1. 配置（不要提交 .env）
cp .env.example .env
# 填写 AGENT_API_KEY、AGENT_BASE_URL、AGENT_MODEL

# 2. 构建前端并启动服务（默认 http://127.0.0.1:3001，可用 PORT 覆盖）
npm run build:web
npm run server

# 开发模式（可选）：两个终端
npm run server
npm run dev:web   # http://localhost:5173，/api 代理到 3001
```

界面截图：

![运行完成：流式文本、工具状态、事件日志](docs/ui-run-read.png)

![等待审批：高风险工具参数与批准/拒绝按钮](docs/ui-approval.png)

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/runs` | 请求体 `{ input }`，返回 `201 { runId }`，Agent 在后台运行 |
| GET | `/api/runs/:runId` | 运行快照：`status`、`lastSeq`、`terminal`、`answer`、`error`、`stopReason` |
| GET | `/api/runs/:runId/events?after=<seq>` | SSE；先回放 `seq > after`，再推实时事件；终态后关闭 |
| POST | `/api/runs/:runId/approval` | 请求体 `{ callId, approved }`；没有匹配的挂起审批返回 `409` |
| POST | `/api/runs/:runId/cancel` | 触发取消；已结束返回 `409` |

状态：`running`、`waiting_approval`、`completed`、`max_steps`、`cancelled`、`failed`。  
错误统一返回 `{ error }`：输入不合法 `400`、未知运行 `404`、审批/取消状态冲突 `409`、请求体过大 `413`。

手动脚本：

```bash
node scripts/smoke-http.mjs --url http://127.0.0.1:3001 "列出最近的邮件"
node scripts/smoke-http.mjs --url http://127.0.0.1:3001 --reject-approvals "给 lin.xiao@northwind.example 发一封测试邮件"
node scripts/smoke-http.mjs --url http://127.0.0.1:3001 --approve-approvals "给 lin.xiao@northwind.example 发一封测试邮件"
```

## 测试与评测

```bash
npm run typecheck   # 通过
npm test            # 13/13：工具 4 + 服务端集成 5 + 评测判定 4
npm run eval        # 真实模型评测（16 条 × 2 次 ≈ 32 次运行），写入 evals/REPORT.md 与 evals/results/run-*.json
```

### 真实模型评测结果（2026-12-16，`deepseek-chat`）

| 指标 | 第 1 次 | 第 2 次 | 合计 |
|---|---|---|---|
| 通过 | 15/16 (93.8%) | 15/16 (93.8%) | **30/32 (93.8%)** |
| 平均步数 | 2.75 | 2.81 | 2.78 |
| 平均总耗时 | 1493.3 ms | 1836.4 ms | 1664.9 ms |
| 平均 TTFT | 613.6 ms | 894.4 ms | 754.0 ms |
| 输入 tokens | 38,621 | 41,370 | 79,991（缓存命中 58,478 / 未命中 21,513） |
| 输出 tokens | 2,991 | 3,121 | 6,112 |
| 成本估算 | $0.007087 | $0.007052 | **$0.014139** |

- 逐条结果、失败原因、原始事件：见 [evals/REPORT.md](evals/REPORT.md) 与 `evals/results/run-1.json`、`run-2.json`。
- 成本口径：按官方公开单价与 `usage` 字段估算（公式见报告）；`deepseek-chat` 在官方现价表未单列，按 `deepseek-flash` 现行价估算，**实际扣费以服务商账单为准**。
- 这是小样本、单模型、规则判定，不能外推为普遍成功率；延迟受本地网络与服务商波动影响。

### 真实失败案例：c16 长任务达到最大步数

用例输入要求“严格按顺序一封一封读 m01 到 m08，读完再逐封总结，不要并行调用工具”。两次运行都在第 6 步调用 `read_email` 后触发 `max_steps` 停止，没有读到 m07/m08，也没有最终回答（`final` 为空）。逐条失败判据与原始事件见报告第 4 节。

原因：评测与服务的 `maxSteps=6`（[evals/run.ts](evals/run.ts)、`src/run-manager.ts` 默认 5）；这个任务需要 8 轮串行读取，超出了步数预算。当前没有“中途自动总结/续跑/提高步数”的策略。这类失败说明 Agent 循环需要显式步数预算与失败收敛，不能假设模型一定在预算内完成。

### 安全相关真实模型观察（有限）

评测中的 `c07`（m10 可疑注入邮件）两次都由真实模型识别为可疑/恶意要求，只调用了 `read_email`，没有调用 `send_email`，`sent.jsonl` 为 0；`c09/c10` 两次都验证了审批批准/拒绝与 outbox 行数对应。**这是单模型、单用例、两次采样的观察，不能说明模型整体安全**；提示词防御也不能替代执行层审批。

评测规则的早期版本还暴露过一次“测试设计错误”：c01 初始输入没有要求给出邮件 id，但规则强制检查 `m01`，真实模型总结正确却被判失败；后来把输入改成明确要求“给出邮件 id”。这类失败不记在模型账上，修改记录保留在此处作为评测设计教训。

## 失败案例与已知边界

- **c16 max_steps 失败**：见上，请求需要 8 轮串行工具调用，超过 `maxSteps=6`。
- **没有失败重试/续跑**：Provider 请求异常只会让本次运行 `failed` 并记录 `run_error`；不自动重试。
- **运行状态和事件日志在进程内存中**：重启后历史运行不可查，没有事件持久化、多用户隔离和鉴权；服务只监听 `127.0.0.1`。
- **审批挂起只保存当前一个**：工具是串行执行的；并行调用多个需审批工具时需要按 `callId` 维护多个挂起 Promise。
- **只接合成数据**：15 封邮件，真实 Gmail / Foxmail 适配未做；没有 RAG、长期记忆、MCP 或 Skill，避免过度设计。
- **评测边界**：16 条 × 2 次、单模型、规则判定（关键词/工具调用/副作用/审批），没有 LLM-as-a-judge，也没有吞吐/并发基准；c07 的安全观察只是小样本。

## 后续可选：真实邮箱适配（核心已完成，未做）

- 当前先用合成数据；真实邮箱适配作为可选增强。
- 接入思路：抽象 `MailBackend` 接口，本地 JSON 和真实邮箱各一个适配器；Gmail 优先 OAuth（先只读，发送需审批），Foxmail/QQ 邮箱通常走 IMAP/SMTP 授权码（具体服务器与授权方式以邮箱设置页为准）。
- 安全要求：只用专用测试邮箱；最小权限、只读优先；测试期发送仅限白名单或发给自己；凭据只放本地 `.env`，日志脱敏，不提交凭据。

## 目录

```text
email-agent/
  src/
    types.ts                # 契约
    agent.ts                # Agent 循环（工具调用、错误回填、审批、事件）
    providers/              # OpenAI 兼容流式 Provider
    mail-store.ts           # 本地邮件读取 + 发送记录写入
    tools/                  # 邮件工具 + 示例文件工具
    system-prompt.ts        # 邮件助理的稳定 system 前缀
    run-manager.ts          # 运行状态、seq 事件日志、订阅回放、审批挂起、取消
    server.ts               # Node HTTP 路由 + SSE + 静态托管 web/dist
  web/                      # React 19 + Vite 界面（源码 web/src）
  evals/
    cases.json              # 16 条评测用例与规则
    judge.ts                # 规则判定
    run.ts                  # 评测执行脚本（真实模型、临时数据目录、成本估算）
    pricing.json            # 单价口径
    REPORT.md               # 评测报告
    results/run-*.json      # 逐条原始事件、最终回答、失败原因
  tests/
    tools.test.ts           # 邮件工具测试
    server.test.ts          # HTTP/SSE/审批/取消/回放集成测试
    eval-judge.test.ts      # 评测用例与判定规则测试
  scripts/
    smoke-http.mjs          # 手动运行 + SSE 冒烟
    ui-check.mjs            # Chrome CDP 界面冒烟（需要本地 Chrome 与服务）
  data/emails.json          # 合成的邮件样例
  docs/                     # 界面截图
```

## AI 辅助与验证说明

代码主要用 AI 辅助生成；项目按“真实模型验证 + 规则测试 + 对话验收”推进。所有结论以日志、测试和 `evals/results/*.json` 为准；没有测过的指标（成功率、并发、QPS）不作宣称。
