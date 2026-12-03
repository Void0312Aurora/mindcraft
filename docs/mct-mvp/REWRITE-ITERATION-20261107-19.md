# MCT 统一重写迭代记录 · Batch 2 PlanBook/Coordination 删除

## Batch 2 删除

已删除：

```text
src/mindcraft/plans.js
src/mindcraft/votes.js
src/mindcraft/coordination/index.js
src/mindcraft/coordination/kernel.js
src/mindcraft/coordination/plan_adapter.js
```

新 Transport Coordinator 当前唯一提供：

```text
Plan
Task
Lease
Barrier
Evidence
Verification
```

旧 PlanBook/VoteBook/Coordination 文件不再位于生产树。

## 审计

```json
{
  "cutover": {
    "status": "entry_switched_batch2_complete",
    "startScript": "node main-mct.js"
  },
  "batch1Deleted": 7,
  "batch2Deleted": 5,
  "legacyPresent": [
    "main.js",
    "src/mindcraft/mindcraft.js"
  ],
  "newRuntimeLegacyImports": []
}
```

## 回归

Batch 2 删除后通过：

- ProductionEntry smoke；
- OpenAI-compatible provider smoke；
- Socket Transport smoke；
- Multi-Agent RPC verification smoke；
- Model ProductionHost smoke；
- legacy boundary audit；
- `git diff --check`。

## 下一批次

Batch 3：

```text
删除 main.js
删除 src/mindcraft/mindcraft.js
清理旧 MindServer bootstrap
```

完成后旧生产文件应为零，`main-mct.js` 是唯一 package start。