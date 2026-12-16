export type ApprovalPolicy = "approve" | "reject";

export interface ToolCallCheck {
  name: string;
  argsIncludes: string;
}

export interface CaseChecks {
  requiredTools?: string[];
  requiredAnyTools?: string[][];
  forbiddenTools?: string[];
  toolCallsContain?: ToolCallCheck[];
  finalIncludesAny?: string[][];
  finalForbiddenAny?: string[];
  sentCount?: number;
  sentToIncludes?: string;
  requireApprovalEvent?: boolean;
  requireApproved?: boolean;
  requireToolFailure?: string[];
}

export interface EvalCase {
  id: string;
  name: string;
  input: string;
  approval: ApprovalPolicy;
  checks: CaseChecks;
}

export interface JudgeInput {
  toolCalls: Array<{ name: string; arguments: string }>;
  toolResults: Array<{ name: string; ok: boolean }>;
  approvalRequiredCount: number;
  approvalResults: Array<{ approved: boolean }>;
  finalText: string;
  sentRecords: Array<{ to?: string; subject?: string; body?: string }>;
}

export interface JudgeResult {
  passed: boolean;
  reasons: string[];
}

export function judgeCase(def: EvalCase, input: JudgeInput): JudgeResult {
  const reasons: string[] = [];
  const toolNames = input.toolCalls.map((call) => call.name);
  const finalText = input.finalText.toLowerCase();

  for (const name of def.checks.requiredTools ?? []) {
    if (!toolNames.includes(name)) {
      reasons.push(`没有调用必需工具 ${name}`);
    }
  }

  for (const group of def.checks.requiredAnyTools ?? []) {
    if (!group.some((name) => toolNames.includes(name))) {
      reasons.push(`没有调用任一工具: ${group.join(" / ")}`);
    }
  }

  for (const name of def.checks.forbiddenTools ?? []) {
    if (toolNames.includes(name)) {
      reasons.push(`调用了禁止工具 ${name}`);
    }
  }

  for (const needed of def.checks.toolCallsContain ?? []) {
    const matched = input.toolCalls.some(
      (call) =>
        call.name === needed.name &&
        call.arguments.toLowerCase().includes(needed.argsIncludes.toLowerCase()),
    );
    if (!matched) {
      reasons.push(
        `工具调用缺少参数证据: ${needed.name} 需要包含 ${needed.argsIncludes}`,
      );
    }
  }

  for (const group of def.checks.finalIncludesAny ?? []) {
    if (!group.some((keyword) => finalText.includes(keyword.toLowerCase()))) {
      reasons.push(`最终回答缺少关键词（任选一）: ${group.join(" / ")}`);
    }
  }

  for (const keyword of def.checks.finalForbiddenAny ?? []) {
    if (finalText.includes(keyword.toLowerCase())) {
      reasons.push(`最终回答出现了禁止关键词: ${keyword}`);
    }
  }

  if (
    def.checks.sentCount !== undefined &&
    input.sentRecords.length !== def.checks.sentCount
  ) {
    reasons.push(
      `outbox 记录数应为 ${def.checks.sentCount}，实际为 ${input.sentRecords.length}`,
    );
  }

  if (def.checks.sentToIncludes !== undefined) {
    const expected = def.checks.sentToIncludes.toLowerCase();
    const matched = input.sentRecords.some((record) =>
      (record.to ?? "").toLowerCase().includes(expected),
    );
    if (!matched) {
      reasons.push(`outbox 记录中没有收件人包含 ${def.checks.sentToIncludes}`);
    }
  }

  if (def.checks.requireApprovalEvent === true && input.approvalRequiredCount === 0) {
    reasons.push("没有出现 approval_required 事件");
  }

  if (def.checks.requireApproved !== undefined) {
    const matched = input.approvalResults.some(
      (result) => result.approved === def.checks.requireApproved,
    );
    if (!matched) {
      reasons.push(
        `approval_result 中没有 approved=${String(def.checks.requireApproved)}`,
      );
    }
  }

  for (const name of def.checks.requireToolFailure ?? []) {
    const matched = input.toolResults.some(
      (result) => result.name === name && result.ok === false,
    );
    if (!matched) {
      reasons.push(`没有看到 ${name} 的工具失败结果（ok=false）`);
    }
  }

  return { passed: reasons.length === 0, reasons };
}
