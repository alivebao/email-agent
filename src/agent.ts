import type {
  AgentEvent,
  AgentMessage,
  AgentResult,
  ModelProvider,
  ModelResponse,
  RunOptions,
  ToolCall,
  ToolApprovalHandler,
  ToolDefinition,
  ToolSpec,
} from "./types.ts";
import { validateToolArguments } from "./tools/index.ts";

export interface AgentOptions {
  provider: ModelProvider;
  tools: ToolDefinition[];
  systemPrompt: string;
  maxSteps: number;
  onEvent?: (event: AgentEvent) => void;
  approveTool?: ToolApprovalHandler;
}

export class Agent {
  private readonly provider: ModelProvider;
  private readonly tools: ToolDefinition[];
  private readonly toolMap: Map<string, ToolDefinition>;
  private readonly systemPrompt: string;
  private readonly maxSteps: number;
  private readonly onEvent?: (event: AgentEvent) => void;
  private readonly approveTool?: ToolApprovalHandler;

  constructor(options: AgentOptions) {
    if (!Number.isInteger(options.maxSteps) || options.maxSteps < 1) {
      throw new Error("maxSteps 必须是大于 0 的整数");
    }

    this.provider = options.provider;
    this.tools = options.tools;
    this.toolMap = new Map(
      options.tools.map((tool) => [tool.name, tool]),
    );
    this.systemPrompt = options.systemPrompt;
    this.maxSteps = options.maxSteps;
    this.onEvent = options.onEvent;
    this.approveTool = options.approveTool;
  }

  async run(userInput: string, options?: RunOptions): Promise<AgentResult> {
    const signal = options?.signal;
    const messages: AgentMessage[] = [
      { role: "system", content: this.systemPrompt },
      { role: "user", content: userInput },
    ];
    const toolSpecs: ToolSpec[] = this.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));

    for (let step = 1; step <= this.maxSteps; step++) {
      if (signal?.aborted) {
        return this.cancelled(step - 1, messages);
      }
      this.emit({ type: "step", step });

      let response: ModelResponse;
      try {
        response = await this.provider.complete(messages, toolSpecs, {
          onTextDelta: (delta) => {
            if (signal?.aborted) {
              return;
            }
            this.emit({ type: "assistant_delta", step, delta });
          },
          signal,
        });
      } catch (error) {
        if (signal?.aborted) {
          return this.cancelled(step, messages);
        }
        throw error;
      }

      if (signal?.aborted) {
        return this.cancelled(step, messages);
      }

      this.emit({
        type: "assistant",
        step,
        content: response.content,
        toolCalls: response.toolCalls,
        usage: response.usage,
      });

      if (response.toolCalls.length === 0) {
        const content = response.content ?? "";
        messages.push({ role: "assistant", content });
        this.emit({ type: "final", step, content });
        return {
          answer: content,
          stopReason: "completed",
          steps: step,
          messages,
        };
      }

      if (signal?.aborted) {
        return this.cancelled(step, messages);
      }

      messages.push({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      for (const call of response.toolCalls) {
        if (signal?.aborted) {
          return this.cancelled(step, messages);
        }
        this.emit({ type: "tool_call", step, call });
        const { ok, content } = await this.executeTool(call, step);
        messages.push({
          role: "tool",
          toolCallId: call.id,
          content,
        });
        this.emit({
          type: "tool_result",
          step,
          callId: call.id,
          name: call.name,
          ok,
          content,
        });
      }

      if (signal?.aborted) {
        return this.cancelled(step, messages);
      }

      if (step === this.maxSteps) {
        const message = `已达到最大步数 ${this.maxSteps}，模型仍在请求工具，停止继续循环。`;
        this.emit({ type: "max_steps", step, message });
        return {
          answer: null,
          stopReason: "max_steps",
          steps: step,
          messages,
          error: message,
        };
      }
    }

    throw new Error("Agent 循环意外结束");
  }

  private cancelled(step: number, messages: AgentMessage[]): AgentResult {
    const message = "用户取消了本次运行。";
    this.emit({ type: "cancelled", step, message });
    return {
      answer: null,
      stopReason: "cancelled",
      steps: step,
      messages,
    };
  }

  private async executeTool(
    call: ToolCall,
    step: number,
  ): Promise<{ ok: boolean; content: string }> {
    const tool = this.toolMap.get(call.name);
    if (!tool) {
      return toolError(`未知工具: ${call.name}`);
    }

    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(call.arguments || "{}");
    } catch (error) {
      return toolError(`工具参数不是合法 JSON: ${errorMessage(error)}`);
    }

    const validationError = validateToolArguments(tool.parameters, rawArgs);
    if (validationError) {
      return toolError(`参数校验失败: ${validationError}`);
    }

    if (tool.requiresApproval) {
      this.emit({ type: "approval_required", step, call });

      if (!this.approveTool) {
        this.emit({
          type: "approval_result",
          step,
          callId: call.id,
          approved: false,
        });
        return toolError(
          `高风险工具 ${call.name} 需要用户确认，但当前没有配置审批处理器，操作未执行`,
        );
      }

      let approved: boolean;
      try {
        approved =
          (await this.approveTool({ step, call, tool })) === true;
      } catch (error) {
        this.emit({
          type: "approval_result",
          step,
          callId: call.id,
          approved: false,
        });
        return toolError(`工具审批失败: ${errorMessage(error)}`);
      }

      this.emit({
        type: "approval_result",
        step,
        callId: call.id,
        approved,
      });

      if (!approved) {
        return toolError(`用户未批准高风险工具: ${call.name}`);
      }
    }

    try {
      const result = await tool.execute(rawArgs as Record<string, unknown>);
      return {
        ok: true,
        content: JSON.stringify({ ok: true, result }),
      };
    } catch (error) {
      return toolError(`工具执行失败: ${errorMessage(error)}`);
    }
  }

  private emit(event: AgentEvent): void {
    this.onEvent?.(event);
  }
}

function toolError(message: string): { ok: false; content: string } {
  return {
    ok: false,
    content: JSON.stringify({ ok: false, error: message }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
