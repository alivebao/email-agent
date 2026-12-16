import type { ToolDefinition } from "../types.ts";
import { loadEmails, appendSentEmail, findEmail } from "../mail-store.ts";

// TODO（P6 第一个 B 模式任务）：实现并返回 list_emails / read_email / send_email 三个工具。
// 接口与验收测试见 tests/tools.test.ts 和 README 的“待实现”部分。

function toSnippet(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 80);
}


export function createEmailTools(): ToolDefinition[] {
  const listEmailsTool: ToolDefinition = {
    name: "list_emails",
    description: "List all emails in the inbox.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "可选。按发件人、主题、正文做不区分大小写过滤的搜索词。",
        },
      },
      additionalProperties: false,
    },
    async execute(args) {
      // 邮件数据从 data/emails.json 读取（loadEmails 内部使用 MAIL_DATA_DIR ?? data/）
      const emails = await loadEmails();
      const query =
        typeof args.query === "string" ? args.query.trim().toLowerCase() : "";

      const matched = query
        ? emails.filter((email) =>
            [email.from, email.subject, email.body].some((field) =>
              field.toLowerCase().includes(query),
            ),
          )
        : emails;

      return {
        count: matched.length,
        emails: matched.map((email) => ({
          id: email.id,
          from: email.from,
          subject: email.subject,
          receivedAt: email.receivedAt,
          snippet: toSnippet(email.body),
        })),
      };
    }
  };
  const readEmailTool: ToolDefinition = {
    name: "read_email",
    description: "Read a specific email.",
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The ID of the email to read.",
        },
      },
      required: ["id"],
    },
    async execute(args) {
      const id = args.id as string;
      const email = await findEmail(id);
      if (!email) {
        throw new Error(`未找到邮件: ${id}`);
      }
      return { email };
    },
  };
  const sendEmailTool: ToolDefinition = {
    name: "send_email",
    description: "Send a new email.",
    parameters: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "The recipient's email address.",
        },
        subject: {
          type: "string",
          description: "The subject of the email.",
        },
        body: {
          type: "string",
          description: "The body of the email.",
        },
        replyToId: {
          type: "string",
          description: "可选。回复某封邮件时填写原邮件 id。",
        },
      },
      required: ["to", "subject", "body"],
      additionalProperties: false,
    },
    requiresApproval: true,
    async execute(args) {
      const record = await appendSentEmail({
        to: args.to as string,
        subject: args.subject as string,
        body: args.body as string,
        replyToId:
          typeof args.replyToId === "string" ? args.replyToId : undefined,
      });
      return {
        sentId: record.sentId,
        to: record.to,
        subject: record.subject,
        sentAt: record.sentAt,
        status: "saved_to_local_outbox",
      };
    }
  };
  return [listEmailsTool, readEmailTool, sendEmailTool];
}
