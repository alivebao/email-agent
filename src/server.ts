import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OpenAICompatibleProvider } from "./providers/openai-compatible.ts";
import {
  RunManager,
  isTerminalEvent,
  type RunEvent,
} from "./run-manager.ts";
import type { ModelProvider, ToolDefinition } from "./types.ts";

const MAX_BODY_BYTES = 1_000_000;
const HEARTBEAT_MS = 15_000;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIST = resolve(PROJECT_ROOT, "web", "dist");

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export interface CreateEmailAgentServerOptions {
  manager?: RunManager;
  createProvider?: () => ModelProvider;
  tools?: ToolDefinition[];
  systemPrompt?: string;
  maxSteps?: number;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createEmailAgentServer(
  options: CreateEmailAgentServerOptions = {},
) {
  const manager =
    options.manager ??
    new RunManager({
      createProvider: options.createProvider ?? createProviderFromEnv,
      tools: options.tools,
      systemPrompt: options.systemPrompt,
      maxSteps: options.maxSteps,
    });

  const server = createHttpServer((req, res) => {
    void handleRequest(req, res, manager).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, status, { error: message });
    });
  });

  return { server, manager };
}

function createProviderFromEnv(): ModelProvider {
  const apiKey = process.env.AGENT_API_KEY?.trim();
  const baseUrl = process.env.AGENT_BASE_URL?.trim();
  const model = process.env.AGENT_MODEL?.trim();

  if (!apiKey || !baseUrl || !model) {
    throw new Error(
      "缺少 AGENT_API_KEY、AGENT_BASE_URL、AGENT_MODEL，请在 .env 中配置",
    );
  }

  return new OpenAICompatibleProvider({ apiKey, baseUrl, model });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  manager: RunManager,
): Promise<void> {
  const method = req.method ?? "GET";

  if (method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (pathname === "/api/runs" && method === "POST") {
    const body = await readJsonBody(req);
    const input = typeof body.input === "string" ? body.input.trim() : "";
    if (!input) {
      sendJson(res, 400, { error: "input 必须是非空字符串" });
      return;
    }
    if (input.length > 4000) {
      sendJson(res, 400, { error: "input 过长（最多 4000 字符）" });
      return;
    }

    const { runId } = manager.createRun(input);
    sendJson(res, 201, { runId });
    return;
  }

  const runMatch = /^\/api\/runs\/([^/]+)(?:\/(events|approval|cancel))?$/.exec(
    pathname,
  );
  if (!runMatch) {
    if (
      (method === "GET" || method === "HEAD") &&
      !pathname.startsWith("/api")
    ) {
      await serveStatic(pathname, res);
      return;
    }
    sendJson(res, 404, { error: "接口不存在" });
    return;
  }

  const runId = decodeURIComponent(runMatch[1] ?? "");
  const action = runMatch[2];

  if (!action && method === "GET") {
    const snapshot = manager.getSnapshot(runId);
    if (!snapshot) {
      sendJson(res, 404, { error: "未找到运行" });
      return;
    }
    sendJson(res, 200, snapshot);
    return;
  }

  if (action === "events" && method === "GET") {
    openEventStream(req, res, manager, runId, url);
    return;
  }

  if (action === "approval" && method === "POST") {
    const body = await readJsonBody(req);
    const callId = typeof body.callId === "string" ? body.callId : "";
    const approved = body.approved;

    if (!callId || typeof approved !== "boolean") {
      sendJson(res, 400, {
        error: "需要 callId（字符串）和 approved（布尔值）",
      });
      return;
    }

    const result = manager.approve(runId, callId, approved);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.message });
      return;
    }
    sendJson(res, 200, { ok: true, runId, callId, approved });
    return;
  }

  if (action === "cancel" && method === "POST") {
    const result = manager.cancel(runId);
    if (!result.ok) {
      sendJson(res, result.status, { error: result.message });
      return;
    }
    sendJson(res, 202, { ok: true, runId });
    return;
  }

  sendJson(res, 404, { error: "接口不存在" });
}

function openEventStream(
  req: IncomingMessage,
  res: ServerResponse,
  manager: RunManager,
  runId: string,
  url: URL,
): void {
  if (!manager.getSnapshot(runId)) {
    sendJson(res, 404, { error: "未找到运行" });
    return;
  }

  const lastEventId = req.headers["last-event-id"];
  const afterRaw =
    url.searchParams.get("after") ??
    (typeof lastEventId === "string" ? lastEventId : null);
  let after = 0;
  if (afterRaw !== null) {
    if (!/^\d+$/.test(afterRaw)) {
      sendJson(res, 400, { error: "after 必须是非负整数" });
      return;
    }
    after = Number(afterRaw);
    if (!Number.isSafeInteger(after)) {
      sendJson(res, 400, { error: "after 过大" });
      return;
    }
  }

  res.writeHead(200, {
    ...CORS_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  let closed = false;
  let heartbeat: NodeJS.Timeout | undefined;
  let subscription: { unsubscribe: () => void } | undefined;

  const cleanup = (): void => {
    closed = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    subscription?.unsubscribe();
  };
  res.on("close", cleanup);

  heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(": ping\n\n");
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const onEvent = (event: RunEvent): void => {
    if (closed) {
      return;
    }
    res.write(
      `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    );
    if (isTerminalEvent(event)) {
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      subscription?.unsubscribe();
      res.end();
    }
  };

  subscription = manager.subscribe(runId, after, onEvent) ?? undefined;
  if (!subscription) {
    cleanup();
    if (!res.writableEnded) {
      res.end();
    }
    return;
  }

  const latest = manager.getSnapshot(runId);
  if (latest?.terminal && !res.writableEnded) {
    cleanup();
    res.end();
  }
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  const filePath =
    pathname === "/"
      ? resolve(WEB_DIST, "index.html")
      : resolve(WEB_DIST, `.${pathname}`);
  const rel = relative(WEB_DIST, filePath);

  if (rel.startsWith("..") || isAbsolute(rel)) {
    sendJson(res, 403, { error: "禁止访问" });
    return;
  }

  let data: Buffer;
  try {
    data = await readFile(filePath);
  } catch {
    sendJson(res, 404, { error: "前端页面未构建或文件不存在，请先运行 npm run build:web" });
    return;
  }

  const extension = filePath.slice(filePath.lastIndexOf("."));
  const contentType =
    STATIC_CONTENT_TYPES[extension] ?? "application/octet-stream";
  res.writeHead(200, {
    ...CORS_HEADERS,
    "Content-Type": contentType,
    "Content-Length": data.length,
    "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=3600",
  });
  res.end(data);
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "请求体过大");
    }
    chunks.push(buffer);
  }

  if (size === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "请求体必须是合法的 JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function main(): void {
  const envPath = resolve(PROJECT_ROOT, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  if (
    !process.env.AGENT_API_KEY?.trim() ||
    !process.env.AGENT_BASE_URL?.trim() ||
    !process.env.AGENT_MODEL?.trim()
  ) {
    console.error(
      "缺少 AGENT_API_KEY、AGENT_BASE_URL、AGENT_MODEL，请在 .env 中配置后再启动服务。",
    );
    process.exitCode = 1;
    return;
  }

  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("PORT 必须是 1-65535 的整数");
    process.exitCode = 1;
    return;
  }

  const { server } = createEmailAgentServer();
  server.listen(port, "127.0.0.1", () => {
    console.log(`email-agent 服务已启动: http://127.0.0.1:${port}`);
  });
}

const isMainModule =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  main();
}
