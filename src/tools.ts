/**
 * 4. tools.ts —— 工具箱与人工审批层
 *    融合：c03（永不抛异常崩溃 + Zod 参数校验 + 只读并发/写串行）
 *          c16（上下文唯一匹配 edit_file）
 *          c19（工作区路径沙箱围栏 + HITL 人工审批 + 作用域免审通行证）
 *          c28（防篡改单测作弊硬门禁）
 */
import { exec } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { offloadLargeResult } from "./guards.ts";
import type { AgentTool, ApprovalDecision, SandboxMode, ToolCall, ToolContext, ToolResult } from "./types.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", ".agent_offload", "dist"]);

/** 路径沙箱围栏：确保 Agent 读写任何文件都绝不能跨出 workingDir 半步（防 ../../ 目录穿越） */
function resolveSafePath(workingDir: string, targetPath: string): string {
  const root = path.resolve(workingDir);
  const resolved = path.resolve(root, targetPath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Sandbox Violation: 路径 "${targetPath}" 越出了当前工作区边界 "${root}"`);
  }
  return resolved;
}

/** 递归扫描工作区文件 */
function walkFiles(dir: string, rootDir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, acc);
    } else {
      acc.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return acc;
}

/** c28 防作弊硬门禁：禁止大模型为了偷懒让测试变绿而注释/删除单测里的 assert 或加 .skip */
function detectTestWeakening(filePath: string, oldText: string, newText: string): string | null {
  const isTest = /\.(test|spec)\.[jt]sx?$/.test(filePath);
  if (!isTest) return null;

  const assertRegex = /\b(assert|expect|strictEqual|deepStrictEqual)\b/g;
  const oldAsserts = (oldText.match(assertRegex) ?? []).length;
  const newAsserts = (newText.match(assertRegex) ?? []).length;
  if (newAsserts < oldAsserts) {
    return `REFUSED (Test Weakening Guard): 检测到你试图删除单测文件 "${filePath}" 中的断言（${oldAsserts} -> ${newAsserts}）。请修复业务源码，严禁通过删改测试蒙混过关！`;
  }
  if (/\btest\.skip\b|\bit\.skip\b/.test(newText) && !/\btest\.skip\b|\bit\.skip\b/.test(oldText)) {
    return `REFUSED (Test Weakening Guard): 禁止在 "${filePath}" 中添加 .skip 跳过失败用例！`;
  }
  return null;
}

/* ==================================================================
 * 5 个核心开发工具定义
 * ================================================================== */

export const listFilesTool: AgentTool<{ subDir?: string }> = {
  name: "list_files",
  description: "列出工作区目录下的所有代码文件相对路径。USE WHEN: 刚接手任务需要先摸清目录结构时。",
  schema: z.object({
    subDir: z.string().optional().describe("可选子目录相对路径，不填默认扫描整个工作区"),
  }),
  readOnly: true,
  async run({ subDir }, ctx) {
    const target = resolveSafePath(ctx.workingDir, subDir || ".");
    if (!fs.existsSync(target)) return `ERROR: 目录不存在 "${subDir}"`;
    const files = walkFiles(target, ctx.workingDir);
    return files.length ? files.join("\n") : "(空目录)";
  },
};

export const grepTool: AgentTool<{ pattern: string; fileFilter?: string }> = {
  name: "grep",
  description:
    "在工作区文件中按关键词或正则表达式搜索代码行，返回 文件:行号:内容。USE WHEN: 读文件前先快速定位函数或报错位置，节省 Token。",
  schema: z.object({
    pattern: z.string().min(1).describe("要搜索的关键词或正则表达式"),
    fileFilter: z.string().optional().describe("可选文件名过滤子串，例如 '.ts' 或 'cart'"),
  }),
  readOnly: true,
  async run({ pattern, fileFilter }, ctx) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "i");
    } catch {
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    }

    const files = walkFiles(ctx.workingDir, ctx.workingDir);
    const hits: string[] = [];
    for (const rel of files) {
      if (fileFilter && !rel.includes(fileFilter)) continue;
      const content = fs.readFileSync(path.join(ctx.workingDir, rel), "utf-8");
      const lines = content.split("\n");
      lines.forEach((line, idx) => {
        if (regex.test(line)) {
          hits.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    return hits.length ? hits.join("\n") : `未找到匹配 "${pattern}" 的代码行。`;
  },
};

export const readFileTool: AgentTool<{ path: string; startLine?: number; endLine?: number }> = {
  name: "read_file",
  description: "按行号范围读取文件内容（自带行号前缀）。支持分段读取超大文件或 .agent_offload 存根文件。",
  schema: z.object({
    path: z.string().min(1).describe("文件相对路径，例如 'playground/cart.ts'"),
    startLine: z.number().int().min(1).optional().describe("起始行号（从 1 开始，默认 1）"),
    endLine: z.number().int().min(1).optional().describe("结束行号（默认读到文件末尾，建议单次不超过 200 行）"),
  }),
  readOnly: true,
  async run({ path: relPath, startLine, endLine }, ctx) {
    const full = resolveSafePath(ctx.workingDir, relPath);
    if (!fs.existsSync(full)) {
      return `ERROR: 文件 "${relPath}" 不存在。可先调用 list_files 查看正确路径。`;
    }
    const raw = fs.readFileSync(full, "utf-8").replace(/\r\n/g, "\n");
    const lines = raw.split("\n");
    const s = Math.max(1, startLine ?? 1);
    const e = Math.min(lines.length, endLine ?? lines.length);
    const slice = lines.slice(s - 1, e).map((line, i) => `${String(s + i).padStart(4)}| ${line}`);
    return `File: ${relPath} (lines ${s}-${e} of ${lines.length})\n` + slice.join("\n");
  },
};

export const editFileTool: AgentTool<{ path: string; oldText: string; newText: string }> = {
  name: "edit_file",
  description:
    "使用原代码上下文唯一匹配来修改文件（无需数行号）。要求 oldText 在目标文件中必须唯一出现 1 次；修改前请先 read_file 确认原文。",
  schema: z.object({
    path: z.string().min(1).describe("要修改的文件相对路径"),
    oldText: z.string().min(1).describe("原文件中一字不差的待替换代码片段（多带 2 行上下文确保唯一匹配）"),
    newText: z.string().describe("替换后的新代码片段"),
  }),
  readOnly: false,
  async run({ path: relPath, oldText, newText }, ctx) {
    const full = resolveSafePath(ctx.workingDir, relPath);
    if (!fs.existsSync(full)) {
      return `ERROR: 文件 "${relPath}" 不存在，无法修改。`;
    }

    const cheatMsg = detectTestWeakening(relPath, oldText, newText);
    if (cheatMsg) return cheatMsg;

    const original = fs.readFileSync(full, "utf-8");
    const normalizedFile = original.replace(/\r\n/g, "\n");
    const normalizedOld = oldText.replace(/\r\n/g, "\n");
    const normalizedNew = newText.replace(/\r\n/g, "\n");

    const parts = normalizedFile.split(normalizedOld);
    const hits = parts.length - 1;

    if (hits === 0) {
      return `ERROR: 在 "${relPath}" 中未找到一字不差的 oldText。请先调用 read_file 查看最新内容后再重试（未修改磁盘文件）。`;
    }
    if (hits > 1) {
      return `ERROR: oldText 在 "${relPath}" 中匹配到了 ${hits} 处（存在歧义 ambiguous）。请在 oldText 中多包含前后 2~3 行上下文使其唯一。`;
    }

    const updated = parts[0] + normalizedNew + parts[1];
    fs.writeFileSync(full, updated, "utf-8");
    return `SUCCESS: 已成功更新 "${relPath}"。请记得运行测试验证修改结果！`;
  },
};

export const runCommandTool: AgentTool<{ command: string }> = {
  name: "run_command",
  description: "在工作区目录下执行终端命令（如运行单测 'node --test playground/cart.test.ts' 或 'npm run check'）。",
  schema: z.object({
    command: z.string().min(1).describe("要执行的 shell 命令"),
  }),
  readOnly: false,
  requiresApproval: true,
  timeoutMs: 25_000,
  async run({ command }, ctx) {
    return new Promise<string>((resolve) => {
      exec(
        command,
        {
          cwd: ctx.workingDir,
          timeout: 25_000,
          signal: ctx.signal,
          maxBuffer: 2 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const out = [stdout?.trim(), stderr?.trim()].filter(Boolean).join("\n");
          if (error) {
            const code = (error as any).code ?? 1;
            resolve(`Command exited with code ${code}:\n${out || error.message}`);
            return;
          }
          resolve(`Command exited with code 0:\n${out || "(no output)"}`);
        },
      );
    });
  },
};

export const ALL_TOOLS: AgentTool[] = [
  listFilesTool,
  grepTool,
  readFileTool,
  editFileTool,
  runCommandTool,
];

/* ==================================================================
 * c19 审批门禁 + c03 永不崩溃执行器（只读并发 + 写串行）
 * ================================================================== */

const DANGEROUS_CMD_REGEX = /\b(rm\s+-rf|del\s+\/[fsq]|format\s+|shutdown|reboot|git\s+push\s+--force)\b/i;

/** 作用域免审账本（对应 c19 GrantStore：支持用户在会话中授权某类安全工具免重复弹窗） */
// 用来记录当前 Session 允许使用哪些工具。
// 没有针对操作,文件路径的授权
export class SessionGrantStore {
  private allowedTools = new Set<string>();
  grantForSession(toolName: string): void {
    this.allowedTools.add(toolName);
  }
  has(toolName: string): boolean {
    return this.allowedTools.has(toolName);// 不是递归,是set的查询方法
  }
}

export function checkApprovalPolicy(
  tool: AgentTool,
  call: ToolCall,
  sandbox: SandboxMode,
  grants: SessionGrantStore,
): ApprovalDecision {
  // 1. 沙箱物理边界优先于审批：只读模式下一切非只读工具直接 refuse，不弹窗让用户背锅
  if (sandbox === "read-only" && !tool.readOnly) {
    return { kind: "refuse", reason: `当前处于 read-only 只读沙箱模式，禁止调用写入/执行工具 "${tool.name}"` };
  }
  // 2. 高危破坏性命令硬拦截（不可逆红线）
  if (tool.name === "run_command") {
    const cmd = String((call.args as any)?.command ?? "");
    if (DANGEROUS_CMD_REGEX.test(cmd)) {
      return { kind: "refuse", reason: `安全红线拦截：检测到高危破坏性命令 "${cmd}"` };
    }
  }
  // 3. 只读工具或已获本会话免审授权的工具直接放行
  if (tool.readOnly || !tool.requiresApproval || grants.has(tool.name)) {
    return { kind: "allow" };
  }
  // 4. 其余高危外部动作挂起请求人类审批
  const detail = tool.name === "run_command" ? `命令: ${(call.args as any)?.command}` : JSON.stringify(call.args);
  return { kind: "ask", reason: `工具 ${tool.name} 请求执行 (${detail})` };
}

export type ApprovalHandler = (
  toolName: string,
  reason: string,
  grants: SessionGrantStore,
) => Promise<boolean>;

/** 执行单个工具（c03 四道保险：查名字 -> Zod 验参 -> 沙箱与人工审批 -> 限时执行与结果卸载） */
export async function executeSingleTool(
  registry: Record<string, AgentTool>,
  call: ToolCall,
  baseCtx: { workingDir: string; sandbox: SandboxMode; outerSignal: AbortSignal },
  grants: SessionGrantStore,
  onAskApproval?: ApprovalHandler,
): Promise<ToolResult> {
  const t0 = Date.now();
  const makeErr = (msg: string): ToolResult => ({
    id: call.id,
    name: call.name,
    content: msg,
    isError: true,
    ms: Date.now() - t0,
  });

  // 关卡 1：工具名不存在 -> 返回可用工具清单供大模型自愈
  const tool = registry[call.name];
  if (!tool) {
    return makeErr(`ERROR: 不存在名为 "${call.name}" 的工具。可用工具: ${Object.keys(registry).join(", ")}`);
  }

  // 关卡 2：用 Zod 校验参数（对应 c02 validate）
  const parsed = tool.schema.safeParse(call.args);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  .${i.path.join(".")}: ${i.message}`).join("\n");
    return makeErr(`ERROR: 工具 ${call.name} 参数校验未通过:\n${issues}`);
  }

  // 关卡 3：沙箱边界与 HITL 人工审批（对应 c19 decide）
  const decision = checkApprovalPolicy(tool, call, baseCtx.sandbox, grants);
  if (decision.kind === "refuse") {
    return makeErr(`REFUSED: ${decision.reason}`);
  }
  if (decision.kind === "ask" && onAskApproval) {
    const approved = await onAskApproval(tool.name, decision.reason, grants);
    if (!approved) {
      return makeErr(`REJECTED BY USER: 用户拒绝了本次 ${tool.name} 调用，请调整方案或向用户询问。`);
    }
  }

  // 关卡 4：双路超时信号并联 + 执行 + 超长输出存根卸载
  const ctrl = new AbortController();
  const timeoutMs = tool.timeoutMs ?? 20_000;
  // 这行代码执行时，调用setTimeout()计时器立即开始倒计时。
  // 一旦超时自动ctrl.abort() 抛异常进入catch,检查是不是因为超时才抛异常的
  const timer = setTimeout(() => ctrl.abort(new Error(`Tool timeout after ${timeoutMs}ms`)), timeoutMs);
  const signal = AbortSignal.any([baseCtx.outerSignal, ctrl.signal]);

  try {
    const rawOut = await tool.run(parsed.data, {
      workingDir: baseCtx.workingDir,
      sandbox: baseCtx.sandbox,
      signal,
      callId: call.id,
    });
    const finalOut = offloadLargeResult(rawOut, tool.name, call.id, baseCtx.workingDir);
    return {
      id: call.id,
      name: call.name,
      content: finalOut,
      isError: rawOut.startsWith("ERROR:") || rawOut.startsWith("REFUSED"),
      ms: Date.now() - t0,
    };
  } catch (err) {
    if (ctrl.signal.aborted) {
      const hint = tool.readOnly ? "该工具为只读操作，可安全重试。" : "该操作非幂等，重试前请先检查状态！";
      return makeErr(`ERROR: ${call.name} 执行超时 (>${timeoutMs}ms)。${hint}`);
    }
    if (baseCtx.outerSignal.aborted) throw baseCtx.outerSignal.reason;
    return makeErr(`ERROR: ${call.name} 执行异常: ${(err as Error).message}`);
  } finally {
    // 这里是为了防止工具成功调用,但是计时器还在跑,触发abort()
    clearTimeout(timer);
  }
}

/** 批量调度工具：只读工具 Promise.allSettled 并发齐发，写/命令工具严格按序串行，最后按原顺序对齐返回 */
export async function runAllTools(
  calls: ToolCall[],
  registry: Record<string, AgentTool>,
  baseCtx: { workingDir: string; sandbox: SandboxMode; outerSignal: AbortSignal },
  grants: SessionGrantStore,
  onAskApproval?: ApprovalHandler,
): Promise<ToolResult[]> {
  const resultById = new Map<string, ToolResult>();
  const isReadOnly = (c: ToolCall) => registry[c.name]?.readOnly === true;

  // 1. 只读工具并发跑
  const reads = calls.filter(isReadOnly);
  const settled = await Promise.allSettled(
    reads.map((c) => executeSingleTool(registry, c, baseCtx, grants, onAskApproval)),
  );
  settled.forEach((s, idx) => {
    const call = reads[idx];
    resultById.set(
      call.id,
      s.status === "fulfilled"
        ? s.value
        : { id: call.id, name: call.name, content: `ERROR: ${String(s.reason)}`, isError: true, ms: 0 },
    );
  });

  // 2. 写文件 / 跑命令工具排队串行跑（保证审批弹窗不重叠、修改顺序不乱）
  const writes = calls.filter((c) => !isReadOnly(c));
  for (const call of writes) {
    const res = await executeSingleTool(registry, call, baseCtx, grants, onAskApproval);
    resultById.set(call.id, res);
  }

  // 3. 严格按原始 tool_calls 顺序排好队返回（防 API 400 错误）
  return calls.map((c) => resultById.get(c.id)!);
}
