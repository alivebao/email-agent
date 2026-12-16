import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { join } from "node:path";
import { getSentFilePath } from "../src/mail-store.ts";
import { createEmailTools } from "../src/tools/index.ts";
import type { ToolDefinition } from "../src/types.ts";

interface ListResult {
  count: number;
  emails: Array<{
    id: string;
    from: string;
    subject: string;
    receivedAt: string;
    snippet: string;
  }>;
}

interface ReadResult {
  email: {
    id: string;
    subject: string;
    body: string;
  };
}

interface SendResult {
  sentId: string;
  to: string;
  subject: string;
  sentAt: string;
  status: string;
}

function getTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`缺少工具: ${name}`);
  }
  return tool;
}

test("工具集合与审批标记", () => {
  const tools = createEmailTools();

  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["list_emails", "read_email", "send_email"],
  );
  assert.equal(getTool(tools, "list_emails").requiresApproval ?? false, false);
  assert.equal(getTool(tools, "read_email").requiresApproval ?? false, false);
  assert.equal(getTool(tools, "send_email").requiresApproval, true);
});

test("list_emails 返回摘要并支持 query 过滤", async () => {
  const tools = createEmailTools();
  const list = getTool(tools, "list_emails");

  const all = (await list.execute({})) as ListResult;
  assert.equal(all.count, 15);
  assert.equal(all.emails.length, 15);
  assert.equal(all.emails[0]?.id, "m01");
  assert.ok(all.emails.every((email) => !("body" in email)));

  const hits = (await list.execute({ query: "培训" })) as ListResult;
  assert.deepEqual(
    hits.emails.map((email) => email.id),
    ["m02", "m11"],
  );

  const apiHits = (await list.execute({ query: "api" })) as ListResult;
  assert.ok(apiHits.emails.some((email) => email.id === "m13"));
});

test("read_email 返回完整邮件，未知 id 报错", async () => {
  const tools = createEmailTools();
  const read = getTool(tools, "read_email");

  const result = (await read.execute({ id: "m01" })) as ReadResult;
  assert.equal(result.email.id, "m01");
  assert.match(result.email.body, /企业版报价/);

  await assert.rejects(
    async () => {
      await read.execute({ id: "missing" });
    },
    /未找到邮件/,
  );
});

test("send_email 写入本地 outbox", async () => {
  const originalMailDataDir = process.env.MAIL_DATA_DIR;
  const tempDir = await mkdtemp(join(tmpdir(), "email-agent-test-"));

  try {
    process.env.MAIL_DATA_DIR = tempDir;
    const tools = createEmailTools();
    const send = getTool(tools, "send_email");

    const result = (await send.execute({
      to: "lin.xiao@northwind.example",
      subject: "Re: 关于企业版报价的咨询",
      body: "你好，我们可以安排演示。",
      replyToId: "m01",
    })) as SendResult;

    assert.match(result.sentId, /^sent_/);
    assert.equal(result.status, "saved_to_local_outbox");

    const raw = await readFile(getSentFilePath(), "utf8");
    const records = raw
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            sentId: string;
            to: string;
            subject: string;
            body: string;
            replyToId?: string;
            sentAt: string;
          },
      );

    assert.equal(records.length, 1);
    assert.equal(records[0]?.sentId, result.sentId);
    assert.equal(records[0]?.to, "lin.xiao@northwind.example");
    assert.equal(records[0]?.replyToId, "m01");
    assert.equal(records[0]?.body, "你好，我们可以安排演示。");
  } finally {
    if (originalMailDataDir === undefined) {
      delete process.env.MAIL_DATA_DIR;
    } else {
      process.env.MAIL_DATA_DIR = originalMailDataDir;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});
