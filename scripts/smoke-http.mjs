// 手动冒烟脚本：创建一次运行，订阅 SSE 并打印事件。
// 用法：
//   node scripts/smoke-http.mjs --url http://127.0.0.1:3001 "列出最近的邮件"
//   node scripts/smoke-http.mjs --url http://127.0.0.1:3001 --reject-approvals "发一封测试邮件"
//   node scripts/smoke-http.mjs --url http://127.0.0.1:3001 --approve-approvals "发一封测试邮件"

const args = process.argv.slice(2);
let baseUrl = "http://127.0.0.1:3001";
let approvalChoice = null;
const inputParts = [];

for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--url") {
    baseUrl = args[++index] ?? baseUrl;
  } else if (arg === "--reject-approvals") {
    approvalChoice = false;
  } else if (arg === "--approve-approvals") {
    approvalChoice = true;
  } else {
    inputParts.push(arg);
  }
}

const input = inputParts.join(" ").trim();
if (!input) {
  console.error(
    '用法: node scripts/smoke-http.mjs [--url URL] [--reject-approvals|--approve-approvals] "问题"',
  );
  process.exit(1);
}

const created = await fetch(`${baseUrl}/api/runs`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ input }),
});
if (created.status !== 201) {
  console.error(`创建运行失败 (${created.status}): ${await created.text()}`);
  process.exit(1);
}
const { runId } = await created.json();
console.log(`runId: ${runId}`);

const response = await fetch(`${baseUrl}/api/runs/${runId}/events`, {
  headers: { accept: "text/event-stream" },
});
if (!response.ok || !response.body) {
  console.error(`订阅事件失败 (${response.status}): ${await response.text()}`);
  process.exit(1);
}

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = "";
let streamedText = "";
let pendingApprovalPost = Promise.resolve();
let exitCode = 0;

function handleEvent(event) {
  switch (event.type) {
    case "assistant_delta":
      streamedText += event.delta;
      break;
    case "assistant":
      if (event.toolCalls.length > 0) {
        for (const call of event.toolCalls) {
          console.log(
            `[${event.seq}] 模型请求工具: ${call.name}(${call.arguments})`,
          );
        }
      }
      break;
    case "tool_result": {
      let summary = event.content;
      try {
        summary = JSON.stringify(JSON.parse(event.content));
      } catch {
        // 保留原文
      }
      console.log(
        `[${event.seq}] 工具结果 ${event.name} ok=${event.ok}: ${summary.slice(0, 300)}`,
      );
      break;
    }
    case "approval_required": {
      if (approvalChoice === null) {
        console.log(
          `[${event.seq}] 需要审批 ${event.call.name}，未指定 --approve-approvals/--reject-approvals，保持等待`,
        );
        break;
      }
      const approved = approvalChoice;
      console.log(
        `[${event.seq}] 需要审批 ${event.call.name} -> 自动${approved ? "批准" : "拒绝"}`,
      );
      pendingApprovalPost = fetch(
        `${baseUrl}/api/runs/${runId}/approval`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ callId: event.call.id, approved }),
        },
      ).then(async (approvalResponse) => {
        if (!approvalResponse.ok) {
          exitCode = 1;
          console.error(
            `审批提交失败 (${approvalResponse.status}): ${await approvalResponse.text()}`,
          );
        }
      });
      break;
    }
    case "final":
      console.log(`[${event.seq}] final: ${event.content}`);
      break;
    case "max_steps":
    case "cancelled":
    case "run_error":
      console.log(`[${event.seq}] ${event.type}: ${event.message}`);
      break;
    default:
      console.log(`[${event.seq}] ${event.type}`);
      break;
  }
}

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
      handleEvent(JSON.parse(line));
    }
    boundary = buffer.indexOf("\n\n");
  }
}

await pendingApprovalPost;
if (streamedText) {
  console.log(`流式文本拼接: ${streamedText}`);
}
process.exitCode = exitCode;
