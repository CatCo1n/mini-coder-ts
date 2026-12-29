/**
 * 2. llm.ts —— 原生大模型通信层（融合 c01 指数退避重试 + Gemini 兼容 + 代理直通）
 */
import "dotenv/config";
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { AgentTool, ChatMessage, LLMReply, RawToolCall, StopReason, ToolCall } from "./types.ts";
import {Budget} from "./guards.ts";

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

/** 可被 AbortSignal 中途紧急叫醒的异步睡眠（c01 sleep） */
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("Aborted"));
      },
      { once: true },
    );
  });

/** 带全随机抖动的指数退避（c01 backoff：防止并发重试洪峰） */
const backoffMs = (attempt: number, baseMs = 800, capMs = 25_000): number =>
  Math.round(Math.random() * Math.min(capMs, baseMs * 2 ** (attempt - 1)) + 400);

/** 清理 JSON Schema 顶层冗余元字段，保证 Gemini / OpenAI / DeepSeek 全平台严格兼容 */
function toCleanToolSchema(tool: AgentTool) {
  // 这个就是schema.json
  const raw = zodToJsonSchema(tool.schema, { target: "openApi3" }) as Record<string, unknown>;
  // delete 对象.属性：意思是从对象里把某个键值对彻底删掉
  // zodToJsonSchema(...) 默认生成的对象最顶上会多带一行协议版本号属性 "$schema"：
  // {
  //   "$schema": "http://json-schema.org/draft-07/schema#",
  //   "type": "object",
  //   "properties": {
  //     "path": {
  //       "type": "string",
  //       "minLength": 1,
  //       "description": "文件相对路径，例如 'playground/cart.ts'"
  //     },
  //     "startLine": {
  //       "type": "integer",
  //       "minimum": 1,
  //       "description": "起始行号（从 1 开始，默认 1）"
  //     },
  //     "endLine": {
  //       "type": "integer",
  //       "minimum": 1,
  //       "description": "结束行号（默认读到文件末尾，建议单次不超过 200 行）"
  //     }
  //   },
  //   "required": ["path"], 「必填参数名单」
  //   "additionalProperties": false
  // }
  // 这里删了是因为谷歌 Gemini 的接口对工具 Schema 字段检查极严 它只认 type / properties / required
  delete raw.$schema;
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: raw,
    },
  };
}

let cachedDispatcher: Dispatcher | undefined;
function getProxyDispatcher(): Dispatcher | undefined {
  const proxyUrl = (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
  if (!proxyUrl) return undefined;
  if (!cachedDispatcher) cachedDispatcher = new ProxyAgent(proxyUrl);
  return cachedDispatcher;
}
// 这个signal可以把它理解为监听器,一个signal由一个ctrl触发器管理,只是有两只手可能会去按它的 abort() 按钮,可能是超时信号,也可能是用户手动取消信号
// ctrl就是 Budget 里的那个 this.ctrl
// Budget定义在guards,里面有一个字段是ctrl:AbortController()
// 我们在三处调用abort() 函数触发信号
// 1. 整场任务总时间耗尽时（自动按）
// 2. 用户中途发来 cancel 取消指令时（手动按）
// 3. 某一个工具单步卡死超时时（只掐这一个工具）
// 怎么用?
// Budget里有get signal():... 也就是this.ctrl.signal;
// 我们把这个signal放入undiciFetch函数里,这个函数是用来网络请求用的,一旦我们在别处调用this.ctrl.abort(),就会触发signal,本机的 fetch 就直接把本地网络连接掐断
// 我们这里在处理单个工具的时候,会单独给这个工具定一个 20~25 秒 的小闹钟，超时自动按这个工具自己的 ctrl.abort()(new了一个AbortController)
export interface CallLLMOptions {
  tools?: AgentTool[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

/**
 * 调用 OpenAI 兼容 Chat Completions 接口（默认读取 .env 中的 Gemini / DeepSeek 配置）
 */
export async function callLLM(messages: ChatMessage[], opts: CallLLMOptions = {}): Promise<LLMReply> {
  const baseUrl = (process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const endpoint = `${baseUrl}/chat/completions`;
  const model = process.env.LLM_MODEL || "gemini-3.5-flash-lite";
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || "";

  if (!apiKey) {
    throw new Error("未检测到 LLM_API_KEY，请在 mini-coder-ts/.env 中配置 API Key");
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: opts.temperature ?? 0,
  };
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map(toCleanToolSchema);
  }

  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();// 计时
    const res = await undiciFetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
      // 让这次 fetch 请求走你本机的代理。
      // 代理?
      // 第一棒（Node 代码 → 你电脑后台的梯子软件）：你在电脑上开的梯子（比如 Clash）其实在你的本机开了一个小窗口 127.0.0.1:7892。配了 ProxyAgent("http://127.0.0.1:7892") 后，你的代码不再直接联系谷歌，而是把请求塞给本机 7892 端口的梯子软件；
      // 第二棒（梯子软件 → 海外服务器 → 谷歌）：梯子软件把你的请求加密发给香港/新加坡的代理服务器，由那台海外服务器用它的 IP 替你去问谷歌 Gemini，拿到答案后再原路传回给你！
      // 这里是因为我的node.js无法直接访问gemini_api,所以走代理
      dispatcher: getProxyDispatcher(),
    });

    if (!res.ok) {
      const errBody = await res.text();
      if (!RETRYABLE_STATUS.has(res.status) || attempt >= maxAttempts) {
        throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      }
      // 针对免费层 429 速率限制给足冷却窗口
      const waitMs = res.status === 429 ? Math.max(15_000, backoffMs(attempt, 5_000, 35_000)) : backoffMs(attempt);
      console.log(`  ⏳ [LLM ${res.status}] 触发限流/繁忙，等待 ${(waitMs / 1000).toFixed(1)}s 后自动重试 (${attempt}/${maxAttempts - 1})...`);
      await sleep(waitMs, opts.signal); // 等待重试
      continue;
    }
    // as any：TypeScript 类型断言，告诉编译器暂时不检查 data 的具体结构。
    // {
    //   "id": "chatcmpl-123456",
    //   "object": "chat.completion",
    //   "created": 1766900000,
    //   "model": "gpt-4.1",
    //   "choices": [
    //     {
    //       "index": 0,
    //       "message": {
    //         "role": "assistant",
    //         "content": "你好！有什么可以帮助你的？",
    //         "refusal": null,
    //         "annotations": []
    //       },
    //       "logprobs": null,
    //       "finish_reason": "stop"
    //     }
    //   ],
    //   "usage": {
    //     "prompt_tokens": 20,
    //     "completion_tokens": 12,
    //     "total_tokens": 32
    //   }
    // }
    // res.json() 已经把 JSON 解析成了 JavaScript 对象。
    const data = (await res.json()) as any;
    const choice = data.choices?.[0];
    if (!choice) throw new Error(`LLM 返回异常空响应: ${JSON.stringify(data).slice(0, 200)}`);

    const rawCalls: RawToolCall[] = choice.message?.tool_calls ?? [];
    const toolCalls: ToolCall[] = rawCalls.map((tc) => {
      let parsedArgs: unknown = {};
      try {
        // arguments字符串JSON转化为js对象parsedArgs,还没进行schema校验
        // 对rawCalls的schema校验在executeSingleTool()
        parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = { __raw_invalid_json: tc.function.arguments };
      }
      return {
        id: tc.id,
        name: tc.function.name,
        args: parsedArgs,
        raw: tc, // 原样保留整个 raw 对象（含 Gemini 3+ extra_content.google.thought_signature）
      };
    });
    // 如果 choice.finish_reason 是 null 或 undefined，就使用 "stop"；否则使用它本身的值。
    // finishReason：大模型 API 官方原始返回的结束原因。
    //  stop	正常结束	模型完成回答
    //  length	达到 Token 长度限制	输出被截断
    //  tool_calls	请求调用工具	模型想调用 function/tool
    // stopReason：你的程序对结束原因进行归一化之后，得到的内部状态。
    const finishReason: string = choice.finish_reason ?? "stop";
    const stopReason: StopReason =
      toolCalls.length > 0 || finishReason === "tool_calls"
        ? "tool_use"
        : finishReason === "length"
          ? "max_tokens"
          : "end_turn";

    return {
      text: (choice.message?.content ?? "").trim(),
      toolCalls,
      stopReason,
      usage: {
        input: Number(data.usage?.prompt_tokens ?? 0),
        output: Number(data.usage?.completion_tokens ?? 0),
      },
      latencyMs: Date.now() - started,
    };
  }

  throw new Error("超出最大重试次数");
}
