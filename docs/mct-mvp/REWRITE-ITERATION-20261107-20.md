# MCT 统一重写迭代记录 · Batch 3 与最终收口

## Batch 3 删除

已删除：

```text
main.js
src/mindcraft/mindcraft.js
src/mindcraft/mindserver.js
src/mindcraft-py/init-mindcraft.js
src/agent/mindserver_proxy.js
```

旧生产入口、旧 MindServer bootstrap、旧 PlanBook/Coordination 和旧 Agent 核心均已从生产树移除。

## 唯一生产入口

```text
package.json start: node main-mct.js
```

最终真实启动：

```json
{
  "event": "mct.production.entry.started",
  "state": "running",
  "agentId": "MCT_Production",
  "runId": "run:mct-production",
  "network": {
    "host": "127.0.0.1",
    "port": 30887
  }
}
```

Minecraft server 与 main-mct 均 graceful stop。

## 最终审计

```json
{
  "cutover": {
    "status": "fully_switched_legacy_bootstrap_deleted",
    "startScript": "node main-mct.js"
  },
  "legacyPresent": [],
  "newRuntimeLegacyImports": [],
  "productionEntryExists": false,
  "candidateProductionEntryUsesLegacy": false
}
```

## 最终控制链

```text
Observation
→ Belief
→ Decision
→ Intent
→ Plan/Task
→ Action
→ Evidence
→ Verification
```

现场与集成覆盖：

```text
Minecraft observe/wait/navigate/collect/place/craft/fight/sleep
actual DeepSeek ModelGateway Decision
Socket.IO/Express Transport
ProductionHost
multi-agent Task/Lease/RPC
reported ActionResult
observed WorldEvidence
verified Task
lease release
```

## 回归与文档

最终 smoke 集合持续通过，`checked=45`，`git diff --check` 通过（仅保留既有换行格式提示）。

迁移地图：[`REWRITE-MIGRATION-MAP.md`](./REWRITE-MIGRATION-MAP.md)

删除批次：[`LEGACY-CUTOVER-BATCH.md`](./LEGACY-CUTOVER-BATCH.md)
