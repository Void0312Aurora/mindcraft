# MCT 统一重写迭代记录 · ModelGateway HTTP provider

## 新增 provider 边界

新增 [`openai-compatible-provider.js`](../../src/mct/adapters/model/openai-compatible-provider.js)：

- OpenAI-compatible `/chat/completions`；
- JSON-only request；
- `response_format: json_object`；
- structured Decision content；
- usage normalization；
- provider/model/request ID；
- HTTP error code/status/body；
- `fetch` injection；
- API key 仅存在 host adapter header；
- Runtime/domain 不读取或记录凭据。

ProductionLauncher 现在支持：

```text
modelProvider
modelProviderUrl
modelApiKeyEnv
modelName
modelProfile
```

`ProductionConfig` 同步支持：

```text
model.providerUrl
model.apiKeyEnv
model.modelName
```

## HTTP provider smoke

新增 [`openai-compatible-provider-smoke.mjs`](../../tools/mct-rewrite/openai-compatible-provider-smoke.mjs)，使用本地 HTTP fixture 验证真实 fetch/JSON 边界：

```json
{
  "ok": true,
  "status": "accepted",
  "provider": "openai-compatible",
  "usage": 20,
  "requestPath": "/chat/completions"
}
```

验证覆盖：

- Authorization header；
- model；
- response_format；
- JSON structured Decision；
- ModelGateway schema validation；
- usage token 传递。

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ WorldEvidence
→ Verification
→ HTTP ModelGateway provider boundary
```

仍待完成：

- 接入实际 CPA/model endpoint 进行一次模型 Decision 现场运行；
- 多 Agent Transport/Coordinator 真实 host；
- 旧 main.js 生产入口切换；
- 删除旧 Agent/Conversation/SelfPrompter/Modes/ActionManager/PlanBook/Coordination。
