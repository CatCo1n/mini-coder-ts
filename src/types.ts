/**
 * 1. types.ts —— 全局核心数据结构（纯 interface 与联合类型，运行期零开销）
 */
import type { z } from "zod";

/** OpenAI / Gemini 兼容协议的原始工具调用结构（保留 extra_content 以兼容 Gemini 3+ thought_signature） */
// 官方的原始格式
export interface RawToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
  extra_content?: unknown;
}

/** 发送给大模型的对话消息（对应 c01 Message） */
export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: RawToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

/** 单次调用的 Token 消耗账单（对应 c01 Usage） */
export interface Usage {
  input: number;
  output: number;
}

/** 解析后的工具点菜单（对应 c03 ToolUse） */
export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  raw: RawToolCall; // raw.extra_content 里的思考签名不能丢
}

/** 模型停笔原因（对应 c01 StopReason） */
export type StopReason = "end_turn" | "tool_use" | "max_tokens";

/** 统一的大模型单轮回复包裹（对应 c01 ModelResponse） */
export interface LLMReply {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage: Usage;
  latencyMs: number;
}

/** 沙箱物理边界模式（对应 c19 SandboxMode） */
export type SandboxMode = "read-only" | "workspace-write";

/** 人工审批判定三态（对应 c19 Decision） */
export type ApprovalDecision =
  | { kind: "allow" }
  | { kind: "ask"; reason: string }
  | { kind: "refuse"; reason: string };

/** 外层框架注入给工具函数的后台运行环境（大模型不可见，对应 c03 ToolContext） */
export interface ToolContext {
  workingDir: string;
  sandbox: SandboxMode;
  signal: AbortSignal;
  callId: string;
}

/** 本地工具标准档案卡（对应 c03 Tool<I>） */
export interface AgentTool<I = any> {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  /** 纯只读工具允许 Promise.allSettled 并发齐发；非只读工具排队串行 */
  readOnly: boolean;
  /** 高危操作（如执行任意终端命令）在运行前必须请求人类 y/n 审批 */
  requiresApproval?: boolean;
  timeoutMs?: number;
  run: (input: I, ctx: ToolContext) => Promise<string>;
}

/** 工具执行回执单（对应 c03 ToolResult） */
export interface ToolResult {
  id: string;
  name: string;
  content: string;
  isError: boolean;
  ms: number;
}

/** 安全预算与上下文压缩阈值配置（对应 c04 Limits + c05 compactAbove） */
export interface Limits {
  maxSteps: number;
  maxTokens: number;
  wallClockMs: number;
  compactAboveTokens: number;
}

/** 交互队列输入消息（对应 c25 Inbound：支持运行中途 steer 插话转向与 cancel 取消） */
export type InboundMessage =
  | { kind: "steer"; text: string }
  | { kind: "cancel" };

/** 实时流式事件（对应 c04 / c25 AgentEvent） */
export type AgentEvent =
  | { type: "step_start"; step: number; maxSteps: number }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; name: string; argsSummary: string }
  | { type: "tool_end"; name: string; ms: number; ok: boolean; preview: string }
  | { type: "guard"; kind: string; message: string }
  | { type: "compacted"; beforeTokens: number; afterTokens: number }
  | { type: "steered"; text: string }
  | { type: "answer"; text: string; partial: boolean };
