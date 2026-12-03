# MCT 统一重写迭代记录 · Batch 1 旧 Agent 核心删除

## 生产入口

`package.json` 当前：

```text
start: node main-mct.js
```

真实启动证据已通过：

```text
mct.production.entry.started
state=running
agentId=MCT_Production
runId=run:mct-production
network=127.0.0.1:30887
```

## Batch 1 删除

已删除并从生产树移除：

```text
src/process/agent_process.js
src/process/init_agent.js
src/agent/agent.js
src/agent/action_manager.js
src/agent/self_prompter.js
src/agent/conversation.js
src/agent/modes.js
```

删除前已验证新 `src/mct` 无上述路径 import；删除后新 Runtime/Model/Transport/RPC smoke 全部通过。

## 审计结果

```json
{
  "cutover": {
    "status": "entry_switched_batch1_complete",
    "startScript": "node main-mct.js"
  },
  "batch1Deleted": 7,
  "newRuntimeLegacyImports": []
}
```

证据：[`legacy-boundary-audit-20261107.json`](../../run/evidence/legacy-boundary-audit-20261107.json)

## 下一批次

Batch 2 删除：

```text
src/mindcraft/plans.js
src/mindcraft/votes.js
src/mindcraft/coordination/kernel.js
src/mindcraft/coordination/plan_adapter.js
```

Batch 2 前置条件：新 Transport Coordinator RPC 保持 Task/Lease/Barrier 唯一来源，旧 main.js/Mindcraft bootstrap 随后删除。
