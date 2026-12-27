# Mini-Coder-TS

**零框架手撕原生 TypeScript Coding Agent Loop**（浓缩 `c01 ~ c05`、`c16`、`c19`、`c25`、`c28` 全部核心工程设计，全项目仅 5 个源码文件）。

## 目录与模块职责

```text
mini-coder-ts/
├── .env                  # 模型配置 (默认兼容 Gemini / DeepSeek / OpenAI + 本地代理)
├── playground/           # 内置修 Bug 演练靶场 (cart.ts + cart.test.ts)
└── src/
    ├── types.ts          # 1. 全局核心类型 (ChatMessage / AgentTool / Limits / AgentEvent)
    ├── llm.ts            # 2. 原生模型通信层 (指数退避重试 + Zod 转 JSON Schema + Gemini thought_signature 保真)
    ├── guards.ts         # 3. 护栏与上下文层 (Budget + RepeatDetector + 五区装配 + 存根卸载 offload + 历史压缩)
    ├── tools.ts          # 4. 工具与审批层 (5 个开发工具 + 路径沙箱 + 防改单测作弊 + HITL 审批 + 读并发/写串行)
    └── index.ts          # 5. 主循环与 CLI 入口 (for(;;) 6 步闭环 + 完工验绿门禁 + degrade 降级总结)
```

## 快速运行

```powershell
cd "C:\Users\Chen\Desktop\develope_note\TypeScript\mini-coder-ts"

# 1. TypeScript 严格类型检查
npm run check

# 2. 一键观看 Agent 自动定位并修复 playground 中的两个真实 Bug 并跑通单测
npm run demo

# 3. 启动交互式终端 Coding Agent（支持 y/a/n 人工审批、/readonly 只读沙箱切换）
npm start
```
