# MODEL_OUTPUT_LIMIT 根因诊断：200 格重跑

运行：`run:unified-travel-200-2026-11-11T11-25-37-675Z`  
诊断范围：本地事件流、运行摘要、决策 payload/可见 rationale、usage、客户端/服务器日志、MCT provider 源码、DeepSeek 官方 API 文档。  
结论：**直接原因是每个请求被显式设置为 `max_tokens=8192`；DeepSeek thinking mode 开启且 effort=high，模型的隐藏 reasoning 与最终 JSON 都属于本次生成，最终以 `finish_reason=length` 结束。MCT 将该响应正确标记为 `MODEL_OUTPUT_LIMIT`，而不是把截断的半个 JSON 当成动作执行。**

## 1. 直接证据链

### 运行配置

[运行摘要](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/summary.json) 的 `model` 明确记录：

```json
{
  "api": "deepseek",
  "model": "deepseek-flash",
  "thinking": { "type": "enabled" },
  "reasoning_effort": "high",
  "maxOutputTokens": 8192
}
```

[旅行测试脚本](../../tools/mct-rewrite/real-unified-travel.mjs) 第 13、20、77 行把 `--max-output-tokens` 默认值设为 8192，并将它同时放入 profile `params.max_tokens` 和 GroupBudget `maxOutputTokens`。

### Provider 的实际处理

[DeepSeek adapter](../../src/models/deepseek.js) 的逻辑是：

1. 将 profile params 放进请求 body，包括 `thinking`、`reasoning_effort`、`max_tokens`。
2. 将 runtime generation cap 与已有 `max_tokens` 取较小值，因此本轮实际 cap 仍为 8192。
3. 读取 `completion.choices[0].finish_reason`。
4. 当值为 `length` 时抛出 `MODEL_OUTPUT_LIMIT`，并保留 usage。
5. 不返回截断文本给 MCT 决策层。

对应的 MCT 边界代码见 [openai-compatible-provider.js](../../src/mct/adapters/model/openai-compatible-provider.js) 第 54–81 行；同样的语义在 [configured-provider.js](../../src/mct/adapters/model/configured-provider.js) 第 98–115 行保持。

### 本轮失败事件

[事件流](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/events.jsonl) 中有两次明确失败：

- B：`2026-11-11T11:34:07.305Z`，`MODEL_OUTPUT_LIMIT`。
- A：`2026-11-11T11:35:50.964Z`，`MODEL_OUTPUT_LIMIT`。

两次失败的 `usageAccountingIncomplete=false`。GroupBudget 最终状态为：

```text
maxOutputTokens: 8192
maxTotalTokens: 1500000
totalTokens: 839397
accountingIncomplete: false
exhausted: false
```

因此这次不是总预算耗尽、不是上下文长度异常、不是死亡，也不是网络连接断开。

DeepSeek 官方文档说明：thinking mode 会先生成 `reasoning_content` 再生成最终 `content`；`max_tokens` 是本次 chat completion 的最大生成 token 数；达到该数时 `finish_reason` 为 `length`。参见：[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/) 与 [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)。

## 2. 可观察的“思维链”重建

这里使用事件中持久化的**可见 rationale、工具选择、工具结果和下一步行为**。隐藏的 `reasoning_content` 原文没有被这次运行持久化，因此不把推测内容冒充原始思维链。

### B 的路径

1. B 在前段正常协调、查询地形和执行短程导航。
2. B 在 `decision:261` 选择了一个较宽地形查询：
   - `x=216..344`
   - `z=-88..16`
   - `resolution=8`
3. 可观察 rationale 是：需要绕开大型水体，先获得南北方向的安全陆地路线。
4. 查询结果随后进入 B 的下一轮 context；该 context 的最大序列约为：
   - `91,193` 个 JSON 字符
   - terrain `39,848` 字符
   - history `21,005` 字符
   - `238` 个 terrain cells、`445` 条 terrain edges
5. B 紧接着进入下一次模型请求并得到 `MODEL_OUTPUT_LIMIT`，随后释放 travel-B lease。

### A 的路径

1. A 先执行 route preview；该 preview 因 Pathfinder timeout 返回了约 87 格 endpoint distance 的反馈。
2. A 随后连续扩大地形查询范围，而不是调用 `swim`：
   - `x=232..336, z=-120..0`
   - `x=320..420, z=-128..8`
   - `x=232..332, z=-80..-32`
   - 再次 `x=232..336, z=-120..8`
3. A 的可见 rationale 明确说：东行路径被约 `x=248..304` 的大型水域挡住，需要确认南北干路，避免盲目进入水中。
4. A 最大 context 约为：
   - `132,476` 个 JSON 字符
   - contract `9,549` 字符
   - history `31,045` 字符
   - terrain `37,059` 字符
   - beliefs `13,655` 字符
   - `224` 个 terrain cells、`418` 条 terrain edges
5. A 的最后几个成功请求 input usage 已升到 `32,427`、`39,680`、`41,519`、`32,955` tokens；最后一次可见 terrain query 的 output usage 是 `3,565` tokens。其后 A 在下一次模型生成中触发 `MODEL_OUTPUT_LIMIT`。

这显示了一个可观察的行为循环：

```text
水体/路径受阻
→ terrain_query
→ 大型 terrain network 进入下一 context
→ 继续 terrain_query 细化干路
→ thinking mode 继续进行较长推理
→ 8192 生成 cap 被耗尽
→ 没有形成可执行的最终 JSON decision
```

这个循环解释了为什么“模型看到了 swim 但没有使用”：它把问题当成陆路绕行/信息不足问题，连续查询地形，而不是把水体当作 swim decision point。

## 3. usage 与失败请求的可见边界

[输出上限诊断](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/output-limit-diagnosis.json) 由 162 行事件流离线计算得到：

| Agent | 成功 decision 数 | 成功记录 token | Agent 结束总 token | 失败请求 token 推算值 |
|---|---:|---:|---:|---:|
| A | 19 | 534452 | 584602 | 50150 |
| B | 12 | 185220 | 254795 | 69575 |

最后一列是“Agent 结束总 token − 已持久化成功 decision token”的差值，用于核对账务；它不是 API 返回的 reasoning_tokens 原字段。原始失败事件只保存了错误码和 `usageAccountingIncomplete=false`，没有保存 `reasoning_tokens` 的细分。

## 4. 为什么日志里看不到对应隐藏思维链

当前代码存在两层原因：

- [deepseek.js](../../src/models/deepseek.js) 收到成功回答时会从 `message.reasoning_content` 临时放入 `reasoningFor` map；失败发生在 `finish_reason=length` 分支，`res` 还未赋值，因此失败回答的 reasoning 不进入该 map。
- [configured-provider.js](../../src/mct/adapters/model/configured-provider.js) 对 MCT 暴露的是 `output` 和 `usage`，没有把 `reasoning_content` 作为运行事件字段传入；MCT 事件因此只保留 decision、rationale、choice、tool result 和 usage。
- [prompter.js](../../src/models/prompter.js) 有旧式 `takeReasoning()` 日志路径，但本轮使用的是统一 MCT runtime，不是旧 Agent/Prompter 日志路径；本轮证据目录也没有模型 raw request/response 或 reasoning 文件。

所以本轮可以确定：

- API 返回了长度终止语义；
- MCT 正确识别并阻止了截断 JSON；
- 隐藏 reasoning 的真实 token 分布无法从当前证据恢复；
- 可见 rationale 和行为序列足以定位触发模式，但不等价于原始隐藏思维链。

## 5. 根因分层

### 直接触发根因：输出预算过小

`max_tokens=8192` 是本轮的硬单请求上限。thinking 开启且 effort=high 时，模型必须在同一生成预算中完成 reasoning 和最终 JSON；在复杂地形 context 下，生成到上限仍未结束，于是 API 返回 `finish_reason=length`。

### 放大因素一：思考模式和高 effort

配置文件 [model.local.json](../../config/mct-mvp/model.local.json) 开启了：

```json
"thinking": { "type": "enabled" },
"reasoning_effort": "high"
```

高 effort 并非错误，但会使单次请求更容易消耗较多 completion tokens，尤其是 context 已经包含大范围 terrain network、history 和协作状态时。

### 放大因素二：地形查询反馈太大且反复扩大

本轮没有越过 model context length；API 已正常接受约 20k–43k input token 的请求。问题是大型 terrain query 让模型面对更多候选区域，并触发了多轮“继续查更大区域”的决策循环。A 的最大 context 已到约 132k JSON 字符，B 约 91k JSON 字符。

### 放大因素三：当前测试脚本固定使用 8192

脚本允许的范围上限是 16384，但默认调用使用 8192；本轮没有尝试 16384，因此不能把“8192 是 DeepSeek 必需上限”当作结论。它是本次测试选择的 cap。

### 不是根因的项目

- 不是水中死亡：water samples 为 0，两个 Agent 生命始终为 20。
- 不是 swim executor 崩溃：swim decisions/actions 均为 0，执行器没有被调用。
- 不是总 token 预算耗尽：839397 < 1500000，GroupBudget `exhausted=false`。
- 不是上轮的 `ECONNRESET`：本轮 `accountingIncomplete=false`。
- 不是单纯无效 JSON：在 API 层先因 `finish_reason=length` 被截断分支拦截。

## 6. 建议的验证顺序

1. **先将下一轮单请求 cap 设为 16384**，保持总预算不变，观察 `MODEL_OUTPUT_LIMIT` 是否消失；这能直接验证“8192 cap”假设，不需要改行为策略。
2. **保留 thinking，但将 effort 从 high 降到 low 做一轮离线/短真实对比**；只比较输出完成率、决策质量和 swim 选择率，不把低 effort 结果直接视作最终配置。
3. **限制 terrain query 单次范围/样本量或增加查询结果分页**，让模型先看到 bounded summary，再按需补查；这是减少 A 的 132k context 和重复 query 的工程杠杆，不替模型选路线。
4. **在失败事件中记录 usage 的 `reasoning_tokens`、`completion_tokens`、`finish_reason` 和 request metadata**；保留原始 provider 字段，不保存或展示隐藏 reasoning 文本。
5. **把“发现水域”反馈明确加入下一步可选动作说明和观察事实**，让模型在 `terrain_query` 与 `swim` 之间有可见决策依据；仍由模型决定是否调用 swim。
6. 先做一轮受限水域专项真实测试，再重新跑完整 200 格；暂不进入 800 格。

## 证据文件

- [输出上限结构化诊断](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/output-limit-diagnosis.json)
- [原始运行摘要](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/summary.json)
- [原始事件流](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/events.jsonl)
- [修正后的离线运行分析](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/run-analysis.json)
- [重跑报告](SWIM-TRAVEL-200-RERUN-20261111.md)

## 最终判断

本轮的 `MODEL_OUTPUT_LIMIT` 是一个**可复现的请求预算问题**：`thinking=enabled + reasoning_effort=high + max_tokens=8192`，在大型且不断扩大的 terrain context 下触发了 `finish_reason=length`。现有日志证明了触发机制和行为前因，但没有保存失败回答的隐藏 reasoning 原文；后续应记录 token 分解元数据，而不是把不可恢复的隐藏链条当成已知事实。