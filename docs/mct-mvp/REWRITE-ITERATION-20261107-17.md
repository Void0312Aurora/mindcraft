# MCT 统一重写迭代记录 · Production entry switch

## 实际 ModelGateway probe

通过现有 `model.local.json` 与 `keys.json` 完成一次实际 configured DeepSeek provider 请求：

```json
{
  "status": "accepted",
  "decisionIntentId": "intent:real-model-production",
  "action": "completed",
  "provider": "configured:deepseek"
}
```

证据：[`real-model-production-20261107.json`](../../run/evidence/real-model-production-20261107.json)

## 生产入口切换

`package.json` 已从：

```text
start: node main.js
```

切换为：

```text
start: node main-mct.js
```

默认配置：[`new-runtime-production.json`](../../config/mct-mvp/new-runtime-production.json)

新入口真实启动验证：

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

服务器在验证完成后 graceful stop。

## 当前 cutover 状态

```json
{
  "status": "entry_switched_pending_legacy_deletion",
  "startScript": "node main-mct.js"
}
```

新入口已成为 package production start；旧文件仍保留在 Batch 1 删除前，静态审计确认新入口无旧依赖。

下一步进入 Batch 1：删除旧 Agent process loop、Conversation、SelfPrompter、Modes、ActionManager，并运行删除后的全量回归。
