// 一次性 UI 冒烟脚本：用真实 Chrome（CDP）跑三条路径并截图。
// 需要本机已启动 email-agent 服务（默认 http://127.0.0.1:3011）。
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME =
  process.env.CHROME_PATH ??
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const BASE = process.env.SMOKE_BASE_URL ?? "http://127.0.0.1:3011";
const DEBUG_PORT = 9333;
const DOCS_DIR = "docs";

const userDataDir = await mkdtemp(join(tmpdir(), "email-agent-chrome-"));
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1440,1300",
    `${BASE}/`,
  ],
  { stdio: "ignore" },
);

let ws;
try {
  const target = await waitForTarget();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(JSON.stringify(message.error)));
      } else {
        resolve(message.result);
      }
    }
  });

  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send("Runtime.enable");
  await send("Page.enable");

  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(JSON.stringify(result.exceptionDetails));
    }
    return result.result.value;
  }

  async function waitFor(predicateExpression, timeoutMs = 90000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(predicateExpression)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`等待超时: ${predicateExpression}`);
  }

  function textIncludes(text) {
    return `document.body.innerText.includes(${JSON.stringify(text)})`;
  }

  async function clickButton(label) {
    const clicked = await evaluate(`(() => {
      const btn = [...document.querySelectorAll("button")].find(
        (button) => button.textContent.trim() === ${JSON.stringify(label)}
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) {
      throw new Error(`找不到按钮: ${label}`);
    }
  }

  async function setInput(value) {
    await evaluate(`(() => {
      const el = document.querySelector("#task-input");
      if (!el) throw new Error("找不到输入框");
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }

  async function screenshot(name) {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(DOCS_DIR, name), Buffer.from(data, "base64"));
    console.log(`截图已保存: ${join(DOCS_DIR, name)}`);
  }

  await waitFor(textIncludes("邮件助理"));
  console.log("页面已加载");

  // 1) 读取邮件路径
  await setInput("读一下邮件 m02，告诉我培训时间和形式。");
  await clickButton("开始运行");
  await waitFor(textIncludes("运行中"));
  await waitFor(textIncludes("已完成"));
  await waitFor(textIncludes("14:00"));
  const toolbarText = await evaluate("document.body.innerText");
  if (!toolbarText.includes("事件日志") || !toolbarText.includes("read_email")) {
    throw new Error("事件日志或工具状态没有渲染");
  }
  await screenshot("ui-run-read.png");
  console.log("路径 1 通过：流式运行完成 + 工具与事件日志渲染");

  // 2) 审批拒绝路径
  await setInput(
    "请给林晓（lin.xiao@northwind.example）发送一封邮件，主题是“Re: 关于企业版报价的咨询”，正文说明我们可以安排本周五下午演示。请直接发送。",
  );
  await clickButton("开始运行");
  await waitFor(textIncludes("需要人工审批"));
  await screenshot("ui-approval.png");
  await clickButton("拒绝");
  await waitFor(textIncludes("已完成"));
  const afterReject = await evaluate("document.body.innerText");
  if (
    !afterReject.includes("未获批准") &&
    !afterReject.includes("尚未发送") &&
    !afterReject.includes("未发送")
  ) {
    throw new Error("拒绝后的最终回答没有体现未发送");
  }
  await screenshot("ui-after-reject.png");
  console.log("路径 2 通过：审批卡片 + 拒绝后不发送");

  // 3) 取消路径
  await setInput("请逐封读一下收件箱里的每一封邮件，并详细总结。");
  await clickButton("开始运行");
  await waitFor(textIncludes("运行中"));
  await clickButton("取消运行");
  await waitFor(textIncludes("已取消"));
  await screenshot("ui-cancelled.png");
  console.log("路径 3 通过：取消运行");

  console.log("UI 冒烟全部通过");
} finally {
  ws?.close();
  chrome.kill();
  await new Promise((resolve) => {
    if (chrome.exitCode !== null) {
      resolve(undefined);
      return;
    }
    chrome.once("exit", resolve);
    setTimeout(resolve, 3000);
  });
  await rm(userDataDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  }).catch(() => {});
}

async function waitForTarget() {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
      const targets = await response.json();
      const page = targets.find(
        (item) =>
          item.type === "page" &&
          typeof item.url === "string" &&
          item.url.startsWith(BASE),
      );
      if (page?.webSocketDebuggerUrl) {
        return page;
      }
    } catch {
      // Chrome 还没起来
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("等待 Chrome 调试目标超时");
}
