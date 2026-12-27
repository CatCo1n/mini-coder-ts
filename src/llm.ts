/**
 * 2. llm.ts —— 原生大模型通信层（融合 c01 指数退避重试 + Gemini 兼容 + 代理直通）
 */
import "dotenv/config";
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { AgentTool, ChatMessage, LLMReply, RawToolCall, StopReason, ToolCall } from "./types.ts";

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
  const raw = zodToJsonSchema(tool.schema, { target: "openApi3" }) as Record<string, unknown>;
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
    const started = Date.now();
    const res = await undiciFetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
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
      await sleep(waitMs, opts.signal);
      continue;
    }

    const data = (await res.json()) as any;
    const choice = data.choices?.[0];
    if (!choice) throw new Error(`LLM 返回异常空响应: ${JSON.stringify(data).slice(0, 200)}`);

    const rawCalls: RawToolCall[] = choice.message?.tool_calls ?? [];
    const toolCalls: ToolCall[] = rawCalls.map((tc) => {
      let parsedArgs: unknown = {};
      try {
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
