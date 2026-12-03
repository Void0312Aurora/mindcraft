# MCT 统一重写迭代记录 · 多 Agent Transport/RPC 闭环

## 真实组合链

新增 [`production-host-rpc-verification-smoke.mjs`](../../tools/mct-rewrite/production-host-rpc-verification-smoke.mjs)，通过真实本地 Socket.IO host 验证：

```text
Agent A/B session
→ task.create RPC
→ task.markReady RPC
→ task.claim / TaskLease RPC
→ task.start RPC
→ AgentRuntime Action
→ local observed WorldEvidence
→ task.recordEvidence RPC
→ task.verify RPC
→ task.verified
→ lease released
```

ProductionHost 使用：

- [`production-host.js`](../../src/mct/runtime/production-host.js)
- [`socketio-host.js`](../../src/mct/transport/socketio-host.js)
- `MctTransportHost`
- `InMemoryCoordinator`
- `MctProductionLauncher`

## 结果

```json
{
  "ok": true,
  "task": "verified",
  "leaseReleased": true,
  "runtimeEvent": "runtime.action.completed"
}
```

验证覆盖：

- 两个 agent session；
- coordinator Task/Lease RPC；
- revision 传递；
- lease 绑定；
- Runtime action；
- observed world evidence 跨 Transport 提交；
- Coordinator verification；
- Task verified；
- lease release；
- Runtime event projection。

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ WorldEvidence/Verification
→ ModelGateway provider boundary
→ Socket Transport host
→ ProductionHost
→ 多 Agent Task/Lease/Evidence/Verification RPC 闭环
```

仍待完成：

- 实际模型 endpoint Decision 现场运行；
- 将 ProductionHost 作为唯一生产入口；
- 删除旧 Agent/Conversation/SelfPrompter/Modes/ActionManager/PlanBook/Coordination；
- 全量旧 smoke 替换和最终回归。
