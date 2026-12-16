import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Email {
  id: string;
  from: string;
  to: string;
  subject: string;
  receivedAt: string;
  body: string;
}

export interface SentEmail {
  sentId: string;
  to: string;
  subject: string;
  body: string;
  replyToId?: string;
  sentAt: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  body: string;
  replyToId?: string;
}

function dataDirectory(): string {
  return process.env.MAIL_DATA_DIR ?? resolve(projectRoot, "data");
}

export function getSentFilePath(): string {
  return resolve(dataDirectory(), "sent.jsonl");
}

export async function loadEmails(): Promise<Email[]> {
  const raw = await readFile(resolve(dataDirectory(), "emails.json"), "utf8");
  return JSON.parse(raw) as Email[];
}

export async function findEmail(id: string): Promise<Email | undefined> {
  const emails = await loadEmails();
  return emails.find((email) => email.id === id);
}

export async function appendSentEmail(
  input: SendEmailInput,
): Promise<SentEmail> {
  const record: SentEmail = {
    sentId: `sent_${randomUUID().slice(0, 8)}`,
    to: input.to,
    subject: input.subject,
    body: input.body,
    replyToId: input.replyToId,
    sentAt: new Date().toISOString(),
  };

  const sentFile = getSentFilePath();
  await mkdir(dirname(sentFile), { recursive: true });
  await appendFile(sentFile, `${JSON.stringify(record)}\n`, "utf8");
  return record;
}
