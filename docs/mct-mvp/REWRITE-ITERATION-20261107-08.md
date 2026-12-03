# MCT 统一重写迭代记录 · 真实 fight/sleep 短程

## fight facade

[`mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js) 新增 `fight`：

- bounded entity matching；
- nearest target selection；
- optional weapon equip；
- `bot.pvp.attack` / `bot.attack`；
- entityGone/death listener；
- timeout；
- pvp/pathfinder cancellation；
- structured defeated/endedBy result。

真实 host 使用 RCON 准备 diamond sword 和 nearby persistent zombie。

## sleep facade

新增 `sleep`：

- bedPosition 或 bounded bed search；
- `bot.sleep(bed)`；
- cancellation wake；
- structured bed/sleeping result。

真实 host 使用 RCON 准备相邻 bed，并设置夜间时间。

现场调试发现并修复：

1. 白天执行 sleep → `there's only ...` / time precondition；
2. bed foot/head 与 facing 不匹配 → `there's only half bed`；
3. 修正为 east-facing foot/head 相邻方块，并加入 `time set night`。

## 真实 fight 结果

配置：[`new-runtime-short-fight.json`](../../config/mct-mvp/new-runtime-short-fight.json)

证据：[`new-runtime-fight-20261107.log`](../../run/evidence/new-runtime-fight-20261107.log)

```json
{
  "agentId": "MCT_Fight",
  "actionCapability": "fight",
  "actionStatus": "succeeded",
  "actionOk": true,
  "worldEvidenceTrust": "observed",
  "verification": "verified",
  "taskStatus": "verified",
  "leaseReleased": true
}
```

## 真实 sleep 结果

配置：[`new-runtime-short-sleep.json`](../../config/mct-mvp/new-runtime-short-sleep.json)

最终证据：[`new-runtime-sleep-final-20261107.log`](../../run/evidence/new-runtime-sleep-final-20261107.log)

```json
{
  "agentId": "MCT_Sleep",
  "postStartCommands": 3,
  "actionCapability": "sleep",
  "actionStatus": "succeeded",
  "actionOk": true,
  "actionEvidenceTrust": "reported",
  "worldEvidenceTrust": "observed",
  "verification": "verified",
  "taskStatus": "verified",
  "leaseReleased": true
}
```

服务器已在运行完成后 graceful stop。

## 当前真实能力覆盖

```text
observe
wait
navigate
collect
place
craft
fight
sleep
ActionResult reported evidence
WorldEvidence observed evidence
VerificationPolicy
Task verified
TaskLease release
launcher lifecycle
```

剩余工作从能力迁移转向：

```text
真实模型 provider
多 Agent transport/coordinator
旧 production entry 切换
删除旧 PlanBook/Conversation/SelfPrompter/Modes/ActionManager/Coordination
```
