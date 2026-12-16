import type {
  AgentMessage,
  ModelProvider,
  ModelResponse,
  ModelStreamOptions,
  ModelUsage,
  ToolCall,
  ToolSpec,
} from "../types.ts";

export interface OpenAICompatibleOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface OpenAIStreamToolCallDelta {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: OpenAIStreamToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenAIUsage;
  error?: {
    message?: string;
  };
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id = "openai-compatible";
  private readonly options: OpenAICompatibleOptions;
  private readonly timeoutMs: number;

  constructor(options: OpenAICompatibleOptions) {
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async complete(
    messages: AgentMessage[],
    tools: ToolSpec[],
    options?: ModelStreamOptions,
  ): Promise<ModelResponse> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: messages.map((message) => this.toOpenAIMessage(message)),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (tools.length > 0) {
      body.tools = tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      body.tool_choice = "auto";
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = options?.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;

    const response = await fetch(
      `${this.options.baseUrl.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: requestSignal,
      },
    );

    if (!response.ok) {
      const rawText = await response.text();
      throw new Error(
        `模型请求失败 (${response.status}): ${rawText.slice(0, 500)}`,
      );
    }

    if (!response.body) {
      throw new Error("模型响应没有 body，无法读取流");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const toolCallsByIndex = new Map<
      number,
      { id?: string; name: string; arguments: string }
    >();
    let buffer = "";
    let content = "";
    let usage: ModelUsage | undefined;
    let receivedDone = false;

    const handleLine = (rawLine: string): boolean => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) {
        return false;
      }

      const data = line.slice("data:".length).trim();
      if (data === "[DONE]") {
        return true;
      }
      if (!data) {
        return false;
      }

      let chunk: OpenAIStreamChunk;
      try {
        chunk = JSON.parse(data) as OpenAIStreamChunk;
      } catch {
        throw new Error(`模型流式响应包含非法 JSON: ${data.slice(0, 200)}`);
      }

      if (chunk.error?.message) {
        throw new Error(`模型返回错误: ${chunk.error.message}`);
      }

      if (chunk.usage) {
        usage = toModelUsage(chunk.usage);
      }

      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) {
        content += delta.content;
        options?.onTextDelta?.(delta.content);
      }

      for (const fragment of delta?.tool_calls ?? []) {
        const index = fragment.index ?? 0;
        const entry = toolCallsByIndex.get(index) ?? {
          id: undefined,
          name: "",
          arguments: "",
        };
        if (fragment.id) {
          entry.id = fragment.id;
        }
        if (fragment.function?.name) {
          entry.name += fragment.function.name;
        }
        if (fragment.function?.arguments) {
          entry.arguments += fragment.function.arguments;
        }
        toolCallsByIndex.set(index, entry);
      }

      return false;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        while (buffer.includes("\n")) {
          const newlineIndex = buffer.indexOf("\n");
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          if (handleLine(line)) {
            receivedDone = true;
            break;
          }
        }

        if (receivedDone) {
          break;
        }
      }

      if (!receivedDone) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          handleLine(buffer);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }

    const toolCalls: ToolCall[] = [...toolCallsByIndex.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => {
        if (!call.name) {
          throw new Error("模型返回了缺少函数名的工具调用");
        }
        return {
          id: call.id ?? `call_${index + 1}`,
          name: call.name,
          arguments: call.arguments,
        };
      });

    return {
      content: content.length > 0 ? content : null,
      toolCalls,
      usage,
    };
  }

  private toOpenAIMessage(message: AgentMessage): Record<string, unknown> {
    if (message.role === "assistant") {
      const result: Record<string, unknown> = {
        role: "assistant",
        content: message.content ?? "",
      };

      if (message.toolCalls && message.toolCalls.length > 0) {
        result.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: call.arguments,
          },
        }));
      }

      return result;
    }

    if (message.role === "tool") {
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content ?? "",
      };
    }

    return {
      role: message.role,
      content: message.content ?? "",
    };
  }
}

function toModelUsage(usage: OpenAIUsage | undefined): ModelUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    cachedTokens:
      usage.prompt_tokens_details?.cached_tokens ??
      usage.prompt_cache_hit_tokens,
    cacheHitTokens: usage.prompt_cache_hit_tokens,
    cacheMissTokens: usage.prompt_cache_miss_tokens,
  };
}
