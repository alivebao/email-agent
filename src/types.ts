export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolParameterProperty {
  type: "string" | "number" | "boolean";
  description?: string;
  minLength?: number;
}

export interface ToolParameters {
  type: "object";
  properties: Record<string, ToolParameterProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolParameters;
  requiresApproval?: boolean;
  execute: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export type ToolSpec = Omit<ToolDefinition, "execute" | "requiresApproval">;

export interface ToolApprovalRequest {
  step: number;
  call: ToolCall;
  tool: ToolDefinition;
}

export type ToolApprovalHandler = (
  request: ToolApprovalRequest,
) => boolean | Promise<boolean>;

export interface ModelUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface ModelResponse {
  content: string | null;
  toolCalls: ToolCall[];
  usage?: ModelUsage;
}

export interface ModelStreamOptions {
  onTextDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface RunOptions {
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly id: string;
  complete(
    messages: AgentMessage[],
    tools: ToolSpec[],
    options?: ModelStreamOptions,
  ): Promise<ModelResponse>;
}

export type AgentEvent =
  | { type: "step"; step: number }
  | { type: "assistant_delta"; step: number; delta: string }
  | {
      type: "assistant";
      step: number;
      content: string | null;
      toolCalls: ToolCall[];
      usage?: ModelUsage;
    }
  | { type: "tool_call"; step: number; call: ToolCall }
  | { type: "approval_required"; step: number; call: ToolCall }
  | {
      type: "approval_result";
      step: number;
      callId: string;
      approved: boolean;
    }
  | {
      type: "tool_result";
      step: number;
      callId: string;
      name: string;
      ok: boolean;
      content: string;
    }
  | { type: "final"; step: number; content: string }
  | { type: "max_steps"; step: number; message: string }
  | { type: "cancelled"; step: number; message: string };

export type StopReason = "completed" | "max_steps" | "cancelled";

export interface AgentResult {
  answer: string | null;
  stopReason: StopReason;
  steps: number;
  messages: AgentMessage[];
  error?: string;
}
