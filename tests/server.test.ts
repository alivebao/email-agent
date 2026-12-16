import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getSentFilePath } from "../src/mail-store.ts";
import { RunManager, type RunEvent } from "../src/run-manager.ts";
import { createEmailAgentServer } from "../src/server.ts";
import { createEmailTools } from "../src/tools/index.ts";
import type {
  ModelProvider,
  ModelResponse,
  ToolDefinition,
} from "../src/types.ts";

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(
  providerFactory: () => ModelProvider,
  options: { tools?: ToolDefinition[]; maxSteps?: number } = {},
): Promise<TestServer> {
  const manager = new RunManager({
    createProvider: providerFactory,
    tools: options.tools ?? [],
    systemPrompt: "test",
    maxSteps: options.maxSteps ?? 3,
  });
  const { server } = createEmailAgentServer({ manager });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("无法获取测试端口");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      }),
  };
}

async function createRun(
  baseUrl: string,
  input: string,
): Promise<{ runId: string; status: number }> {
  const response = await fetch(`${baseUrl}/api/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input }),
  });
  if (response.status !== 201) {
    return { runId: "", status: response.status };
  }
  const body = (await response.json()) as { runId: string };
  return { runId: body.runId, status: response.status };
}

async function openSse(
  url: string,
  onEvent: (event: RunEvent) => void,
): Promise<void> {
  const response = await fetch(url, {
    headers: { accept: "text/event-stream" },
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /text\/event-stream/,
  );

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("SSE 响应没有 body");
  }

  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const dataLines = block
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice("data: ".length));
        for (const line of dataLines) {
          onEvent(JSON.parse(line) as RunEvent);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

test("创建运行、SSE 推送事件、快照与 after 回放", async () => {
  const provider: ModelProvider = {
    id: "fake-stream",
    async complete(_messages, _tools, options) {
      options?.onTextDelta?.("你好");
      options?.onTextDelta?.("，世界");
      return {
        content: "你好，世界",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
      };
    },
  };

  const { baseUrl, close } = await startTestServer(() => provider);
  try {
    const { runId, status } = await createRun(baseUrl, "打个招呼");
    assert.equal(status, 201);
    assert.match(runId, /^run_/);

    const events: RunEvent[] = [];
    await openSse(`${baseUrl}/api/runs/${runId}/events?after=0`, (event) => {
      events.push(event);
    });

    const types = events.map((event) => event.type);
    assert.ok(types.includes("step"));
    assert.ok(types.includes("assistant_delta"));
    assert.ok(types.includes("assistant"));
    assert.equal(events.at(-1)?.type, "final");
    assert.deepEqual(
      events.map((event) => event.seq),
      events.map((_event, index) => index + 1),
    );

    const finalEvent = events.at(-1);
    assert.equal(
      finalEvent?.type === "final" ? finalEvent.content : undefined,
      "你好，世界",
    );

    const snapshotResponse = await fetch(`${baseUrl}/api/runs/${runId}`);
    assert.equal(snapshotResponse.status, 200);
    const snapshot = (await snapshotResponse.json()) as {
      status: string;
      lastSeq: number;
      terminal: boolean;
      answer: string;
    };
    assert.equal(snapshot.status, "completed");
    assert.equal(snapshot.terminal, true);
    assert.equal(snapshot.lastSeq, events.length);
    assert.equal(snapshot.answer, "你好，世界");

    // after 回放：只收到最后一条
    const replay: RunEvent[] = [];
    await openSse(
      `${baseUrl}/api/runs/${runId}/events?after=${events.length - 1}`,
      (event) => {
        replay.push(event);
      },
    );
    assert.deepEqual(
      replay.map((event) => event.seq),
      [events.length],
    );
  } finally {
    await close();
  }
});

async function runApprovalScenario(approved: boolean): Promise<void> {
  const originalMailDataDir = process.env.MAIL_DATA_DIR;
  const tempDir = await mkdtemp(join(tmpdir(), "email-agent-server-test-"));
  process.env.MAIL_DATA_DIR = tempDir;

  const provider: ModelProvider = {
    id: "fake-approval",
    async complete(messages): Promise<ModelResponse> {
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_send_1",
              name: "send_email",
              arguments: JSON.stringify({
                to: "lin.xiao@northwind.example",
                subject: "Re: 关于企业版报价的咨询",
                body: "你好，我们可以安排演示。",
                replyToId: "m01",
              }),
            },
          ],
        };
      }
      return { content: "邮件已处理", toolCalls: [] };
    },
  };

  const { baseUrl, close } = await startTestServer(() => provider, {
    tools: createEmailTools(),
  });

  try {
    const { runId, status } = await createRun(baseUrl, "回复报价邮件");
    assert.equal(status, 201);

    const events: RunEvent[] = [];
    let approvalPost: Promise<Response> | undefined;

    await openSse(`${baseUrl}/api/runs/${runId}/events`, (event) => {
      events.push(event);
      if (event.type === "approval_required" && !approvalPost) {
        approvalPost = fetch(`${baseUrl}/api/runs/${runId}/approval`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ callId: event.call.id, approved }),
        });
      }
    });

    assert.ok(approvalPost);
    const approvalResponse = await approvalPost;
    assert.equal(approvalResponse.status, 200);

    const approvalResult = events.find(
      (event) => event.type === "approval_result",
    );
    assert.equal(
      approvalResult?.type === "approval_result"
        ? approvalResult.approved
        : undefined,
      approved,
    );

    const toolResult = events.find(
      (event) => event.type === "tool_result" && event.name === "send_email",
    );
    assert.equal(
      toolResult?.type === "tool_result" ? toolResult.ok : undefined,
      approved,
    );
    assert.equal(events.at(-1)?.type, "final");

    if (approved) {
      const raw = await readFile(getSentFilePath(), "utf8");
      assert.equal(raw.trim().split("\n").length, 1);
    } else {
      await assert.rejects(readFile(getSentFilePath(), "utf8"));
    }
  } finally {
    await close();
    if (originalMailDataDir === undefined) {
      delete process.env.MAIL_DATA_DIR;
    } else {
      process.env.MAIL_DATA_DIR = originalMailDataDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("审批拒绝：高风险工具不执行", async () => {
  await runApprovalScenario(false);
});

test("审批批准：写入本地 outbox", async () => {
  await runApprovalScenario(true);
});

test("取消运行：SSE 收到 cancelled，快照状态为 cancelled", async () => {
  const provider: ModelProvider = {
    id: "fake-hang",
    async complete(_messages, _tools, options) {
      return await new Promise<ModelResponse>((_resolve, reject) => {
        if (options?.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        options?.signal?.addEventListener(
          "abort",
          () => {
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  };

  const { baseUrl, close } = await startTestServer(() => provider);
  try {
    const { runId, status } = await createRun(baseUrl, "取消我");
    assert.equal(status, 201);

    const events: RunEvent[] = [];
    let cancelPost: Promise<Response> | undefined;

    await openSse(`${baseUrl}/api/runs/${runId}/events`, (event) => {
      events.push(event);
      if (event.type === "step" && !cancelPost) {
        cancelPost = fetch(`${baseUrl}/api/runs/${runId}/cancel`, {
          method: "POST",
        });
      }
    });

    assert.ok(cancelPost);
    const cancelResponse = await cancelPost;
    assert.equal(cancelResponse.status, 202);
    assert.equal(events.at(-1)?.type, "cancelled");

    const snapshotResponse = await fetch(`${baseUrl}/api/runs/${runId}`);
    const snapshot = (await snapshotResponse.json()) as {
      status: string;
      terminal: boolean;
    };
    assert.equal(snapshot.status, "cancelled");
    assert.equal(snapshot.terminal, true);
  } finally {
    await close();
  }
});

test("参数错误、未知运行与不匹配审批返回 4xx", async () => {
  const provider: ModelProvider = {
    id: "fake",
    async complete() {
      return { content: "ok", toolCalls: [] };
    },
  };

  const { baseUrl, close } = await startTestServer(() => provider);
  try {
    const badRun = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badRun.status, 400);

    assert.equal(
      (await fetch(`${baseUrl}/api/runs/run_missing`)).status,
      404,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/runs/run_missing/events`)).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/runs/run_missing/cancel`, {
          method: "POST",
        })
      ).status,
      404,
    );

    const { runId, status } = await createRun(baseUrl, "hi");
    assert.equal(status, 201);

    const badAfter = await fetch(
      `${baseUrl}/api/runs/${runId}/events?after=abc`,
    );
    assert.equal(badAfter.status, 400);

    const unknownApproval = await fetch(
      `${baseUrl}/api/runs/${runId}/approval`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callId: "call_missing", approved: true }),
      },
    );
    assert.equal(unknownApproval.status, 409);

    const badApproval = await fetch(
      `${baseUrl}/api/runs/${runId}/approval`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ callId: "call_missing" }),
      },
    );
    assert.equal(badApproval.status, 400);
  } finally {
    await close();
  }
});
