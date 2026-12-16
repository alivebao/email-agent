export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ModelUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface RunEvent {
  seq: number;
  type: string;
  step?: number;
  delta?: string;
  content?: string | null;
  toolCalls?: ToolCall[];
  usage?: ModelUsage;
  call?: ToolCall;
  callId?: string;
  name?: string;
  ok?: boolean;
  approved?: boolean;
  message?: string;
}

export type ToolStatus =
  | "running"
  | "waiting_approval"
  | "approved"
  | "rejected"
  | "success"
  | "error";

export interface ToolEntry {
  callId: string;
  name: string;
  arguments: string;
  step: number;
  status: ToolStatus;
  result?: string;
}
