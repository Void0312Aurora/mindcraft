# MCT 统一重写迭代记录 · 真实 craft 短程

## 本轮新增 facade 能力

[`mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js) 新增 `craft`：

```text
registry.itemsByName
→ item id
→ bot.recipesFor
→ recipe selection
→ bot.craft
→ structured result
```

支持：

- item/recipe name；
- count；
- optional crafting table position；
- cancel cleanup；
- recipe/item 错误码；
- ActionExecutor/ActionResult 统一结果。

## 真实运行

配置：[`new-runtime-short-craft.json`](../../config/mct-mvp/new-runtime-short-craft.json)

运行证据：[`new-runtime-craft-20261107.log`](../../run/evidence/new-runtime-craft-20261107.log)

host 使用 post-start RCON 给在线 bot 一根 `oak_log`，RCON 仅属于 host 测试准备边界。

结果：

```json
{
  "agentId": "MCT_Craft",
  "runId": "run:new-runtime-craft",
  "postStartCommands": 1,
  "actionCapability": "craft",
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

服务器已在运行完成后 graceful stop。

## 当前真实覆盖

```text
observe
wait
navigate
collect
place
craft
ActionResult reported evidence
WorldEvidence observed evidence
VerificationPolicy
Task verified
TaskLease release
launcher lifecycle
```

仍待现场验证：

```text
fight
sleep
真实模型 provider
多 Agent transport/coordinator
旧生产入口切换
```
