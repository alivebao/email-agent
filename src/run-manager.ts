import { randomUUID } from "node:crypto";
import { Agent } from "./agent.ts";
import { EMAIL_AGENT_SYSTEM_PROMPT } from "./system-prompt.ts";
import { createEmailTools } from "./tools/index.ts";
import type {
  AgentEvent,
  ModelProvider,
  StopReason,
  ToolDefinition,
} from "./types.ts";

export type RunStatus =
  | "running"
  | "waiting_approval"
  | StopReason
  | "failed";

export type RunEvent =
  | (AgentEvent & { seq: number })
  | { seq: number; type: "run_error"; message: string };

export interface RunSnapshot {
  runId: string;
  status: RunStatus;
  createdAt: string;
  lastSeq: number;
  terminal: boolean;
  answer?: string | null;
  error?: string;
  stopReason?: StopReason;
}

export interface RunManagerOptions {
  createProvider: () => ModelProvider;
  tools?: ToolDefinition[];
  systemPrompt?: string;
  maxSteps?: number;
}

export type RunActionResult =
  | { ok: true }
  | { ok: false; status: number; message: string };

interface PendingApproval {
  callId: string;
  resolve: (approved: boolean) => void;
}

interface RunRecord {
  runId: string;
  input: string;
  createdAt: string;
  status: RunStatus;
  events: RunEvent[];
  subscribers: Set<(event: RunEvent) => void>;
  controller: AbortController;
  pendingApproval: PendingApproval | null;
  answer?: string | null;
  error?: string;
  stopReason?: StopReason;
  finished: Promise<void>;
  resolveFinished: () => void;
}

const TERMINAL_STATUSES = new Set<RunStatus>([
  "completed",
  "max_steps",
  "cancelled",
  "failed",
]);

export function isTerminalEvent(event: RunEvent): boolean {
  return (
    event.type === "final" ||
    event.type === "max_steps" ||
    event.type === "cancelled" ||
    event.type === "run_error"
  );
}

export class RunManager {
  private readonly runs = new Map<string, RunRecord>();
  private readonly createProvider: () => ModelProvider;
  private readonly tools: ToolDefinition[];
  private readonly systemPrompt: string;
  private readonly maxSteps: number;

  constructor(options: RunManagerOptions) {
    this.createProvider = options.createProvider;
    this.tools = options.tools ?? createEmailTools();
    this.systemPrompt = options.systemPrompt ?? EMAIL_AGENT_SYSTEM_PROMPT;
    this.maxSteps = options.maxSteps ?? 5;
  }

  createRun(input: string): { runId: string } {
    const runId = `run_${randomUUID()}`;
    const controller = new AbortController();
    let resolveFinished: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    const record: RunRecord = {
      runId,
      input,
      createdAt: new Date().toISOString(),
      status: "running",
      events: [],
      subscribers: new Set(),
      controller,
      pendingApproval: null,
      finished,
      resolveFinished,
    };

    this.runs.set(runId, record);
    void this.execute(record);
    return { runId };
  }

  private async execute(run: RunRecord): Promise<void> {
    try {
      const provider = this.createProvider();
      const agent = new Agent({
        provider,
        tools: this.tools,
        systemPrompt: this.systemPrompt,
        maxSteps: this.maxSteps,
        onEvent: (event) => {
          this.handleAgentEvent(run, event);
        },
        approveTool: ({ call }) => this.waitForApproval(run, call.id),
      });

      const result = await agent.run(run.input, {
        signal: run.controller.signal,
      });
      run.answer = result.answer;
      run.error = result.error;
      run.stopReason = result.stopReason;
      run.status = result.stopReason;
    } catch (error) {
      run.status = "failed";
      run.error = errorMessage(error);
      this.appendEvent(run, { type: "run_error", message: run.error });
    } finally {
      const pending = run.pendingApproval;
      if (pending) {
        run.pendingApproval = null;
        pending.resolve(false);
      }
      run.resolveFinished();
    }
  }

  private handleAgentEvent(run: RunRecord, event: AgentEvent): void {
    switch (event.type) {
      case "approval_required":
        run.status = "waiting_approval";
        break;
      case "approval_result":
        run.status = "running";
        break;
      case "final":
        run.status = "completed";
        break;
      case "max_steps":
        run.status = "max_steps";
        break;
      case "cancelled":
        run.status = "cancelled";
        break;
      default:
        break;
    }
    this.appendEvent(run, event);
  }

  private appendEvent(
    run: RunRecord,
    event: AgentEvent | { type: "run_error"; message: string },
  ): void {
    const record = { ...event, seq: run.events.length + 1 } as RunEvent;
    run.events.push(record);

    for (const listener of [...run.subscribers]) {
      try {
        listener(record);
      } catch {
        // 一个订阅者出错不应影响其他订阅者或 Agent 的运行
      }
    }

    if (isTerminalEvent(record)) {
      run.subscribers.clear();
    }
  }

  private waitForApproval(run: RunRecord, callId: string): Promise<boolean> {
    if (run.controller.signal.aborted) {
      return Promise.resolve(false);
    }

    const previous = run.pendingApproval;
    if (previous) {
      run.pendingApproval = null;
      previous.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      run.pendingApproval = { callId, resolve };
    });
  }

  approve(
    runId: string,
    callId: string,
    approved: boolean,
  ): RunActionResult {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, status: 404, message: "未找到运行" };
    }

    const pending = run.pendingApproval;
    if (!pending) {
      return { ok: false, status: 409, message: "当前没有等待中的审批" };
    }
    if (pending.callId !== callId) {
      return {
        ok: false,
        status: 409,
        message: "callId 与当前等待中的审批不匹配",
      };
    }

    run.pendingApproval = null;
    pending.resolve(approved);
    return { ok: true };
  }

  cancel(runId: string): RunActionResult {
    const run = this.runs.get(runId);
    if (!run) {
      return { ok: false, status: 404, message: "未找到运行" };
    }
    if (TERMINAL_STATUSES.has(run.status)) {
      return { ok: false, status: 409, message: "运行已结束" };
    }

    const pending = run.pendingApproval;
    if (pending) {
      run.pendingApproval = null;
      // 取消时不能把审批 Promise 永远挂着，否则 Agent 循环无法收敛
      pending.resolve(false);
    }
    run.controller.abort();
    return { ok: true };
  }

  subscribe(
    runId: string,
    afterSeq: number,
    onEvent: (event: RunEvent) => void,
  ): { unsubscribe: () => void } | null {
    const run = this.runs.get(runId);
    if (!run) {
      return null;
    }

    let active = true;
    const listener = (event: RunEvent): void => {
      if (active) {
        onEvent(event);
      }
    };

    for (const event of run.events) {
      if (event.seq <= afterSeq) {
        continue;
      }
      listener(event);
      if (!active) {
        break;
      }
    }

    if (active && !TERMINAL_STATUSES.has(run.status)) {
      run.subscribers.add(listener);
    }

    return {
      unsubscribe: () => {
        active = false;
        run.subscribers.delete(listener);
      },
    };
  }

  getSnapshot(runId: string): RunSnapshot | undefined {
    const run = this.runs.get(runId);
    if (!run) {
      return undefined;
    }

    return {
      runId: run.runId,
      status: run.status,
      createdAt: run.createdAt,
      lastSeq: run.events.length,
      terminal: TERMINAL_STATUSES.has(run.status),
      answer: run.answer,
      error: run.error,
      stopReason: run.stopReason,
    };
  }

  waitForRun(runId: string): Promise<void> | undefined {
    return this.runs.get(runId)?.finished;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
