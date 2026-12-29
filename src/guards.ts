/**
 * 3. guards.ts —— 护栏与上下文工程层
 *    包含：Budget（c04 预算器）、RepeatDetector（c04 防死循环）、
 *    buildContextMessages / offloadLargeResult / compactHistory（c05 上下文工程）、
 *    MessageQueue（c25 非阻塞插话队列）
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ChatMessage, Limits, ToolCall, Usage } from "./types.ts";

export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);

export const estimateMessagesTokens = (messages: ChatMessage[]): number =>
  messages.reduce((sum, m) => {
    const body = typeof m.content === "string" ? m.content : "";
    const calls = "tool_calls" in m && m.tool_calls ? JSON.stringify(m.tool_calls) : "";
    return sum + estimateTokens(body + calls);
  }, 0);

/* ==================================================================
 * 1. Budget 预算与总超时控制器（对应 c04 Budget）
 * ================================================================== */
export type StopCause = "steps" | "tokens" | "time" | "cancelled";
// 这个 Budget 不只是统计 Agent 消耗了多少 Token、执行了多少步，它还负责控制整个任务的执行预算和生命周期。
export class Budget {
  readonly usage: Usage = { input: 0, output: 0 };
  steps = 0;
  private readonly ctrl = new AbortController();
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;
  private limits: Limits;
  private cancelled = false;

  constructor(limits: Limits) {
    this.limits = { ...limits };
    // wallClockMs:任务允许占用的最大实际时间
    this.deadline = Date.now() + limits.wallClockMs;
    this.timer = setTimeout(() => this.ctrl.abort(new Error("Task wall-clock deadline exceeded")), limits.wallClockMs);
  }

  get signal(): AbortSignal {
    return this.ctrl.signal;
  }

  record(u: Usage): void {
    this.steps++;
    this.usage.input += u.input;
    this.usage.output += u.output;
  }

  /** 在每次调大模型【之前】检查预算，超限绝不多花一分钱 */
  exceeded(): StopCause | null {
    if (this.cancelled) return "cancelled";
    if (this.steps >= this.limits.maxSteps) return "steps";
    if (this.usage.input + this.usage.output >= this.limits.maxTokens) return "tokens";
    if (Date.now() >= this.deadline) return "time";
    return null;
  }

  fractionUsed(): number {
    const elapsed = Date.now() - (this.deadline - this.limits.wallClockMs);
    return Math.max(
      this.steps / this.limits.maxSteps,
      (this.usage.input + this.usage.output) / this.limits.maxTokens,
      elapsed / this.limits.wallClockMs,
    );
  }

  /** 触发 degrade 优雅降级时，特批最后 1 步用于生成交接总结报告 */
  releaseForFinalReport(): void {
    this.limits = {
      ...this.limits,
      maxSteps: this.limits.maxSteps + 1,
      maxTokens: this.limits.maxTokens + 4000,
    };
  }

  cancel(): void {
    this.cancelled = true;
    this.ctrl.abort(new Error("Cancelled by user"));
  }

  stop(): void {
    clearTimeout(this.timer);
  }
}

/* ==================================================================
 * 2. RepeatDetector 死循环与左右横跳检测器（对应 c04 RepeatDetector）
 * ================================================================== */
export const stableStringify = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
    .join(",")}}`;
};

export class RepeatDetector {
  private counts = new Map<string, number>();
  private recent: string[] = [];

  check(calls: ToolCall[]): { name: string; kind: "repeat" | "cycle"; count: number } | null {
    for (const c of calls) {
      const key = `${c.name}:${stableStringify(c.args)}`;
      const n = (this.counts.get(key) ?? 0) + 1;
      this.counts.set(key, n);
      this.recent.push(key);
      if (this.recent.length > 8) this.recent.shift();

      if (n >= 3) return { name: c.name, kind: "repeat", count: n };
      if (this.hasCycle(2) || this.hasCycle(3)) return { name: c.name, kind: "cycle", count: n };
    }
    return null;
  }

  private hasCycle(period: number): boolean {
    const r = this.recent;
    if (r.length < period * 2) return false;
    for (let i = 0; i < period; i++) {
      if (r[r.length - 1 - i] !== r[r.length - 1 - i - period]) return false;
    }
    return true;
  }

  reset(): void {
    this.counts.clear();
    this.recent = [];
  }
}

/* ==================================================================
 * 3. 上下文工程：五区装配 + 大结果存根卸载 + 历史压缩（对应 c05）
 * ================================================================== */

/**
 * 五区思路装配：
 * 1. FIXED system 永远固定在最开头（保住 90% 折扣的前缀 KV Cache）
 * 2. ROLLING 对话与工具交互历史放中间
 * 3. RESTATED GOAL 临时挂在最后一条（抢最高近因注意力防跑偏，且不写入 rolling 数组）
 */
export function buildContextMessages(
  systemPrompt: string,
  rolling: ChatMessage[],
  goal: string,
  currentStep: number,
  maxSteps: number,
): ChatMessage[] {
  return [
    { role: "system", content: systemPrompt },
    ...rolling,
    {
      role: "user",
      content: `[Context Reminder] Current goal: ${goal}\nProgress: step ${currentStep} of at most ${maxSteps}.`,
    },
  ];
}

/** 超长工具返回自动落盘为临时文件，上下文里只留 5 行可操作存根（对应 c05 offload） */
export function offloadLargeResult(
  result: string,
  toolName: string,
  callId: string,
  workingDir: string,
  thresholdTokens = 1500,
): string {
  const est = estimateTokens(result);
  if (est <= thresholdTokens) return result;

  const offloadDir = path.join(workingDir, ".agent_offload");
  fs.mkdirSync(offloadDir, { recursive: true });
  const safeId = callId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const relPath = `.agent_offload/${toolName}-${safeId}.txt`;
  const fullPath = path.join(workingDir, relPath);
  fs.writeFileSync(fullPath, result, "utf-8");

  const lines = result.split("\n");
  return [
    `[Result too large for context — offloaded to ${relPath}]`,
    `Size: ${result.length} chars, ~${est} tokens, ${lines.length} lines.`,
    `First line: ${(lines[0] ?? "").slice(0, 90)}`,
    `Last line:  ${(lines.at(-1) ?? "").slice(0, 90)}`,
    `To inspect specific lines, call: read_file({ path: "${relPath}", startLine: 1, endLine: 60 })`,
  ].join("\n");
}

/**
 * 零成本安全上下文压缩（对应 c05 EVICTION_ORDER + COMPACT）：
 * 保留第 0 条原始用户提问 + 最近 6 条完整消息（严防切断 assistant tool_calls 与紧跟的 tool 消息配对！），
 * 将中间老旧轮次折叠成「已执行工具轨迹 + 已踩死胡同」摘要。
 */
export function compactHistory(
  rolling: ChatMessage[],
  actionLog: string[],
  deadEnds: string[],
): ChatMessage[] {
  if (rolling.length <= 8) return rolling;

  const firstUserMsg = rolling[0];
  // 找到安全的切割点：切入点必须是 assistant 或 user 消息开头，不能把孤立的 role:"tool" 留在最前面（否则 API 报 400）
  let cutIndex = Math.max(1, rolling.length - 6);
  while (cutIndex < rolling.length && rolling[cutIndex].role === "tool") {
    cutIndex--;
  }
  if (cutIndex <= 1) return rolling;

  const summaryLines = [
    "[Compacted Earlier Work Log]",
    `1. ACTIONS & FACTS: ${actionLog.slice(-10).join(" | ") || "none"}`,
    `2. DEAD ENDS (do not repeat): ${deadEnds.slice(-5).join(" | ") || "none"}`,
  ];

  return [
    firstUserMsg,
    { role: "user", content: summaryLines.join("\n") },
    ...rolling.slice(cutIndex),
  ];
}

/* ==================================================================
 * 4. MessageQueue 实时插话队列（对应 c25 MessageQueue）
 * ================================================================== */
export class MessageQueue<T> {
  private buffer: T[] = [];
  private listeners = new Set<(item: T) => void>();

  /** 订阅入队事件（用于在收到 cancel 时毫秒级直通触发 budget.cancel()，返回取消订阅函数） */
  // 取消流程:
  // Agent 正卡在 await callLLM(...) 或 await run_command("跑20秒命令") 里
  //    │
  //    ▼ 你此刻按 Ctrl+C（或敲 /cancel 回车）
  // 1. onSigInt / onMidRunLine 立刻调用 inbox.enqueue({ kind: "cancel" })
  //    │
  //    ▼ enqueue() 肚子里的第 239 行【不等任何人来 drain】，当场同步执行所有监听器：
  // 2. 立刻触发 index.ts 第 118 行注册的 onEnqueue 回调：if (msg.kind === "cancel") budget.cancel()
  //    │
  //    ▼ budget.cancel() 当场按下 this.ctrl.abort()
  // 3. budget.signal 同一毫秒拉响警报！
  //    ├── 如果正卡在 callLLM 的 fetch -> 当场断网抛 AbortError！
  //    └── 如果正卡在 run_command 的 exec -> Node 当场强杀子进程，tools.ts 第 298 行直接 throw！
  //    │
  //    ▼ 异常直接把当前这一轮炸穿，根本不会跑到下一轮 drain()！
  // 4. 瞬间跳进 index.ts 第 287 行 catch (err) -> 调 degradeGracefully() 和 finish()取消订阅,删除计时器以及输出交接报告结束！
  // steer流程:
  // Agent 正卡在 await callLLM(...) 或 await run_command("跑20秒命令") 里
  //    │
  //    ▼ 你此刻输入消息按下回车
  // 1. onSigInt / onMidRunLine 立刻调用 inbox.enqueue({ kind: "steer" })
  //    │
  //    ▼ 当场同步执行所有监听器,但是监听器里没有steer分支,也就是说只是往队列里塞了{ kind: "steer" }消息而已
  // 2. 下一轮agentloop里,往rolling塞入{ role: "user", content: `[用户中途补充指令]: ${msg.text}` }
  // 大模型继续执行,直到没有工具调用循环结束
  onEnqueue(listener: (item: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  enqueue(item: T): void {
    // 它只是往数组里添加元素，不需要等待消费者；同时立即通知实时监听器（如即时取消通道）。
    this.buffer.push(item);
    for (const listener of this.listeners) {
      listener(item);
    }
  }

  /** 非阻塞：一把掏出当前排队的所有中途插话或取消信号 */
  drain(): T[] {
    const items = this.buffer;
    this.buffer = [];
    return items;
  }

  get pending(): number {
    return this.buffer.length;
  }
}
