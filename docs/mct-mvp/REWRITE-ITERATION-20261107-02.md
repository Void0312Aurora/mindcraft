# MCT 统一重写迭代记录 · World Evidence 闭环

## 本轮目标

把上一轮的生产组合继续推进到可验证闭环：

```text
ActionResult
→ action_result / reported Evidence
→ WorldEvidenceAdapter
→ world_state / observed Evidence
→ VerificationPolicy
→ CollaborationRuntime.verifyTask
→ Task.verified + TaskLease release
```

## 本轮落盘

### WorldEvidenceAdapter

新增 [`world-evidence-adapter.js`](../../src/mct/adapters/minecraft/world-evidence-adapter.js)：

- 只读注入 WorldAdapter/MineflayerWorldAdapter；
- bounded position/inventory/blocks/entities/worldTick；
- dimension/health/food/navigation；
- `taskId/actionId/runId/agentId`；
- observation parent chain；
- `trust: observed`；
- `complete/missingScopes`；
- worldRevision mismatch → stale metadata；
- `maxItems/maxBlocks/maxEntities`；
- AbortSignal；
- observe subscription；
- cleanup/close。

### ActionResult Evidence

[`mct-agent-runtime.js`](../../src/mct/runtime/mct-agent-runtime.js) 新增：

- `reportActionResult()`；
- action result 固定为 `trust: reported`、`independent: false`；
- 固定 `evidence:action:<actionId>` 幂等 ID；
- payload 包含 action/intent/task/status/ok/result/error；
- Runtime action completed/failed 自动记录；
- ProductionBootstrap direct execute 也自动记录；
- ActionResult 不触发 verification，不改变 Task 状态。

### World Evidence Runtime API

新增：

- `recordWorldEvidence()`；
- 强制 `kind/type: world_state`；
- 强制 `trust: observed`、`independent: true`；
- source allowlist：`minecraft_observer/world_adapter/rcon/external_verifier`；
- 自动补充 `task_id/taskId`；
- 重复 evidence ID 幂等；
- `complete/missingScopes` 保留到 Bootstrap 返回值。

### Verification / Coordinator

[`EvidenceStore`](../../src/mct/verification/evidence-store.js) 新增：

- `appendReported()`；
- `appendObserved()`；
- `forTask()`。

[`mct-agent-runtime.js`](../../src/mct/runtime/mct-agent-runtime.js)：

- 默认 verify evidence 改为 task-scoped；
- 显式 evidenceIds 也检查 task 关联；
- task acceptance 保留在 core task；
- `VerificationPolicy.verified` 后调用 `CollaborationRuntime.verifyTask`。

[`collaboration/index.js`](../../src/mct/collaboration/index.js)：

- `verifyTask()` proof gate；
- actor/lease 校验；
- verificationId 幂等；
- Task → `verified`；
- TaskLease release；
- `task.verified` event；
- acceptance 与 metadata.acceptance 保留。

### ProductionBootstrap

新增：

- `worldEvidenceAdapter` 注入/默认构造；
- `readWorldEvidence()`；
- `recordWorldEvidence()`；
- world evidence snapshot 标识；
- world evidence dispose/close。

## 验证结果

通过：

```text
node tools/mct-rewrite/mineflayer-world-evidence-adapter-smoke.mjs
node tools/mct-rewrite/collaboration-verification-smoke.mjs
node tools/mct-rewrite/action-evidence-verification-smoke.mjs
node tools/mct-rewrite/observation-verification-smoke.mjs
node tools/mct-rewrite/mct-agent-runtime-integration-smoke.mjs
node tools/mct-rewrite/production-bootstrap-smoke.mjs
node tools/mct-rewrite/production-launcher-smoke.mjs
```

关键结果：

```json
{"ok":true,"evidence":1,"bounded":{"inventory":1,"entities":1,"blocks":1},"callbacks":1,"trust":"observed"}
{"ok":true,"task":"task:wood","status":"verified","verificationId":"verification:world","events":9}
{"ok":true,"reported":"unverified","verified":"verified","task":"verified","leaseReleased":true,"evidence":3}
{"ok":true,"observations":1,"beliefs":1,"events":24,"reported":"unverified","verified":"verified"}
{"ok":true,"status":"succeeded","events":7,"actions":2}
```

完整闭环已通过：

```text
Intent/Action
→ ActionResult reported evidence
→ world_state observed evidence
→ VerificationPolicy
→ CollaborationRuntime.verifyTask
→ task.verified
→ lease released
```

## 尚未切换

- 旧 `main.js` 仍启动旧 Mindcraft Agent；
- 旧 `src/agent` / PlanBook / Conversation / SelfPrompter / Modes / ActionManager 仍存在生产引用；
- 真实 capability driver 尚未逐项迁移旧 `skills.js` 行为；
- 尚无真实 Minecraft 短程运行证据；
- Socket/Express transport 尚未切换到新 host。

## 下一轮固定切片

1. 加入真实 Mineflayer facade driver：先迁移 navigation + wait + observe；
2. 连接真实 bot 的 WorldAdapter 与 WorldEvidenceAdapter；
3. 增加短程任务配置与真实 launcher 参数解析；
4. 在不修改旧生产入口的前提下运行一个单 Agent 短程真实任务；
5. 保留 action/world/verification 全链证据，再决定旧入口切换和删除顺序。
