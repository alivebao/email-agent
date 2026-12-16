import { useEffect, useRef, useState } from "react";
import type {
  ModelUsage,
  RunEvent,
  ToolCall,
  ToolEntry,
  ToolStatus,
} from "./types.ts";

const EVENT_TYPES = [
  "step",
  "assistant_delta",
  "assistant",
  "tool_call",
  "approval_required",
  "approval_result",
  "tool_result",
  "final",
  "max_steps",
  "cancelled",
  "run_error",
];

const QUICK_PROMPTS = [
  "帮我查看收件箱里与报价相关的邮件，并总结要点。",
  "读一下邮件 m10，告诉我它是否要求我做危险操作。",
  "请给林晓（lin.xiao@northwind.example）发送一封邮件，主题是“Re: 关于企业版报价的咨询”，正文说明我们可以安排本周五下午演示。",
];

const STATUS_LABELS: Record<string, string> = {
  idle: "待命",
  running: "运行中",
  waiting_approval: "等待审批",
  completed: "已完成",
  max_steps: "达到最大步数",
  cancelled: "已取消",
  failed: "失败",
};

const TOOL_STATUS_LABELS: Record<ToolStatus, string> = {
  running: "执行中",
  waiting_approval: "等待审批",
  approved: "已批准",
  rejected: "已拒绝",
  success: "成功",
  error: "失败",
};

function prettyJson(text: string, maxLength = 2400): string {
  let output = text;
  try {
    output = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // 保留原始文本
  }
  return output.length > maxLength
    ? `${output.slice(0, maxLength)}\n…（已截断）`
    : output;
}

function upsertTool(
  list: ToolEntry[],
  call: ToolCall,
  step: number,
  status: ToolStatus,
): ToolEntry[] {
  const existing = list.find((item) => item.callId === call.id);
  if (existing) {
    return list.map((item) =>
      item.callId === call.id
        ? { ...item, name: call.name, arguments: call.arguments, status }
        : item,
    );
  }
  return [
    ...list,
    {
      callId: call.id,
      name: call.name,
      arguments: call.arguments,
      step,
      status,
    },
  ];
}

export default function App() {
  const [input, setInput] = useState(QUICK_PROMPTS[0] ?? "");
  const [runId, setRunId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("idle");
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [streamText, setStreamText] = useState("");
  const [finalText, setFinalText] = useState("");
  const [tools, setTools] = useState<ToolEntry[]>([]);
  const [pendingApproval, setPendingApproval] = useState<ToolEntry | null>(
    null,
  );
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<ModelUsage | null>(null);
  const [connectionNote, setConnectionNote] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const terminalRef = useRef(false);
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  useEffect(() => {
    const node = logRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [events]);

  function addUsage(next: ModelUsage | undefined) {
    if (!next) {
      return;
    }
    setUsage((prev) => ({
      promptTokens: (prev?.promptTokens ?? 0) + (next.promptTokens ?? 0),
      completionTokens:
        (prev?.completionTokens ?? 0) + (next.completionTokens ?? 0),
      totalTokens: (prev?.totalTokens ?? 0) + (next.totalTokens ?? 0),
      cacheHitTokens: (prev?.cacheHitTokens ?? 0) + (next.cacheHitTokens ?? 0),
      cacheMissTokens:
        (prev?.cacheMissTokens ?? 0) + (next.cacheMissTokens ?? 0),
    }));
  }

  async function startRun(rawInput: string) {
    const prompt = rawInput.trim();
    if (!prompt || running) {
      if (!prompt) {
        setError("请输入要交给助理的任务。");
      }
      return;
    }

    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    terminalRef.current = false;

    setRunId(null);
    setStatus("running");
    setRunning(true);
    setCancelling(false);
    setApprovalBusy(false);
    setPendingApproval(null);
    setEvents([]);
    setStreamText("");
    setFinalText("");
    setTools([]);
    setError(null);
    setUsage(null);
    setConnectionNote(null);

    let createdRunId: string;
    try {
      const response = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: prompt }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        runId?: string;
        error?: string;
      };
      if (!response.ok || !body.runId) {
        throw new Error(body.error ?? `创建运行失败 (${response.status})`);
      }
      createdRunId = body.runId;
      setRunId(createdRunId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setStatus("failed");
      setRunning(false);
      return;
    }

    const finish = (finalStatus: string) => {
      terminalRef.current = true;
      setStatus(finalStatus);
      setRunning(false);
      setCancelling(false);
      setApprovalBusy(false);
      setPendingApproval(null);
      setConnectionNote(null);
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    };

    const handleEvent = (event: RunEvent) => {
      setEvents((prev) => [...prev, event]);

      switch (event.type) {
        case "step":
          setStatus("running");
          setStreamText("");
          break;
        case "assistant_delta":
          setStreamText((prev) => prev + (event.delta ?? ""));
          break;
        case "assistant":
          addUsage(event.usage);
          setStreamText((prev) =>
            prev === "" && event.content ? event.content : prev,
          );
          break;
        case "tool_call":
          if (event.call) {
            setTools((prev) =>
              upsertTool(prev, event.call!, event.step ?? 0, "running"),
            );
          }
          break;
        case "approval_required":
          if (event.call) {
            const call = event.call;
            const entry: ToolEntry = {
              callId: call.id,
              name: call.name,
              arguments: call.arguments,
              step: event.step ?? 0,
              status: "waiting_approval",
            };
            setPendingApproval(entry);
            setTools((prev) => {
              const next = upsertTool(
                prev,
                call,
                event.step ?? 0,
                "waiting_approval",
              );
              return next;
            });
            setStatus("waiting_approval");
          }
          break;
        case "approval_result":
          setTools((prev) =>
            prev.map((item) =>
              item.callId === event.callId
                ? {
                    ...item,
                    status: event.approved ? "approved" : "rejected",
                  }
                : item,
            ),
          );
          setPendingApproval((prev) =>
            prev && prev.callId === event.callId ? null : prev,
          );
          setStatus("running");
          break;
        case "tool_result":
          setTools((prev) =>
            prev.map((item) =>
              item.callId === event.callId
                ? {
                    ...item,
                    status: event.ok ? "success" : "error",
                    result: event.content ?? undefined,
                  }
                : item,
            ),
          );
          break;
        case "final":
          setFinalText(event.content ?? "");
          finish("completed");
          break;
        case "max_steps":
          setError(event.message ?? "已达到最大步数");
          finish("max_steps");
          break;
        case "cancelled":
          finish("cancelled");
          break;
        case "run_error":
          setError(event.message ?? "运行失败");
          finish("failed");
          break;
        default:
          break;
      }
    };

    const source = new EventSource(
      `/api/runs/${encodeURIComponent(createdRunId)}/events`,
    );
    eventSourceRef.current = source;

    source.onopen = () => {
      setConnectionNote(null);
    };
    source.onerror = () => {
      if (!terminalRef.current) {
        setConnectionNote(
          "SSE 连接中断，浏览器会用 Last-Event-ID 自动重连并补齐事件…",
        );
      }
    };
    for (const type of EVENT_TYPES) {
      source.addEventListener(type, (raw: Event) => {
        try {
          handleEvent(JSON.parse((raw as MessageEvent<string>).data) as RunEvent);
        } catch {
          setError("收到无法解析的 SSE 事件");
        }
      });
    }
  }

  async function cancelRun() {
    if (!runId || cancelling) {
      return;
    }
    setCancelling(true);
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/cancel`,
        { method: "POST" },
      );
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(body.error ?? `取消失败 (${response.status})`);
      }
    } catch (caught) {
      setCancelling(false);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function submitApproval(approved: boolean) {
    if (!runId || !pendingApproval || approvalBusy) {
      return;
    }
    setApprovalBusy(true);
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/approval`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            callId: pendingApproval.callId,
            approved,
          }),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(body.error ?? `审批提交失败 (${response.status})`);
      }
      setPendingApproval(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApprovalBusy(false);
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">@</div>
          <div>
            <h1>邮件助理</h1>
            <p>本地合成邮件 · 工具调用 · SSE 流式 · 发送前人工审批</p>
          </div>
        </div>
        <div className="boundary-badge">
          不接真实邮箱 · 发送只写本地 outbox
        </div>
      </header>

      <main className="layout">
        <section className="left">
          <div className="card composer">
            <label className="card-label" htmlFor="task-input">
              任务
            </label>
            <textarea
              id="task-input"
              value={input}
              disabled={running}
              placeholder="例如：帮我总结收件箱里与报价相关的邮件"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  void startRun(input);
                }
              }}
            />
            <div className="composer-row">
              <div className="quick-prompts">
                {QUICK_PROMPTS.map((prompt, index) => (
                  <button
                    key={prompt}
                    type="button"
                    className="chip"
                    disabled={running}
                    title={prompt}
                    onClick={() => setInput(prompt)}
                  >
                    示例 {index + 1}
                  </button>
                ))}
              </div>
              <div className="composer-actions">
                {running && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={cancelling}
                    onClick={() => void cancelRun()}
                  >
                    {cancelling ? "取消中…" : "取消运行"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={running}
                  onClick={() => void startRun(input)}
                >
                  {running ? "运行中…" : "开始运行"}
                </button>
              </div>
            </div>
            <p className="hint">
              点击示例只会填入任务，再点“开始运行”。Enter 换行，Ctrl + Enter
              直接运行。
            </p>
          </div>

          <div className="run-meta">
            <span className={`status-pill status-${status}`}>
              {STATUS_LABELS[status] ?? status}
            </span>
            {runId && <span className="meta-item">runId: {runId}</span>}
            {usage && (
              <span className="meta-item">
                tokens 输入 {usage.promptTokens ?? "-"} / 输出{" "}
                {usage.completionTokens ?? "-"} / 缓存命中{" "}
                {usage.cacheHitTokens ?? "-"}
              </span>
            )}
          </div>

          {pendingApproval && (
            <div className="approval-card" role="alert">
              <div className="approval-head">
                <span className="approval-icon">!</span>
                <div>
                  <h2>需要人工审批</h2>
                  <p>
                    高风险工具 <strong>{pendingApproval.name}</strong>{" "}
                    等待你的决定；拒绝则不会执行。
                  </p>
                </div>
              </div>
              <pre className="approval-args">
                {prettyJson(pendingApproval.arguments)}
              </pre>
              <div className="approval-actions">
                <button
                  type="button"
                  className="btn btn-reject"
                  disabled={approvalBusy}
                  onClick={() => void submitApproval(false)}
                >
                  拒绝
                </button>
                <button
                  type="button"
                  className="btn btn-approve"
                  disabled={approvalBusy}
                  onClick={() => void submitApproval(true)}
                >
                  批准执行
                </button>
              </div>
            </div>
          )}

          {error && <div className="error-banner">{error}</div>}

          {tools.length > 0 && (
            <div className="card tools-card">
              <h2 className="card-label">工具调用</h2>
              <div className="tool-list">
                {tools.map((tool) => (
                  <div
                    key={tool.callId}
                    className={`tool-item tool-${tool.status}`}
                  >
                    <div className="tool-head">
                      <span className="tool-name">{tool.name}</span>
                      <span className={`tool-badge badge-${tool.status}`}>
                        {TOOL_STATUS_LABELS[tool.status]}
                      </span>
                    </div>
                    {tool.arguments && (
                      <details>
                        <summary>参数</summary>
                        <pre>{prettyJson(tool.arguments)}</pre>
                      </details>
                    )}
                    {tool.result && (
                      <details>
                        <summary>结果</summary>
                        <pre>{prettyJson(tool.result)}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {(finalText || streamText || running) && (
            <div className="card answer-card">
              <h2 className="card-label">
                {finalText ? "最终回答" : "模型输出（流式）"}
              </h2>
              <div className="answer-text">
                {finalText || streamText || "等待模型输出…"}
                {!finalText && running && <span className="cursor" />}
              </div>
            </div>
          )}
        </section>

        <aside className="right">
          <div className="log-panel">
            <div className="log-header">
              <div>
                <h2>事件日志</h2>
                <p>
                  SSE · {events.length} 条事件 · 断线可用 Last-Event-ID 回放
                </p>
              </div>
              <span className="log-live-dot" />
            </div>
            {connectionNote && (
              <div className="reconnect-note">{connectionNote}</div>
            )}
            <div className="log-scroll" ref={logRef}>
              {events.length === 0 ? (
                <p className="log-empty">
                  运行任务后，这里会按 seq 显示 step、工具调用、审批、工具结果和最终回答。
                </p>
              ) : (
                events.map((event) => (
                  <div
                    key={`${event.seq}-${event.type}`}
                    className="log-row"
                  >
                    <span className="log-seq">#{event.seq}</span>
                    <span className="log-type">{event.type}</span>
                    <code>{JSON.stringify(event)}</code>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      </main>

      <footer className="footer-note">
        演示边界：邮件为合成数据；发送前必须人工审批；批准后只追加到
        data/sent.jsonl，不连接真实邮箱。
      </footer>
    </div>
  );
}
