# MCT 统一重写迭代记录 · ModelGateway→ProductionHost 集成

## 集成链路

新增 [`model-production-host-smoke.mjs`](../../tools/mct-rewrite/model-production-host-smoke.mjs)：

```text
HTTP ModelGateway provider
→ structured Decision
→ AgentRuntime.admitIntent
→ ActionExecutor wait
→ runtime.action.completed
→ Transport EventSnapshot
```

使用本地 HTTP fixture 代替实际外部 endpoint，验证的是同一 OpenAI-compatible 网络协议和 ProductionHost 组合路径。

## 结果

```json
{
  "ok": true,
  "modelRequests": 1,
  "decision": "accepted",
  "action": "completed",
  "runtimeEvent": "runtime.action.completed"
}
```

验证覆盖：

- HTTP provider request；
- response_format=json_object；
- structured Decision schema；
- ModelGateway accepted；
- Intent admission；
- Runtime action；
- ActionResult reported evidence；
- Transport runtime event projection。

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ WorldEvidence/Verification
→ HTTP ModelGateway provider
→ Model Decision
→ ProductionHost
→ Socket Transport
→ Multi-Agent Task/Lease/RPC
```

仍待完成：

- 使用实际 CPA/model endpoint 替换 fixture；
- main.js 生产入口替换；
- 旧生产入口删除批次；
- 全量旧 smoke 重写和最终回归。
