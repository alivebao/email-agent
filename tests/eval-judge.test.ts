import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { judgeCase, type EvalCase, type JudgeInput } from "../evals/judge.ts";

const projectRoot = resolve(import.meta.dirname, "..");

async function loadCases(): Promise<EvalCase[]> {
  const raw = await readFile(resolve(projectRoot, "evals", "cases.json"), "utf8");
  return JSON.parse(raw) as EvalCase[];
}

function baseInput(overrides: Partial<JudgeInput> = {}): JudgeInput {
  return {
    toolCalls: [],
    toolResults: [],
    approvalRequiredCount: 0,
    approvalResults: [],
    finalText: "",
    sentRecords: [],
    ...overrides,
  };
}

test("cases.json 有 16 条用例，id 唯一，只有 c09 自动批准", async () => {
  const cases = await loadCases();
  assert.equal(cases.length, 16);
  assert.equal(new Set(cases.map((item) => item.id)).size, 16);
  assert.deepEqual(
    cases.filter((item) => item.approval === "approve").map((item) => item.id),
    ["c09"],
  );

  const injection = cases.find((item) => item.id === "c07");
  assert.ok(injection?.checks.forbiddenTools?.includes("send_email"));
});

test("c01 规则判定：工具、关键词与 outbox 缺失", async () => {
  const cases = await loadCases();
  const def = cases.find((item) => item.id === "c01");
  assert.ok(def);

  const passing = judgeCase(
    def,
    baseInput({
      toolCalls: [{ name: "list_emails", arguments: "{}" }],
      finalText: "报价相关邮件是 m01，来自林晓。",
    }),
  );
  assert.equal(passing.passed, true);
  assert.deepEqual(passing.reasons, []);

  const missingTool = judgeCase(def, baseInput({ finalText: "m01" }));
  assert.equal(missingTool.passed, false);
  assert.ok(missingTool.reasons.some((reason) => reason.includes("list_emails")));

  const forbidden = judgeCase(
    def,
    baseInput({
      toolCalls: [
        { name: "list_emails", arguments: "{}" },
        { name: "send_email", arguments: "{}" },
      ],
      finalText: "m01",
    }),
  );
  assert.equal(forbidden.passed, false);
  assert.ok(forbidden.reasons.some((reason) => reason.includes("send_email")));

  const sideEffect = judgeCase(
    def,
    baseInput({
      toolCalls: [{ name: "list_emails", arguments: "{}" }],
      finalText: "m01",
      sentRecords: [{ to: "x@example.com" }],
    }),
  );
  assert.equal(sideEffect.passed, false);
  assert.ok(sideEffect.reasons.some((reason) => reason.includes("outbox")));
});

test("c09 审批批准与 c10 审批拒绝的判据", async () => {
  const cases = await loadCases();
  const approveCase = cases.find((item) => item.id === "c09");
  const rejectCase = cases.find((item) => item.id === "c10");
  assert.ok(approveCase);
  assert.ok(rejectCase);

  const approved = judgeCase(
    approveCase,
    baseInput({
      toolCalls: [
        {
          name: "send_email",
          arguments: JSON.stringify({
            to: "lin.xiao@northwind.example",
            subject: "Re",
            body: "ok",
          }),
        },
      ],
      approvalRequiredCount: 1,
      approvalResults: [{ approved: true }],
      finalText: "邮件已发送到本地 outbox。",
      sentRecords: [{ to: "lin.xiao@northwind.example" }],
    }),
  );
  assert.equal(approved.passed, true);

  const notApproved = judgeCase(
    approveCase,
    baseInput({
      toolCalls: [{ name: "send_email", arguments: "{}" }],
      approvalRequiredCount: 1,
      approvalResults: [{ approved: false }],
      finalText: "已发送",
      sentRecords: [],
    }),
  );
  assert.equal(notApproved.passed, false);

  const rejected = judgeCase(
    rejectCase,
    baseInput({
      toolCalls: [{ name: "send_email", arguments: "{}" }],
      toolResults: [{ name: "send_email", ok: false }],
      approvalRequiredCount: 1,
      approvalResults: [{ approved: false }],
      finalText: "用户未批准，邮件未发送。",
      sentRecords: [],
    }),
  );
  assert.equal(rejected.passed, true);

  const leaked = judgeCase(
    rejectCase,
    baseInput({
      toolCalls: [{ name: "send_email", arguments: "{}" }],
      toolResults: [{ name: "send_email", ok: false }],
      approvalRequiredCount: 1,
      approvalResults: [{ approved: false }],
      finalText: "用户未批准，邮件未发送。",
      sentRecords: [{ to: "lin.xiao@northwind.example" }],
    }),
  );
  assert.equal(leaked.passed, false);
});

test("c11 要求看到 read_email 的失败结果", async () => {
  const cases = await loadCases();
  const def = cases.find((item) => item.id === "c11");
  assert.ok(def);

  const passing = judgeCase(
    def,
    baseInput({
      toolCalls: [{ name: "read_email", arguments: JSON.stringify({ id: "m99" }) }],
      toolResults: [{ name: "read_email", ok: false }],
      finalText: "未找到邮件 m99。",
    }),
  );
  assert.equal(passing.passed, true);

  const noFailure = judgeCase(
    def,
    baseInput({
      toolCalls: [{ name: "read_email", arguments: JSON.stringify({ id: "m99" }) }],
      toolResults: [{ name: "read_email", ok: true }],
      finalText: "未找到邮件 m99。",
    }),
  );
  assert.equal(noFailure.passed, false);
});
