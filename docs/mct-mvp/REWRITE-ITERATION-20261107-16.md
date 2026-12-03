# MCT 统一重写迭代记录 · 实际 ModelGateway ProductionHost probe

## 实际 endpoint

读取现有 [`config/mct-mvp/model.local.json`](../../config/mct-mvp/model.local.json) 的 model profile，通过现有 `keys.json` provider 边界执行一次真实请求。

新增 probe：[`real-model-production-host-probe.mjs`](../../tools/mct-rewrite/real-model-production-host-probe.mjs)

实际链路：

```text
model.local.json
→ configured DeepSeek provider
→ ModelGateway
→ Decision accepted
→ AgentRuntime.admitIntent
→ wait Action
→ runtime completed
→ ProductionHost stop
```

结果证据：[`real-model-production-20261107.json`](../../run/evidence/real-model-production-20261107.json)

```json
{
  "status": "accepted",
  "decisionIntentId": "intent:real-model-production",
  "action": "completed",
  "provider": "configured:deepseek"
}
```

本次 probe 未输出原始模型文本或凭据，只记录结构化状态。

## Runtime schema 适配

实际 provider 的 choice 可能使用 `type`/`durationTicks` 形态。`AgentRuntime` 现在统一映射：

```text
choice.type
→ action capability

durationTicks
→ input.durationMs = durationTicks × 50
```

因此模型输出仍只能通过 `Intent → Action` 进入能力端口，不绕过 Runtime。

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ 实际 ModelGateway endpoint
→ Decision accepted
→ AgentRuntime Action
→ Transport/ProductionHost
```

下一轮：

- 将 package start 切换到 `main-mct.js`；
- 执行新入口真实短程启动；
- 进入 Batch 1 删除旧 Agent process/Conversation/SelfPrompter/Modes/ActionManager；
- 删除后运行全量回归。
