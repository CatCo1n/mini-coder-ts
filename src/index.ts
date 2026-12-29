/**
 * 5. index.ts —— 原生 Agent 主循环（for(;;) 6 步闭环 + degrade 优雅降级 + 交互式终端 CLI）
 *    运行方式：
 *      1) 一键观看自动定位并修复 playground 真实 Bug： npm run demo
 *      2) 进入交互式终端 Coding Agent 对话模式：       npm start
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  Budget,
  buildContextMessages,
  compactHistory,
  estimateMessagesTokens,
  MessageQueue,
  RepeatDetector,
  type StopCause,
} from "./guards.ts";
import { callLLM } from "./llm.ts";
import { ALL_TOOLS, runAllTools, SessionGrantStore, type ApprovalHandler } from "./tools.ts";
import type { AgentEvent, AgentTool, ChatMessage, InboundMessage, Limits, SandboxMode, Usage } from "./types.ts";

const SYSTEM_PROMPT = `You are Mini-Coder, a disciplined autonomous TypeScript Coding Agent.
Follow this workflow strictly:
1. ORIENT FIRST: Use grep or list_files to locate relevant files before reading; read test files (*.test.ts) to understand expected behavior.
2. BASELINE: Run the test suite with run_command before or right after editing to verify ground truth.
3. SURGICAL EDIT: Use edit_file with 2-3 surrounding context lines so oldText matches uniquely. NEVER weaken or delete assertions in test files.
4. VERIFY: After every edit_file, you MUST run the test suite via run_command and confirm exit code 0 before giving your final answer.
Reply concisely in Chinese when reporting the final conclusion.`;

const DEFAULT_LIMITS: Limits = {
  maxSteps: 14,
  maxTokens: 160_000,
  wallClockMs: 180_000,
  compactAboveTokens: 12_000,
};

export interface RunAgentOptions {
  goal: string;
  workingDir: string;
  sandbox?: SandboxMode;
  limits?: Partial<Limits>;
  tools?: AgentTool[];
  history?: ChatMessage[];
  inbox?: MessageQueue<InboundMessage>;
  grants?: SessionGrantStore;
  onAskApproval?: ApprovalHandler;
  onEvent?: (ev: AgentEvent) => void;
}

export interface RunAgentResult {
  ok: boolean;
  partial: boolean;
  answer: string;
  steps: number;
  toolCalls: number;
  usage: Usage;
  history: ChatMessage[];
}

/** 预算耗尽或用户中途取消时的优雅降级总结（c04 degrade：没收 tools，特批最后 1 步写三段式交接单） */
async function degradeGracefully(
  cause: StopCause,
  systemPrompt: string,
  rolling: ChatMessage[],
  budget: Budget,
  emit?: (ev: AgentEvent) => void,
): Promise<string> {
  budget.releaseForFinalReport();
  const reasonMap: Record<StopCause, string> = {
    steps: "步数预算耗尽",
    tokens: "Token 预算耗尽",
    time: "总耗时超限",
    cancelled: "用户主动取消",
  };
  try {
    const res = await callLLM(
      [
        { role: "system", content: systemPrompt },
        ...rolling,
        {
          role: "user",
          content:
            `任务因【${reasonMap[cause]}】必须立即停止。请勿再调用任何工具，直接用中文输出简明交接报告：\n` +
            `1. 【已查明与已完成】：目前确认了哪些事实或完成了哪些修改；\n` +
            `2. 【未完成与下一步建议】：还剩哪一步没做完、接着跑应该执行什么。`,
        },
      ],
      { temperature: 0 }, // 故意不传 tools，物理断绝继续调工具的可能
    );
    // 和发 sse_event(...) 帧一样
    emit?.({ type: "answer", text: res.text, partial: true });
    return res.text;
  } catch {
    const fallback = `任务已停止（原因：${reasonMap[cause]}）。`;
    emit?.({ type: "answer", text: fallback, partial: true });
    return fallback;
  }
}

/**
 * 核心原生 Agent 主循环（for(;;) 6 步架构）
 */
export async function runAgentLoop(opts: RunAgentOptions): Promise<RunAgentResult> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...opts.limits };// 后面的对象属性会覆盖前面的同名属性。
  const tools = opts.tools ?? ALL_TOOLS;
  const registry = Object.fromEntries(tools.map((t) => [t.name, t]));
  const sandbox: SandboxMode = opts.sandbox ?? "workspace-write";
  const grants = opts.grants ?? new SessionGrantStore();
  // 这个队列中的消息只允许有两种结构：steer 和 cancel
  const inbox = opts.inbox ?? new MessageQueue<InboundMessage>();
  const budget = new Budget(limits);
  const repeatDetector = new RepeatDetector();

  // 即时取消直通通道（解决 TODO 2）：只要外部往 inbox 塞入 cancel，同一毫秒立刻拉响 budget.cancel()，
  // 直接掐断正在半空中等待的 fetch 网络请求或子进程，不必傻等下一轮循环开头的 drain()！
  // onEnqueue里面的lambda就是监听器本身,返回取消订阅函数unsubscribeInbox
  const unsubscribeInbox = inbox.onEnqueue((msg) => {
    if (msg.kind === "cancel") {
      budget.cancel();
    }
  });

  let rolling: ChatMessage[] = opts.history ? [...opts.history] : [];
  rolling.push({ role: "user", content: opts.goal });

  const actionLog: string[] = [];
  const deadEnds: string[] = [];// 记录 Agent 尝试过但失败、无法继续推进的方案。
  let totalToolCalls = 0;
  let warned70Percent = false;
  // c28 完工验绿门禁状态：记录最后一次改文件后是否跑过命令核验
  let dirtySinceLastCommand = false;

  const finish = (ok: boolean, partial: boolean, answer: string): RunAgentResult => {
    unsubscribeInbox(); // 解除订阅防内存泄漏
    budget.stop(); // 删计时器
    return {
      ok,
      partial,
      answer,
      steps: budget.steps,
      toolCalls: totalToolCalls,
      usage: budget.usage,
      history: rolling,
    };
  };

  try {
    for (;;) {
      // ============ 第 0 步（c25）：调大模型前先非阻塞掏空收件箱里的用户插话 / 取消信号 ============
      // - for...of：遍历值（Value）。
      // - for...in：遍历键（Key）。
      for (const msg of inbox.drain()) {
        if (msg.kind === "cancel") {
          budget.cancel();
        } else {
          // TODO 1：Agent 执行 LLM 请求或工具调用期间，
          // 当前主循环不会主动消费 inbox，需要设计中途消息处理机制。

          // TODO 2：当前用户取消操作只是向 inbox 发送 cancel 消息，
          // Agent 必须等到下一个 drain 检查点才能调用 budget.cancel()。
          // 应增加直接触发 AbortController 的取消通道，
          // 以便及时中断支持 AbortSignal 的异步操作。
          rolling.push({ role: "user", content: `[用户中途补充指令]: ${msg.text}` });
          // onEvent是个函数对象,调用runAgentLoop时由外部传入回调函数,我们这里只给他参数
          // ?. 叫 可选链（Optional Chaining），而 ?.() 是它用于函数调用的形式，也叫可选调用。
          // 回调函数是个printEvent打印
          opts.onEvent?.({ type: "steered", text: msg.text });
        }
      }

      // ============ 第 1 步（GUARD 1）：前置预算检查 + 70% 临期提醒 + 上下文自动压缩 ============
      // 检查的是截至当前这一刻，Agent 已经累计消耗的 input 和 output Token
      // 因为所谓的max_token是人为定的,不是实际容量,我想加多少加多少
      const stopCause = budget.exceeded();
      if (stopCause) {
        const report = await degradeGracefully(stopCause, SYSTEM_PROMPT, rolling, budget, opts.onEvent);
        return finish(false, true, report);
      }

      if (!warned70Percent && budget.fractionUsed() >= 0.7) {
        warned70Percent = true;
        const msg = "⚠️ 你已消耗超过 70% 的步数/时间预算，请停止发散探索，优先完成验证并收敛汇报。";
        rolling.push({ role: "user", content: msg });
        opts.onEvent?.({ type: "guard", kind: "low_budget", message: msg });
      }

      const beforeTokens = estimateMessagesTokens(rolling);
      if (beforeTokens > limits.compactAboveTokens) {
        rolling = compactHistory(rolling, actionLog, deadEnds);
        const afterTokens = estimateMessagesTokens(rolling);
        opts.onEvent?.({ type: "compacted", beforeTokens, afterTokens });
      }

      // ============ 第 2 步（REASON）：五区装配上下文（前固缓存、尾钉目标）并调用大模型 ============
      const nextStepNum = budget.steps + 1;
      opts.onEvent?.({ type: "step_start", step: nextStepNum, maxSteps: limits.maxSteps });

      const wireMessages = buildContextMessages(SYSTEM_PROMPT, rolling, opts.goal, nextStepNum, limits.maxSteps);
      const reply = await callLLM(wireMessages, {
        tools,
        temperature: 0,
        signal: budget.signal,
      });
      budget.record(reply.usage);

      if (reply.text) {
        opts.onEvent?.({ type: "thinking", text: reply.text });
      }

      rolling.push({
        role: "assistant",
        content: reply.text || null,
        ...(reply.toolCalls.length > 0 ? { tool_calls: reply.toolCalls.map((c) => c.raw) } : {}),
      });

      // ============ 第 3 步（GUARD 2）：防 max_tokens 超长半截话 ============
      // 这个是官方自己判断给我们finish_reason的
      if (reply.stopReason === "max_tokens" && reply.toolCalls.length === 0) {
        rolling.push({ role: "user", content: "你刚才的回复因长度上限被截断了，请紧接着断开处继续输出。" });
        continue;
      }

      // ============ 第 4 步（STOP + c28 完工验绿硬门禁）：没有调工具时准备交卷 ============
      if (reply.toolCalls.length === 0) {
        if (dirtySinceLastCommand) {
          const gateMsg =
            "Completion Gate Blocked: 你刚刚通过 edit_file 修改了代码，但尚未调用 run_command 重新运行测试验证！请先跑通测试再交卷。";
          opts.onEvent?.({ type: "guard", kind: "completion_gate", message: gateMsg });
          rolling.push({ role: "user", content: gateMsg });
          continue;
        }
        opts.onEvent?.({ type: "answer", text: reply.text, partial: false });
        return finish(true, false, reply.text);
      }

      // ============ 第 5 步（GUARD 3）：RepeatDetector 防复读机与 ABAB 左右横跳 ============
      const repeat = repeatDetector.check(reply.toolCalls);
      if (repeat) {
        const warn =
          repeat.kind === "repeat"
            ? `Guard Alert: 你已经连续 ${repeat.count} 次用完全相同的参数调用 ${repeat.name}。该方法行不通，请换参数、换工具或直接向用户说明卡点！`
            : `Guard Alert: 检测到你在相同工具之间来回循环横跳但无实质进展，请停下来总结当前已知事实！`;
        deadEnds.push(`${repeat.name} repeated (${repeat.kind})`);
        opts.onEvent?.({ type: "guard", kind: repeat.kind, message: warn });
        // 为每个未执行的 tool_call 补齐错误回执（保证 OpenAI/Gemini tool_call_id 严格配对不报 400）
        for (const c of reply.toolCalls) {
          rolling.push({ role: "tool", tool_call_id: c.id, name: c.name, content: warn });
        }
        repeatDetector.reset();
        continue;
      }

      // ============ 第 6 步（ACT + OBSERVE）：读并发 / 写串行执行工具，回填观察结果 ============
      for (const c of reply.toolCalls) {
        const summary = JSON.stringify(c.args).slice(0, 90);
        opts.onEvent?.({ type: "tool_start", name: c.name, argsSummary: summary });
      }

      const results = await runAllTools(
        reply.toolCalls,
        registry,
        { workingDir: opts.workingDir, sandbox, outerSignal: budget.signal },
        grants,
        opts.onAskApproval,
      );
      totalToolCalls += results.length;

      for (const r of results) {
        const firstLine = r.content.split("\n")[0]?.slice(0, 90) ?? "";
        opts.onEvent?.({ type: "tool_end", name: r.name, ms: r.ms, ok: !r.isError, preview: firstLine });

        if (r.name === "edit_file" && !r.isError) dirtySinceLastCommand = true;
        if (r.name === "run_command" && !r.isError) dirtySinceLastCommand = false;

        if (r.isError) deadEnds.push(`${r.name} failed: ${firstLine}`);
        else actionLog.push(`${r.name} ok (${firstLine})`);

        rolling.push({
          role: "tool",
          tool_call_id: r.id,
          name: r.name,
          content: r.content,
        });
      }
    }
  } catch (err) {
    unsubscribeInbox();
    budget.stop();
    if (budget.signal.aborted) {
      const report = await degradeGracefully("cancelled", SYSTEM_PROMPT, rolling, budget, opts.onEvent);
      return finish(false, true, report);
    }
    throw err;
  }
}

/* ==================================================================
 * 终端可视化事件打印器 + Demo 靶场重置 + CLI 交互入口
 * ================================================================== */

function printEvent(ev: AgentEvent): void {
  switch (ev.type) {
    case "step_start":
      console.log(`\n┌── [Step ${ev.step}/${ev.maxSteps}] 调大模型思考...`);
      break;
    case "thinking":
      console.log(`│ 💭 ${ev.text.replace(/\n/g, "\n│    ")}`);
      break;
    case "tool_start":
      console.log(`│ 🔧 调用工具 ${ev.name}(${ev.argsSummary})`);
      break;
    case "tool_end":
      console.log(`│ ${ev.ok ? "✅" : "❌"} ${ev.name} (${ev.ms}ms) -> ${ev.preview}`);
      break;
    case "guard":
      console.log(`│ 🛡️ [护栏触发:${ev.kind}] ${ev.message}`);
      break;
    case "compacted":
      console.log(`│ 🗜️ [上下文自动压缩] ${ev.beforeTokens} -> ${ev.afterTokens} tokens`);
      break;
    case "steered":
      console.log(`│ ◀️ [接纳用户中途插话] "${ev.text}"`);
      break;
    case "answer":
      console.log(`\n└── 🎯 ${ev.partial ? "[降级半成品报告]" : "[最终回答]"}:\n${ev.text}\n`);
      break;
  }
}

const BUGGY_CART_TS = `export interface CartItem {
  name: string;
  price: number;
  qty: number;
}

/**
 * 计算购物车应付总额：
 * 1. 先汇总所有商品的 price * qty 小计；
 * 2. 若传入折扣码 VIP20，打 8 折（即乘以 0.8，减免 20%）；
 * 3. 折后金额满 100 元免运费，否则加收 15 元运费；
 * 4. 空购物车（没有任何商品）应付总额固定为 0 元（不收运费），结果保留两位小数。
 */
export function calcCheckoutTotal(items: CartItem[], coupon?: string): number {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.qty;
  }

  if (coupon === "VIP20") {
    subtotal = subtotal * 0.2;
  }

  const shipping = subtotal >= 100 ? 0 : 15;
  return Number((subtotal + shipping).toFixed(2));
}
`;

async function runDemo(workingDir: string): Promise<void> {
  // 每次运行 demo 先把靶场文件重置为含 Bug 状态，方便反复多次观看完整自愈闭环
  fs.writeFileSync(path.join(workingDir, "playground", "cart.ts"), BUGGY_CART_TS, "utf-8");

  console.log("==================================================================");
  console.log("🚀 Mini-Coder-TS 自动化修 Bug 演示模式 (--demo)");
  console.log("   靶场文件: playground/cart.ts & playground/cart.test.ts");
  console.log("==================================================================");

  const res = await runAgentLoop({
    goal: "playground 目录下有一个购物车结算模块和它的单元测试，目前测试挂了。请先查看测试和源码找出所有 Bug，修改源码并运行 node --test playground/cart.test.ts 验证直到全部通过（不要修改测试文件）。",
    workingDir,
    onEvent: printEvent,
    onAskApproval: async (_tool, reason) => {
      console.log(`│ 🔐 [HITL 审批门禁 Demo 自动批准] ${reason}`);
      return true;
    },
  });

  console.log(
    `📊 运行统计: ok=${res.ok} | 步数=${res.steps} | 工具调用=${res.toolCalls} | ` +
      `Token=(in:${res.usage.input}, out:${res.usage.output})`,
  );
}

async function runInteractiveCLI(workingDir: string): Promise<void> {
  // 创建一个命令行交互接口，让程序能够读取用户在终端输入的内容，并向终端输出提示
  const rl = readline.createInterface({ input, output });
  const grants = new SessionGrantStore();
  let sandbox: SandboxMode = "workspace-write";
  let history: ChatMessage[] = [];

  console.log("==================================================================");
  console.log("🤖 Mini-Coder-TS 交互式原生 Coding Agent");
  console.log(`   工作区: ${workingDir} | 沙箱模式: ${sandbox}`);
  console.log("   快捷命令: /readonly 切只读 | /write 切读写 | /clear 清空会话 | exit 退出");
  console.log("   运行中途: 直接打字回车=插话转向(steer) | 输入 /cancel 或按 Ctrl+C=立即取消并生成交接报告");
  console.log("==================================================================\n");
  // 这个方法执行时机是 runAllTools的executeSingleTool方法
  // 里面checkApprovalPolicy会根据当前沙箱模式构造decision,以及查看本次工具有没有通行证grant,
  // decision里进行初步算法审批构造decision.kind,以及reason,kind为ask的交给askApproval人工审批
  // 用户输入a,就把当前工具放入grantStore里,本次会话一直允许
  let waitingApproval = false;
  const askApproval: ApprovalHandler = async (toolName, reason, grantStore) => {
    waitingApproval = true;
    try {
      // rl.question()：向终端显示提示，并等待用户输入。
      const ans = (await rl.question(`│ 🔐 [HITL 审批] ${reason}\n│    允许执行吗？(y=本次允许 / a=本会话总是允许 / n=拒绝): `))
        .trim()
        .toLowerCase();
      if (ans === "a") {
        grantStore.grantForSession(toolName);
        return true;
      }
      return ans === "y" || ans === "yes";
    } finally {
      waitingApproval = false;
    }
  };

  try {
    for (;;) {
      const line = (await rl.question("You > ")).trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;
      if (line === "/readonly") {
        sandbox = "read-only";
        console.log("🔒 已切换为 read-only 只读沙箱模式（一切改文件与执行命令将被物理拒绝）\n");
        continue;
      }
      if (line === "/write") {
        sandbox = "workspace-write";
        console.log("🔓 已切换为 workspace-write 工作区读写模式\n");
        continue;
      }
      if (line === "/clear") {
        history = [];
        console.log("🧹 已清空上下文历史\n");
        continue;
      }

      // 在 Agent 跑工具/等大模型期间挂上终端监听，随时接住用户的中途插话与即时取消
      const inbox = new MessageQueue<InboundMessage>();
      const onMidRunLine = (raw: string) => {
        if (waitingApproval) return; // 正在等 y/a/n 审批时不抢输入
        const text = raw.trim();
        if (!text) return;
        if (text === "/cancel") {
          console.log("│ 🛑 [收到 /cancel] 立即拉响 AbortSignal 中断当前操作...");
          // 这里调用enqueue就会调用上面定义的监听器函数里面执行budget.cancel(),接着里面拉警报signal,抛异常
          // 被runAgentLoop捕获,catch里面调用finish,里面调用onEnqueue得回调取消订阅函数,删除计时器,准备结束
          inbox.enqueue({ kind: "cancel" });
        } else {
          console.log(`│ 📥 [已入队中途插话] "${text}"（将在当前步骤结束后注入模型）`);
          inbox.enqueue({ kind: "steer", text });
        }
      };
      const onSigInt = () => {
        console.log("\n│ 🛑 [收到 Ctrl+C] 立即拉响 AbortSignal 中断当前操作...");
        inbox.enqueue({ kind: "cancel" });
      };
      // "line" 事件：只要用户在终端敲了一行字并按下回车键，rl 就会自动触发一次 "line" 事件
      rl.on("line", onMidRunLine);
      // SIG（Signal 信号）+ INT（Interrupt 中断），就是你在终端里按下 Ctrl + C 时，操作系统发给程序的标准中断信号。
      rl.on("SIGINT", onSigInt);
      try {
        const res = await runAgentLoop({
          goal: line,
          workingDir,
          sandbox,
          history,
          inbox,
          grants,
          onAskApproval: askApproval,
          onEvent: printEvent,
        });
        history = res.history;
        console.log(`📊 [本轮耗时步数=${res.steps}, 工具=${res.toolCalls}, Token=${res.usage.input + res.usage.output}]\n`);
      } finally {
        rl.off("line", onMidRunLine);
        rl.off("SIGINT", onSigInt);
      }
    }
  } finally {
    rl.close();
  }
}

const workingDir = process.cwd();
if (process.argv.includes("--demo")) {
  runDemo(workingDir).catch((err) => {
    console.error("❌ Demo 运行出错:", err);
    process.exit(1);
  });
} else {
  runInteractiveCLI(workingDir).catch((err) => {
    console.error("❌ CLI 运行出错:", err);
    process.exit(1);
  });
}
