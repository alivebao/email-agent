import type { ToolDefinition } from "../types.ts";
import { createEmailTools } from "./email-tools.ts";
import { createSampleTools } from "./sample-tools.ts";

export { createEmailTools, createSampleTools };

export function validateToolArguments(
  parameters: ToolDefinition["parameters"],
  rawArgs: unknown,
): string | null {
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
    return "参数必须是 JSON 对象";
  }

  const args = rawArgs as Record<string, unknown>;

  for (const name of parameters.required ?? []) {
    if (!(name in args) || args[name] === undefined) {
      return `缺少必填参数: ${name}`;
    }
  }

  if (parameters.additionalProperties === false) {
    for (const name of Object.keys(args)) {
      if (!(name in parameters.properties)) {
        return `不支持的参数: ${name}`;
      }
    }
  }

  for (const [name, schema] of Object.entries(parameters.properties)) {
    const value = args[name];
    if (value === undefined) {
      continue;
    }

    if (schema.type === "string") {
      if (typeof value !== "string") {
        return `参数 ${name} 必须是字符串`;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        return `参数 ${name} 长度不能小于 ${schema.minLength}`;
      }
    } else if (schema.type === "number") {
      if (typeof value !== "number" || Number.isNaN(value)) {
        return `参数 ${name} 必须是数字`;
      }
    } else if (schema.type === "boolean") {
      if (typeof value !== "boolean") {
        return `参数 ${name} 必须是布尔值`;
      }
    }
  }

  return null;
}
