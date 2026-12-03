# MCT 自主导航上下文压缩审计：2026-11-08

## 结论

当前 `table-v1` 已经解决了主要的地形字段重复，但上下文仍有进一步空间。最值得优先做的不是继续缩短所有键名，而是：

1. 把静态契约从每轮动态 context 拆到 provider 的 system/instruction 层；
2. 在 context 内把稳定的目标/地形放到动态观察之前，以便供应方做前缀缓存；
3. 让 `failures` 引用已有 `history`，避免重复传递；
4. 将 Belief 的长来源 ID 数组改为决策所需的计数和最新来源摘要；
5. 对地形表做“明确推导字段”的第二层编码，但保留可逆回放和原始事件。

第 1、2 项主要减少重复传输和供应方未命中缓存的成本；第 3、4、5 项才直接减少动态 JSON 体积。第 3、4 项属于“决策充分”压缩，不是完全无损压缩，应保留一个开关并继续保存完整 JSONL 证据。

## 当前实际格式

每轮 `AutonomousNavigationLoop._context()` 生成一个完整对象，主要包括：

- 运行身份和游标：`runId`、`agentId`、`generation`、`intentId`、`revision`、`decisionsRemaining`；
- 静态策略契约：`instructions`、`tools`、`toolLimits`、`limits`、`dataEncoding`；
- 目标和当前世界：`goal`、`observations`、`beliefs`、`observationStatus`、`currentPosition`、`currentDimension`；
- 地形与路线：`terrain`、`route`；
- 决策状态：`notes`、`history`、`failures`、`lastResult`。

随后 `ModelGateway` 又包一层 `kind/requestId/revision/context/schema/instruction`。旧模型适配路径 `configured-provider.js` 再把这整个 envelope 序列化成一个 user message，而 system message 只有约 77 个字符的通用指令。这样静态工具契约会在每轮 user JSON 中重复。

## 实测基线

审计脚本离线重放了最新成功运行的 6 个真实 context，通过当前 `ModelGateway` 和 `configured-provider` 捕获实际发送的 JSON。没有调用真实模型；机器上也没有可用 tokenizer，因此下面是**精确 JSON 字符数，不是 token 估算**。

| 轮次 | 模型动作 | context 字符 | user message 字符 | 实际输入 token |
|---:|---|---:|---:|---:|
| 1 | terrain_query | 8,199 | 8,897 | 2,622 |
| 2 | route_preview | 20,856 | 21,554 | 8,325 |
| 3 | navigate | 22,381 | 23,080 | 8,914 |
| 4 | route_preview | 25,426 | 26,125 | 9,959 |
| 5 | navigate | 26,349 | 27,048 | 10,314 |
| 6 | verify_goal | 28,534 | 29,233 | 11,071 |

最新第 6 轮按字段的字符热点：

| 字段 | 字符数 |
|---|---:|
| `terrain` | 11,931 |
| `beliefs` | 4,429 |
| `history` | 4,238 |
| `tools` | 1,393 |
| `toolLimits` | 1,386 |
| `instructions` | 1,025 |
| `observations` | 1,298 |
| `failures` | 898 |
| `lastResult` | 766 |
| `dataEncoding` | 310 |

第 6 轮的 `navigation` Belief 有 129 个来源 ID和 134 个冲突来源 ID；`self_state`、`nearby` 也各自重复保存来源数组。来源数组在完整事件审计中有价值，在路线选择中通常只需要“当前/矛盾/新鲜度/来源数量”。

## 已测候选格式

候选均使用真实最新 context 做 round-trip，未删格点、连接或未知值；`ModelGateway` 默认 depth=6 后仍能完整还原。

| 候选 | 总 user message 字符（6轮） | 相对当前基线 |
|---|---:|---:|
| 当前格式 | 136,399 | — |
| `$ref`：history.lastResult、failures 和重复 belief value 引用已有对象 | 131,819 | **减少 3.36%** |
| `$ref` + 表列别名/低基数字符串字典 | 122,369 | **减少 10.29%** |
| `$ref` + 表列别名/字典 + 规则网格坐标生成 | 118,589 | **减少 13.06%** |

### 对候选的判断

- **JSON `$ref` 单独收益小**。它还增加模型理解成本，建议只在内部序列化或用更直白的 `failureDecisionIds`/`lastResult` 结构替代，不建议让模型大量解析 JSON Pointer。
- **表列别名和字典有实际收益**。当前地形列中 `hazard` 和 `hazards` 存在重复信息，地形字符串也适合低基数字典。规则网格能再去掉重复 x/z，但需要清晰的解码说明；可作为 `table-v2`，不要直接覆盖 `table-v1`。
- **当前地形已经是主要热点**。继续使用更短的键名，收益小于引入稳定表结构；把所有坐标编码成不可读字符串或 base64，可能减少字符却增加模型推理和误读风险。

## 建议的压缩层级

### A. 静态契约分离（优先级 P0，低风险）

把 `instructions`、`tools`、`toolLimits`、`limits`、`dataEncoding` 组成一个由实际选项生成的 `contract`，放在 provider 的 system/instruction 消息中；动态 user context 只发送 `contractId`/`contractRevision`。

当前第 6 轮这些字段约 4,308 字符，每轮重复。拆分后原始总字符数不会等比例下降——system 仍需被模型看到——但：

- legacy DeepSeek 路径不再把静态契约塞进每轮 user JSON；
- OpenAI-compatible 路径的 system message 可保持稳定，利于供应方 prompt cache；
- 同一运行的动态消息更容易稳定地利用缓存；
- 工具上限依然由真实运行选项生成，不变成静态硬编码。

实现时需要让 `configured-provider.js` 的 legacy `sendRequest(turns, systemMessage)` 接收本轮契约，而不是继续使用固定通用 `systemInstruction`。`openai-compatible-provider.js` 已有 system `payload.instruction` 入口。

### B. 稳定前缀排序（优先级 P0，低风险）

把 context 字段排列为：

1. `contractId`、goal、terrain revision/terrain；
2. route；
3. intentId/revision/预算游标；
4. current observation、belief、history、lastResult。

当前 `intentId/revision/observations/beliefs` 在 terrain 之前，每轮都变化，会破坏大块稳定前缀。排序本身不改变事实，也不要求模型解码新格式。它与 A 配合后可让“契约 + 未变地形”形成可缓存前缀。

### C. 去掉动态副本（优先级 P1，低风险）

- `failures` 不再复制完整记录，改成 `failureDecisionIds` 或 history 中的索引；模型仍能从 `history` 读取完整失败结果；
- `lastResult` 保留为直接字段，`history` 最后项不再复制 result；
- 观察 item 在只有单 Agent/单 run 时省略重复的 `runId`、`agentId`、固定 `source`，在 context 顶层提供 defaults；
- `currentPosition/currentDimension` 若与最新 `self_state` 完全一致，可使用 `currentObservationId`，但建议保留当前位置直读值，避免模型为读取位置做引用跳转。

这些改动应比 `$ref` 更容易让模型正确理解。完整事件记录继续保留原字段。

### D. Belief 的决策充分表示（优先级 P1，中风险）

完整 Belief 仍保留在 Runtime 和 JSONL，但发送给模型时建议保留：

```json
{
  "key": "navigation",
  "value": { "status": "blocked" },
  "status": "contradicted",
  "ageMs": 271,
  "freshness": 0.991,
  "confidence": null,
  "sourceCount": 129,
  "conflictCount": 134,
  "latestSourceObservationId": "..."
}
```

第 6 轮仅来源和冲突数组就占约 2,412 个字符。此方案放弃模型侧逐条回溯历史来源的便利，但路线判断需要的是矛盾状态、新鲜度和数量；要追溯时仍可通过 `observe` 主动查询。应增加 `beliefDetail=summary|full` 运行选项，默认 summary，遇到 `report_blocked` 或模型主动要求证据时再让 LLM 选择 full。

### E. 地形 `table-v2`（优先级 P2，中风险）

在真实字段不变的前提下增加可逆规则：

- 低基数 `ground/hazard/reason` 使用字典；
- 网格 x/z 使用 `origin + step + row/span`；
- 明确可推导时才省略：`hazard=first(hazards)`、单采样时 `minY=maxY=y`、`passable=(reason===null)`、边 slope 由端点高度和 distance 重建；
- 所有推导条件和 `originalColumns` 明确放入编码头；不满足条件的网络保留原列；
- `unpackTerrainNetwork()` 和离线 round-trip 必须同时支持 v1/v2；Observatory 不读取模型 context 的地形编码。

不要让推导规则隐式依赖固定排序或假设所有地形都是规则网格；否则未知值、危险或非规则区域会被误推。

## 不建议当前做的事

- 不建议只把键名缩成单字母：tokenizer 对自然语言/JSON 数字的收益不稳定，且显著增加模型错读风险；
- 不建议删除 `unknown`、hazard、blocked reason、dimension 或动作失败事实；这些正是 LLM 选择查询/改线/验收所需的事实；
- 不建议把长 terrain 变成不可读 base64；字符可能变少，但模型需要额外解码，且无法证明 token 下降；
- 不建议在无 stateful conversation 的情况下只发送 `terrainRef`。当前每轮 provider 请求独立，模型不会自动保留上一轮完整 terrain；应先使用稳定 system/prefix cache，或显式维护可验证的上下文快照。

## 推荐实施顺序

1. **先做 A+B**：静态契约分离、字段稳定排序；增加 wire capture，分别统计 system/user 字符和供应方 cache hit/miss token。
2. **再做 C**：`failureDecisionIds`、固定来源 defaults、保留直接当前位置；跑模型结构化决策和失败恢复 smoke。
3. **再做 D**：summary/full Belief 双模式，验证 LLM 在矛盾地形和动作失败后仍能主动查询/改线。
4. **最后做 E**：table-v2，使用真实首轮和最新成功轮事件做完全 round-trip，再做一轮真实短程对照。

当前审计结论是：**可以继续压缩，安全且收益最大的下一步是静态契约/稳定前缀和决策充分 Belief；纯 lossless JSON 重编码的已测上限约 13%，再往下需要语义级压缩，必须通过真实失败恢复测试后采用。**

## 已落实的第一阶段优化

本轮已实现 A-D 的第一版：

- `AutonomousNavigationLoop` 将工具说明、有效限制、编码说明和 option limits 放入 `context.contract`，并生成 `contractRevision`；动态对象按稳定字段顺序把 goal/terrain/route 放在每轮游标和观察之前。
- `ModelGateway` 将 contract instruction 传给 provider；legacy `configured-provider` 和 OpenAI-compatible provider 在 user message 中移除 contract，放入 system/instruction。自定义注入 provider 仍能看到完整 `request.context.contract`，保持离线测试和扩展边界兼容。
- `failures` 不再复制完整 history，改为 `failureDecisionIds`；`history` 和 `lastResult` 保留事实结果。
- 新增 `beliefDetail`：默认 `summary`，保留 value、status、freshness、confidence、age、来源计数、冲突计数和最新来源 ID；`full` 保留原有压缩 provenance 数组。
- `navigation-context-smoke`、`context-compression-smoke`、自主导航 smoke 及模型/生产/RPC 相邻回归均通过。新的 wire 回归确认两条 provider 路径都不会把静态 contract 重复放入 user message。

用最新成功轮的历史 context 离线转换测量，精确字符数如下（不是 tokenizer token）：

| 项目 | 原 user JSON 合计 | 新动态 user 合计 | 新 system 合计 | user 动态减少 |
|---|---:|---:|---:|---:|
| 6 轮历史 context | 132,975 | 96,971 | 26,586 | **27.08%** |

若把 system 静态契约也按每次完整传输计入，总量为 123,557 字符，相对原 user JSON 仍减少约 **7.08%**；若供应方对稳定 system 前缀做缓存，动态 user 减少的 36,004 字符就是主要收益。该测量不代表 token 或价格下降，需在真实供应方 usage/cache 字段中进一步核实。

本轮暂未启用 table-v2 的推导列删除；当前 `table-v1` 继续作为无损默认。原因是 terrain 的 hazard/minY/slope/passable 推导需要严格验证非规则地形和 unknown 情况，避免把模型事实压缩成隐含假设。后续可独立实现 v2 并继续保留 v1 回退。

## 真实复测

真实复测运行 `run:llm-navigation-2026-11-08T10-15-13-618Z` 使用了新 wire 和默认 `beliefDetail=summary`，真实 DeepSeek 完成 8 次决策，累计 107,302 token、110.542 秒。模型成功查询了 resolution=2 的地形、两次得到 reachable preview，并在一次 `ACTION_TIMEOUT` 和两次 `CAPABILITY_FAILED` 后主动 wait，最终报告 blocked；独立 RCON 位置为 `(-47.5,89,40.498...)`，距离目标仍约 18.5 格，生命/饥饿 20/20。此轮失败原因是动作执行器状态/能力失败，不是模型上下文解析失败；原始证据保留在 [summary](../../run/evidence/run_llm-navigation-2026-11-08T10-15-13-618Z/summary.json) 和 [events](../../run/evidence/run_llm-navigation-2026-11-08T10-15-13-618Z/autonomy-1794132917472.jsonl)。模型在工具失败后保持 LLM 主导，选择了 wait 和最终 report_blocked，没有脚本补路线。

真实复测的 `contextMetrics` 现在同时记录 `characters`（含 contract）和 `dynamicCharacters`（移除 contract 后的动态对象），避免把 system/instruction 静态契约误算为每轮动态上下文。该轮最大动态 context 随 history 增长，地形和 Belief summary 字段保持稳定。


审计脚本与样本保存在临时目录 `C:\Users\30483\AppData\Local\Temp\mct-context-audit-20261108\`，未写入工作区根目录；没有调用真实模型。
