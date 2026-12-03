# MCT 统一重写迭代记录 · 真实短程 Minecraft 闭环

## 真实运行

本轮启动了本地 `ordinary-survival-1.20.1`（127.0.0.1:25587），使用新 host：

```text
node tools/mct-rewrite/run-production.mjs --config config/mct-mvp/new-runtime-short-survival.json
```

配置使用：

- Agent：`MCT_NewRuntime`；
- run：`run:new-runtime-short`；
- offline auth；
- Minecraft 1.20.1；
- static structured Decision（无模型调用）；
- bounded `wait` action；
- Task：`plan:short/task:short`；
- acceptance：world_state position；
- one-shot stop。

## 现场结果

摘要证据：[`new-runtime-short-task-20261107-summary.json`](../../run/evidence/new-runtime-short-task-20261107-summary.json)

```json
{
  "capabilityFacade": true,
  "worldEvidence": true,
  "observed": {
    "count": 2,
    "kinds": ["self_state", "nearby"],
    "position": {"x": -2.5, "y": 101, "z": 33.5},
    "worldTick": 168972
  },
  "executed": {
    "status": "succeeded",
    "actionCapability": "wait",
    "resultStatus": "succeeded",
    "ok": true,
    "evidenceTrust": "reported",
    "evidenceIndependent": false
  },
  "worldEvidence": {
    "count": 1,
    "complete": true,
    "missingScopes": [],
    "trust": "observed",
    "independent": true,
    "worldTick": 168972
  },
  "verification": {
    "status": "verified",
    "verified": true,
    "taskStatus": "verified",
    "leaseReleased": true
  }
}
```

完整现场链路已出现：

```text
real Mineflayer bot
→ MineflayerCapabilityFacade
→ WorldAdapter observations
→ static structured Decision
→ wait Action
→ action_result / reported
→ WorldEvidenceAdapter / observed world_state
→ VerificationPolicy
→ CollaborationRuntime.verifyTask
→ task.verified
→ task lease released
```

服务器在运行完成后已 graceful stop。

## 现场发现与修复

第一次真实试跑暴露了 wait/sleep 语义冲突：Mineflayer bot 的 `sleep()` 被误当成普通 wait，返回 `wrong block : not a bed block`。已修复 [`mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js)：

- 普通 `wait` 使用 timer 或显式 `bot.wait()`；
- 只有 `input.useSleep === true` 或 `input.mode === 'sleep'` 才调用 `bot.sleep()`；
- `sleep` 与 `wait` 不再共享隐式语义。

修复后真实短程重新通过。

## 当前结论

已通过一条真实 Minecraft 单 Agent 短程闭环，但仅验证：

- observe；
- wait；
- world evidence；
- verification；
- task lease release；
- launcher lifecycle。

仍待现场迁移：

-真实 navigate；
-真实 collect/place；
-真实 craft/fight/sleep；
-真实模型 provider；
-多 Agent Transport/Coordinator host；
-旧生产入口切换与删除。
