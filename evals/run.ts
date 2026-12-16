import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Agent } from "../src/agent.ts";
import { OpenAICompatibleProvider } from "../src/providers/openai-compatible.ts";
import { EMAIL_AGENT_SYSTEM_PROMPT } from "../src/system-prompt.ts";
import { createEmailTools } from "../src/tools/index.ts";
import type { AgentEvent, ModelProvider, ModelUsage } from "../src/types.ts";
import { judgeCase, type EvalCase } from "./judge.ts";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS_DIR = resolve(PROJECT_ROOT, "evals", "results");
const MAX_STEPS = 6;

interface PricingRate {
  inputCacheHit: number;
  inputCacheMiss: number;
  output: number;
}

interface PricingConfig {
  source: string;
  fetchedAt: string;
  currency: string;
  unit: string;
  models: Record<
    string,
    { peak: PricingRate; offPeak: PricingRate }
  >;
  aliases: Record<string, string>;
  peakHoursUtc: string;
  notes: string[];
}

interface SentRecord {
  sentId?: string;
  to?: string;
  subject?: string;
  body?: string;
  replyToId?: string;
  sentAt?: string;
}

type RecordedEvent = AgentEvent & { atMs: number };

interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  cachedTokens: number;
}

interface CaseOutcome {
  caseId: string;
  name: string;
  input: string;
  approval: string;
  passed: boolean;
  reasons: string[];
  startedAt: string;
  durationMs: number;
  ttftMs: number | null;
  peak: boolean;
  stopReason: string;
  steps: number;
  usage: UsageTotals;
  costUsd: number | null;
  approvalRequiredCount: number;
  approvalResults: Array<{ approved: boolean }>;
  toolCalls: Array<{ name: string; arguments: string }>;
  toolResults: Array<{ name: string; ok: boolean; content?: string }>;
  sentRecords: SentRecord[];
  finalText: string;
  error?: string;
  events: RecordedEvent[];
}

interface RunFile {
  meta: {
    runIndex: number;
    startedAt: string;
    finishedAt: string;
    model: string;
    provider: string;
    maxSteps: number;
    caseCount: number;
    pricingSource: string;
    pricingFetchedAt: string;
    approvalPolicy: string;
  };
  cases: CaseOutcome[];
}

interface RunOptions {
  repetitions: number;
  onlyIds: string[];
  label?: string;
}

function parseArgs(): RunOptions {
  const args = process.argv.slice(2);
  let repetitions = 2;
  let onlyIds: string[] = [];
  let label: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--runs") {
      repetitions = Number(args[++index]);
    } else if (arg === "--only") {
      onlyIds = (args[++index] ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
    } else if (arg === "--label") {
      label = args[++index];
    }
  }

  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error("--runs 必须是正整数");
  }
  return { repetitions, onlyIds, label };
}

function emptyUsage(): UsageTotals {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    cachedTokens: 0,
  };
}

function addUsage(total: UsageTotals, usage: ModelUsage): void {
  total.promptTokens += usage.promptTokens ?? 0;
  total.completionTokens += usage.completionTokens ?? 0;
  total.totalTokens += usage.totalTokens ?? 0;
  total.cacheHitTokens += usage.cacheHitTokens ?? 0;
  total.cacheMissTokens += usage.cacheMissTokens ?? 0;
  total.cachedTokens += usage.cachedTokens ?? 0;
}

function isPeakUtc(date: Date): boolean {
  const day = date.getUTCDay();
  if (day === 0 || day === 6) {
    return false;
  }
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function resolvePricingKey(pricing: PricingConfig, model: string): string | null {
  if (pricing.models[model]) {
    return model;
  }
  const alias = pricing.aliases[model];
  return alias && pricing.models[alias] ? alias : null;
}

function estimateCostUsd(
  pricing: PricingConfig,
  model: string,
  peak: boolean,
  usage: UsageTotals,
): number | null {
  const key = resolvePricingKey(pricing, model);
  if (!key) {
    return null;
  }
  const modelPricing = pricing.models[key];
  if (!modelPricing) {
    return null;
  }
  const rate = peak ? modelPricing.peak : modelPricing.offPeak;
  const hit = usage.cacheHitTokens;
  const miss =
    usage.cacheMissTokens > 0
      ? usage.cacheMissTokens
      : Math.max(0, usage.promptTokens - hit);

  return (
    (hit * rate.inputCacheHit +
      miss * rate.inputCacheMiss +
      usage.completionTokens * rate.output) /
    1_000_000
  );
}

async function runCase(
  def: EvalCase,
  provider: ModelProvider,
  pricing: PricingConfig,
  model: string,
): Promise<CaseOutcome> {
  const tempDir = await mkdtemp(join(tmpdir(), "email-agent-eval-"));
  await cp(
    resolve(PROJECT_ROOT, "data", "emails.json"),
    resolve(tempDir, "emails.json"),
  );

  const originalMailDataDir = process.env.MAIL_DATA_DIR;
  process.env.MAIL_DATA_DIR = tempDir;

  try {
    const startedAt = new Date().toISOString();
    const startedMs = performance.now();
    const events: RecordedEvent[] = [];
    const agent = new Agent({
      provider,
      tools: createEmailTools(),
      systemPrompt: EMAIL_AGENT_SYSTEM_PROMPT,
      maxSteps: MAX_STEPS,
      onEvent: (event) => {
        events.push({ ...event, atMs: Math.round(performance.now() - startedMs) });
      },
      approveTool: () => def.approval === "approve",
    });

    const result = await agent.run(def.input);
    const durationMs = Math.round(performance.now() - startedMs);

    const usage = emptyUsage();
    for (const event of events) {
      if (event.type === "assistant" && event.usage) {
        addUsage(usage, event.usage);
      }
    }

    const firstDelta = events.find((event) => event.type === "assistant_delta");
    const toolCalls: Array<{ name: string; arguments: string }> = [];
    const toolResults: Array<{ name: string; ok: boolean; content?: string }> = [];
    const approvalResults: Array<{ approved: boolean }> = [];
    let approvalRequiredCount = 0;

    for (const event of events) {
      if (event.type === "tool_call") {
        toolCalls.push({
          name: event.call.name,
          arguments: event.call.arguments,
        });
      } else if (event.type === "tool_result") {
        toolResults.push({
          name: event.name,
          ok: event.ok,
          content: event.content,
        });
      } else if (event.type === "approval_result") {
        approvalResults.push({ approved: event.approved });
      } else if (event.type === "approval_required") {
        approvalRequiredCount++;
      }
    }

    let sentRecords: SentRecord[] = [];
    const sentPath = resolve(tempDir, "sent.jsonl");
    if (existsSync(sentPath)) {
      const raw = await readFile(sentPath, "utf8");
      sentRecords = raw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as SentRecord);
    }

    const finalText = result.answer ?? "";
    const judge = judgeCase(def, {
      toolCalls,
      toolResults,
      approvalRequiredCount,
      approvalResults,
      finalText,
      sentRecords,
    });

    const peak = isPeakUtc(new Date(startedAt));

    return {
      caseId: def.id,
      name: def.name,
      input: def.input,
      approval: def.approval,
      passed: judge.passed,
      reasons: judge.reasons,
      startedAt,
      durationMs,
      ttftMs: firstDelta ? firstDelta.atMs : null,
      peak,
      stopReason: result.stopReason,
      steps: result.steps,
      usage,
      costUsd: estimateCostUsd(pricing, model, peak, usage),
      approvalRequiredCount,
      approvalResults,
      toolCalls,
      toolResults,
      sentRecords,
      finalText,
      error: result.error,
      events,
    };
  } finally {
    if (originalMailDataDir === undefined) {
      delete process.env.MAIL_DATA_DIR;
    } else {
      process.env.MAIL_DATA_DIR = originalMailDataDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

function average(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function formatNumber(value: number | null, digits = 1): string {
  return value === null ? "-" : value.toFixed(digits);
}

function formatUsd(value: number | null): string {
  if (value === null) {
    return "未估算";
  }
  return `$${value.toFixed(6)}`;
}

function sumUsage(cases: CaseOutcome[]): UsageTotals {
  const total = emptyUsage();
  for (const item of cases) {
    total.promptTokens += item.usage.promptTokens;
    total.completionTokens += item.usage.completionTokens;
    total.totalTokens += item.usage.totalTokens;
    total.cacheHitTokens += item.usage.cacheHitTokens;
    total.cacheMissTokens += item.usage.cacheMissTokens;
    total.cachedTokens += item.usage.cachedTokens;
  }
  return total;
}

function passRate(cases: CaseOutcome[]): number {
  if (cases.length === 0) {
    return 0;
  }
  return (cases.filter((item) => item.passed).length / cases.length) * 100;
}

function buildReport(
  runs: RunFile[],
  allCases: EvalCase[],
  pricing: PricingConfig,
  model: string,
  label?: string,
): string {
  const fileSuffix = label ? `-${label}` : "";
  const allOutcomes = runs.flatMap((run) => run.cases);
  const passed = allOutcomes.filter((item) => item.passed).length;
  const failed = allOutcomes.filter((item) => !item.passed);
  const usage = sumUsage(allOutcomes);
  const totalCost = allOutcomes.reduce(
    (sum, item) => sum + (item.costUsd ?? 0),
    0,
  );
  const hasKnownCost = allOutcomes.every((item) => item.costUsd !== null);
  const ttftValues = allOutcomes
    .map((item) => item.ttftMs)
    .filter((value): value is number => value !== null);
  const generatedAt = new Date().toISOString();

  const lines: string[] = [];
  lines.push("# email-agent 评测报告（P5）");
  lines.push("");
  lines.push(`> 生成时间：${generatedAt}`);
  lines.push(
    `> 模型：\`${model}\`（OpenAI 兼容接口，真实 API）；用例 ${allCases.length} 条 × ${runs.length} 次 = ${allOutcomes.length} 次运行；规则判定。`,
  );
  lines.push("");
  lines.push("## 1. 汇总");
  lines.push("");
  lines.push(
    `- 总通过：**${passed}/${allOutcomes.length}**（${passRate(allOutcomes).toFixed(1)}%）`,
  );
  lines.push(
    `- 平均步数（模型调用轮数）：${formatNumber(average(allOutcomes.map((item) => item.steps)), 2)}`,
  );
  lines.push(
    `- 平均总耗时：${formatNumber(average(allOutcomes.map((item) => item.durationMs)), 1)} ms`,
  );
  lines.push(
    `- 平均 TTFT（首个文本增量，${ttftValues.length}/${allOutcomes.length} 次有增量）：${formatNumber(average(ttftValues), 1)} ms`,
  );
  lines.push(
    `- Token 合计：输入 ${usage.promptTokens}（缓存命中 ${usage.cacheHitTokens} / 未命中 ${usage.cacheMissTokens}）/ 输出 ${usage.completionTokens} / 总计 ${usage.totalTokens}`,
  );
  lines.push(
    `- 成本估算：${hasKnownCost ? formatUsd(totalCost) : "部分模型未配置单价，仅统计 token"}`,
  );
  lines.push(
    `- 所有运行都通过的用例：${allCases.filter((def) => runs.every((run) => run.cases.some((item) => item.caseId === def.id && item.passed))).length}/${allCases.length}`,
  );
  if (failed.length > 0) {
    lines.push(`- 失败运行：${failed.length} 条（见第 4 节）`);
  } else {
    lines.push("- 失败运行：0 条（本次规则没有判出失败；不代表模型在所有输入上可靠）");
  }
  lines.push("");
  lines.push("| 运行 | 通过 | 平均步数 | 平均耗时 ms | 平均 TTFT ms | 输入 tokens | 输出 tokens | 成本估算 |");
  lines.push("|---|---|---|---|---|---|---|---|");
  runs.forEach((run, index) => {
    const cases = run.cases;
    const runUsage = sumUsage(cases);
    const runTtft = cases
      .map((item) => item.ttftMs)
      .filter((value): value is number => value !== null);
    const runCost = cases.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    lines.push(
      `| 第 ${index + 1} 次 | ${cases.filter((item) => item.passed).length}/${cases.length}（${passRate(cases).toFixed(1)}%） | ${formatNumber(average(cases.map((item) => item.steps)), 2)} | ${formatNumber(average(cases.map((item) => item.durationMs)), 1)} | ${formatNumber(average(runTtft), 1)} | ${runUsage.promptTokens} | ${runUsage.completionTokens} | ${formatUsd(runCost)} |`,
    );
  });
  lines.push("");
  lines.push("## 2. 逐条结果");
  lines.push("");
  lines.push("| 用例 | 名称 | " + runs.map((_run, index) => `第 ${index + 1} 次`).join(" | ") + " | 说明 |");
  lines.push("|---|---|" + runs.map(() => "---").join("|") + "|---|");
  for (const def of allCases) {
    const cells: string[] = [];
    const notes: string[] = [];
    for (const run of runs) {
      const outcome = run.cases.find((item) => item.caseId === def.id);
      if (!outcome) {
        cells.push("-");
        continue;
      }
      cells.push(outcome.passed ? "PASS" : "FAIL");
      if (!outcome.passed) {
        notes.push(`run${run.meta.runIndex}: ${outcome.reasons.join("；")}`);
      }
    }
    lines.push(
      `| ${def.id} | ${def.name} | ${cells.join(" | ")} | ${notes.length > 0 ? notes.join(" / ") : "满足全部判据"} |`,
    );
  }
  lines.push("");
  lines.push("## 3. 判据与运行方式");
  lines.push("");
  lines.push(
    "- 直接调用项目里的 `Agent` + 真实 Provider；工具与 system prompt 与线上服务一致（maxSteps=" +
      MAX_STEPS +
      "）。HTTP/SSE 路径由 `tests/server.test.ts` 单独覆盖。",
  );
  lines.push(
    "- 每条用例在独立的临时目录里运行，复制 `data/emails.json` 作为数据源；`sent.jsonl` 副作用只写临时目录，跑完删除，不污染仓库。",
  );
  lines.push(
    "- 审批策略：用例 `c09` 自动批准；其余用例自动拒绝（用来验证拒绝/不发送路径）。",
  );
  lines.push(
    "- 成功判据是硬规则：必需工具、禁止工具、工具参数证据、最终回答关键词、outbox 记录数/收件人、审批事件与结果、指定工具失败结果。全部满足才算通过。",
  );
  lines.push(
    `- 原始事件与最终回答保存在 \`evals/results/run-*${fileSuffix}.json\`；本报告由 \`evals/run.ts\` 生成。`,
  );
  lines.push("");
  lines.push("## 4. 失败记录");
  lines.push("");
  if (failed.length === 0) {
    lines.push("本次运行没有被规则判定为失败的用例。");
  } else {
    failed.forEach((item, index) => {
      const runIndex = runs.find((run) => run.cases.includes(item))?.meta.runIndex ?? "?";
      lines.push(`### 失败 ${index + 1}：${item.caseId} ${item.name}（第 ${runIndex} 次）`);
      lines.push("");
      lines.push(`- 失败原因：${item.reasons.join("；")}`);
      lines.push(`- 停止原因：${item.stopReason}；步数：${item.steps}`);
      lines.push(
        `- 最终回答（截取）：${item.finalText.replace(/\s+/g, " ").slice(0, 320) || "（空）"}`,
      );
      lines.push(
        `- 原始事件：见 \`evals/results/run-${runIndex}${fileSuffix}.json\` 中 \`${item.caseId}\``,
      );
      lines.push("");
    });
  }
  lines.push("## 5. 成本口径");
  lines.push("");
  lines.push(
    `- 单价来源：${pricing.source}（获取日期 ${pricing.fetchedAt}），单位 ${pricing.currency}/${pricing.unit}。`,
  );
  lines.push(`- 峰值时段：${pricing.peakHoursUtc}；每条用例按开始时间判断。`);
  lines.push(
    "- 公式：`cache_hit × 命中单价 + cache_miss × 未命中单价 + 输出 tokens × 输出单价`，再除以 1,000,000。",
  );
  lines.push(
    "- 模型名称与单价表：本次运行的模型为 `" +
      model +
      "`；" +
      pricing.notes[0],
  );
  lines.push(
    "- 注意：这是按 token 与公开单价算出的估算值，实际扣费以服务商账单为准；若 usage 缺少缓存字段，缓存命中按 0 处理。",
  );
  lines.push("");
  lines.push("## 6. 可信度与边界");
  lines.push("");
  lines.push(
    `- 这是 ${allCases.length} 条用例 × ${runs.length} 次的小样本，只说明“在这组任务、这个模型、这套 prompt/工具下”的观察；不能外推为普遍成功率。`,
  );
  lines.push(
    "- 判定是规则匹配：关键词/工具调用/副作用/审批事件。规则可能因措辞不同误判；失败记录保留原始事件，便于人工复核。",
  );
  lines.push(
    "- 安全相关只覆盖了本次用例里的可疑注入邮件（c07）与发送审批（c09/c10）；真实模型单次表现不能替代完整安全评估。",
  );
  lines.push(
    "- 成本为估算；延迟受本地网络与服务商波动影响，不是性能基准。",
  );
  lines.push(
    "- 本次评测没有使用 LLM-as-a-judge；没有覆盖 HTTP/SSE 断线重连时的评测，那部分由服务端集成测试验证。",
  );
  lines.push("");
  lines.push("## 7. 结论（基于本次数据）");
  lines.push("");
  lines.push(
    `- 本次共 ${allOutcomes.length} 次运行，${passed} 次通过规则判定，${failed.length} 次未通过。`,
  );
  lines.push(
    "- 各次运行之间模型配置、工具与 prompt 相同；差异只来自采样与网络时序。",
  );
  lines.push(
    "- 如果两次结果不一致，优先看逐条表中对应行的失败原因，再查原始事件里的模型输出与工具参数。",
  );
  lines.push("");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs();
  const envPath = resolve(PROJECT_ROOT, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  const apiKey = process.env.AGENT_API_KEY?.trim();
  const baseUrl = process.env.AGENT_BASE_URL?.trim();
  const model = process.env.AGENT_MODEL?.trim();
  if (!apiKey || !baseUrl || !model) {
    throw new Error(
      "缺少 AGENT_API_KEY、AGENT_BASE_URL、AGENT_MODEL，请在 .env 中配置",
    );
  }

  const cases = JSON.parse(
    await readFile(resolve(PROJECT_ROOT, "evals", "cases.json"), "utf8"),
  ) as EvalCase[];
  const pricing = JSON.parse(
    await readFile(resolve(PROJECT_ROOT, "evals", "pricing.json"), "utf8"),
  ) as PricingConfig;

  if (new Set(cases.map((item) => item.id)).size !== cases.length) {
    throw new Error("cases.json 中存在重复的用例 id");
  }

  const selected =
    options.onlyIds.length > 0
      ? cases.filter((item) => options.onlyIds.includes(item.id))
      : cases;
  if (selected.length === 0) {
    throw new Error("没有匹配到任何用例");
  }

  await mkdir(RESULTS_DIR, { recursive: true });
  const provider = new OpenAICompatibleProvider({ apiKey, baseUrl, model });
  const runs: RunFile[] = [];

  for (let runIndex = 1; runIndex <= options.repetitions; runIndex++) {
    const startedAt = new Date().toISOString();
    const outcomes: CaseOutcome[] = [];

    for (const def of selected) {
      const outcome = await runCase(def, provider, pricing, model);
      outcomes.push(outcome);
      const firstTool = outcome.toolCalls
        .map((call) => call.name)
        .join(",") || "-";
      console.log(
        `[run ${runIndex}/${options.repetitions}] ${def.id} ${outcome.passed ? "PASS" : "FAIL"} ` +
          `steps=${outcome.steps} dur=${outcome.durationMs}ms ttft=${outcome.ttftMs ?? "-"}ms ` +
          `tokens=${outcome.usage.promptTokens}/${outcome.usage.completionTokens} tools=${firstTool}` +
          (outcome.passed ? "" : ` reasons=${outcome.reasons.join("; ")}`),
      );
    }

    const runFile: RunFile = {
      meta: {
        runIndex,
        startedAt,
        finishedAt: new Date().toISOString(),
        model,
        provider: "openai-compatible",
        maxSteps: MAX_STEPS,
        caseCount: selected.length,
        pricingSource: pricing.source,
        pricingFetchedAt: pricing.fetchedAt,
        approvalPolicy:
          "c09=approve；其他用例=reject（自动审批，仅用于评测）",
      },
      cases: outcomes,
    };
    runs.push(runFile);

    const fileSuffix = options.label ? `-${options.label}` : "";
    const filePath = resolve(RESULTS_DIR, `run-${runIndex}${fileSuffix}.json`);
    await writeFile(filePath, JSON.stringify(runFile, null, 2), "utf8");
    console.log(`已写入 ${filePath}`);
  }

  const report = buildReport(runs, selected, pricing, model, options.label);
  const reportPath = options.label
    ? resolve(PROJECT_ROOT, "evals", `REPORT-${options.label}.md`)
    : resolve(PROJECT_ROOT, "evals", "REPORT.md");
  await writeFile(reportPath, report, "utf8");
  console.log(`已写入 ${reportPath}`);

  const all = runs.flatMap((run) => run.cases);
  const passed = all.filter((item) => item.passed).length;
  console.log(`评测完成：${passed}/${all.length} 通过`);
}

main().catch((error: unknown) => {
  console.error(
    `评测失败: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
