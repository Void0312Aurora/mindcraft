# MCT 统一重写迭代记录 · 真实 collect/place 短程

## 本轮新增 facade 实现

[`mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js) 已从高层方法透传扩展为真实 Mineflayer primitive 组合：

### collect

- `bot.findBlocks` / `bot.findBlock`；
- bounded maxDistance/count；
- `bot.blockAt`；
- `bot.collectBlock.collect`；
- `collectBlock.cancelTask`；
- Pathfinder stop；
- `AbortSignal`/timeout；
- 结构化 collected result。

### place

- inventory item lookup；
- `bot.equip(item, 'hand')`；
- target block occupancy check；
- adjacent solid reference block search；
- `Vec3` face vector；
- `bot.placeBlock(reference, face)`；
- cancellation cleanup；
- structured placement result。

## 真实 collect 运行

配置：[`new-runtime-short-collect.json`](../../config/mct-mvp/new-runtime-short-collect.json)

运行证据：[`new-runtime-collect-20261107.log`](../../run/evidence/new-runtime-collect-20261107.log)

结果：

```json
{
  "agentId": "MCT_Collect",
  "runId": "run:new-runtime-collect",
  "actionCapability": "collect",
  "actionStatus": "succeeded",
  "actionOk": true,
  "actionEvidenceTrust": "reported",
  "worldEvidenceTrust": "observed",
  "worldEvidenceComplete": true,
  "verification": "verified",
  "taskStatus": "verified",
  "leaseReleased": true
}
```

## 真实 place 运行

配置：[`new-runtime-short-place.json`](../../config/mct-mvp/new-runtime-short-place.json)

host 使用显式 `postStartCommands` + `MCT_RCON_PASSWORD` 准备一块石头；RCON 只在 host 层执行，不进入 Runtime/domain。

运行证据：[`new-runtime-place-20261107.log`](../../run/evidence/new-runtime-place-20261107.log)

结果：

```json
{
  "agentId": "MCT_Place",
  "runId": "run:new-runtime-place",
  "postStartCommands": 1,
  "actionCapability": "place",
  "actionStatus": "succeeded",
  "actionOk": true,
  "actionEvidenceTrust": "reported",
  "worldEvidenceTrust": "observed",
  "worldEvidenceComplete": true,
  "verification": "verified",
  "taskStatus": "verified",
  "leaseReleased": true
}
```

两次服务器均在运行完成后 graceful stop。

## 当前现场覆盖

```text
observe
wait
navigate
collect
place
ActionResult reported evidence
WorldEvidence observed evidence
VerificationPolicy
Task verified
TaskLease release
launcher lifecycle
```

仍待现场验证：

```text
craft
fight
sleep
真实模型 provider
多 Agent transport/coordinator
旧生产入口切换
```
