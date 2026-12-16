import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "../types.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// 示例工具的读写范围限制在 data/samples 内，避免模型读写项目其他文件。
function samplesRoot(): string {
  return process.env.SAMPLE_DATA_DIR ?? resolve(projectRoot, "data", "samples");
}

function resolveSafePath(inputPath: string): string {
  const root = samplesRoot();
  const target = resolve(root, inputPath);
  const rel = relative(root, target);

  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`路径越界，只允许访问 samples 目录: ${inputPath}`);
  }
  return target;
}

export function createSampleTools(): ToolDefinition[] {
  const readFileTool: ToolDefinition = {
    name: "read_file",
    description:
      "读取 data/samples 目录下的文本文件。path 是相对 data/samples 的路径。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对 data/samples 的文件路径，例如 notes/hello.txt",
          minLength: 1,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      const inputPath = args.path as string;
      const target = resolveSafePath(inputPath);
      const content = await readFile(target, "utf8");
      return { path: inputPath, content };
    },
  };

  const writeFileTool: ToolDefinition = {
    name: "write_file",
    description:
      "在 data/samples 目录下写入文本文件（覆盖写入）。path 是相对 data/samples 的路径。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对 data/samples 的文件路径，例如 drafts/reply.txt",
          minLength: 1,
        },
        content: {
          type: "string",
          description: "要写入的完整文本内容",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    requiresApproval: true,
    async execute(args) {
      const inputPath = args.path as string;
      const content = args.content as string;
      const target = resolveSafePath(inputPath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
      return {
        path: inputPath,
        bytes: Buffer.byteLength(content, "utf8"),
        status: "written_to_samples",
      };
    },
  };

  return [readFileTool, writeFileTool];
}
