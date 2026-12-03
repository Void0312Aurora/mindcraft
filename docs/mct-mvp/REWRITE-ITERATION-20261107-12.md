# MCT 统一重写迭代记录 · ProductionHost 一体化

## 新增 ProductionHost

新增 [`production-host.js`](../../src/mct/runtime/production-host.js)：

```text
MctProductionHost
├─ MctProductionLauncher
│  └─ AgentRuntime / Mineflayer / Evidence / Verification
└─ MctSocketIoHost
   └─ Identity / Message / RPC / Snapshot / Coordinator
```

职责：

- 先启动 Socket/Transport host；
- 启动新 AgentRuntime launcher；
- 将 Runtime event 投影到 EventSnapshotHost；
- 统一 stop/dispose；
- 不引入旧 MindServer；
- 不复制 Coordinator 状态。

## 组合 smoke

新增 [`production-host-smoke.mjs`](../../tools/mct-rewrite/production-host-smoke.mjs)。

验证：

- A/B Socket session；
- message delivered；
- Runtime intent→wait action；
- runtime.action.completed 投影到 Transport EventSnapshot；
- host stop；
- launcher/transport 同时关闭。

结果：

```json
{
  "ok": true,
  "message": "delivered",
  "runtimeEvent": "runtime.action.completed",
  "stopped": true
}
```

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ WorldEvidence/Verification
→ ModelGateway HTTP provider boundary
→ Socket.IO Transport host
→ ProductionHost 一体化
```

仍待完成：

- 实际模型 endpoint Decision 现场运行；
- 多 Agent 真实 task/lease/RPC 闭环；
- main.js 生产入口切换；
- 删除旧 Agent/Conversation/SelfPrompter/Modes/ActionManager/PlanBook/Coordination。
