# LLM 自主导航：职责、入口与验证

## 设计原则

MCT 是全球旅行工程中的 AI 主体层。LLM 负责理解目标、决定信息需求、提出路线、修改计划以及选择失败后的下一步。程序提供世界事实、查询接口、局部 Pathfinder 搜索、参数和版本校验、动作互斥/取消、硬预算和独立验收。

自主入口不生成固定间隔 waypoint、不替模型选择候选走廊、不在失败后暗中换路线或重试。`tools/mct-rewrite/real-800-segmented.mjs` 仍是有明确来源的执行测试工具，不进入自主决策循环。

## 控制链

```text
配置目标 / host.startNavigationGoal
→ 新鲜世界观察
→ ModelGateway 结构化 Decision
→ 查询地形 / 存储或编辑路线 / 真实预览 / 导航 / 等待 / 请求验收
→ 工具结果与动作结果
→ 更新上下文
→ LLM 再决策
```

`AutonomousNavigationLoop` 编排这条链；身体动作仍提交给既有 `AgentRuntime.admitIntent`，由 Scheduler 和 ActionExecutor 运行。控制完成信号直接消费 Runtime 端口，避免依赖为了展示而裁剪的 telemetry。每个目标持有自身意图集合；取消时撤销其在途和排队意图，保留其他来源的工作。

## 模型工具

模型返回标准 `{intentId, choice:{kind,...}, rationale?}` Decision。每轮上下文提供工具说明、由实际配置生成的 `toolLimits`、目标、当前位置/维度、观察、地形网络、路线版本、最近结果、历史失败和模型自写的 `note`。

地形使用可还原的 `mct-terrain/table-v1`：表头与常量仅发送一次，格点行保留全部字段，连接端点引用格点索引；没有自动筛选路线、删减危险或隐藏未知区域。认知中的长来源 ID 列表以公共前后缀编码，事实值、状态和完整来源关联保留；相同的 observation payload/value 只保留一份并注明别名。历史上下文保留选择与事实结果，历史理由原文留在事件记录，长期简短计划由模型自己的 `note` 提供。每次 `autonomy.context` 记录各部分字符量，便于对照 API 实际 token 用量。

| kind | 模型提供的参数与效果 |
|---|---|
| `observe` | `scope`，读取观察事实 |
| `terrain_query` | `bbox:{minX,maxX,minZ,maxZ}`、`resolution`，选择需要查询的区域和精度 |
| `route_plan` | `waypoints:[{x,z,y,tolerance?}]`，仅存储模型提出的路线 |
| `route_edit` | `baseRevision`、`operations`，按 insert/replace/remove 修改模型自己的路线 |
| `route_preview` | `target` 或已存路线的 `index`，可指定 `range`、`timeoutMs`，做真实 Pathfinder dry-run |
| `navigate` | `target` 或 `index`、`range`、`timeoutMs`，先做新鲜真实预览，通过后才提交动作 |
| `wait` | `durationMs`，有界等待后重新观察 |
| `verify_goal` | 请求独立世界位置与维度验收 |
| `report_blocked` | `reason`，由模型明确判断受阻并结束本目标 |
| `stop` | `reason`，由模型结束本目标，不声明成功 |

`route_plan` 和 `route_edit` 不自动启动导航；模型需明确选择下一次行动。`navigate` 的内部预览是执行前置条件，不包含路线生成和替换策略。

`range` 是到达目标的容差半径，不是最大行程长度；自主工具的有效默认值为 2 格。指向最终目的地时应使用不大于 `goal.radius` 的容差。真实 Pathfinder 返回成功且路径为空时，适配器用观察到的起点核对范围，返回 `alreadyWithinRange`；不会伪造路径，也不会据此跳过独立最终目标验收。

坐标采用绝对世界坐标。显式 `y` 表示脚部位置；`y:null` 表示在模型给定 `tolerance` 内，从已查询、已加载、可站立的表层 cell 解析地面高度，并且只做一次 `(+0.5,+1,+0.5)` 转换。没有相应地形事实时返回 `information_required` 或 `unknown`。

## 不确定性与失败

工具区分 `reachable`、`blocked`、`unknown`、`information_required`、`timeout`、`unavailable`、`invalid_input` 和 `cancelled`。超时表示本次搜索预算耗尽，不宣称地形物理不可达。工具失败和动作失败进入下一轮上下文，由模型决定补查、改线、等待或结束。

参数错误包含准确 `field`、`received`、`allowed` 和实际预算计算值。例如 `timeoutMs=15000` 超过默认预览上限 `10000` 时，反馈明确指向该字段，并说明合法的 `y:null` 与此错误无关。`toolTimeoutMs` 是外围等待预算，不等于 Pathfinder 预览预算。程序拒绝非法输入并反馈，不暗中截断模型选择的参数。

供应方错误/模型超时结束为 `model_unavailable`，不使用脚本补决策。失败产生 `autonomy.model_failed`，区分 HTTP 状态、`MODEL_TIMEOUT` 与 `MODEL_OUTPUT_LIMIT`。输出达到上限不再误报为输入上下文过长；若供应方已返回用量，截断响应的 token 也计入累计预算，部分 JSON 不执行。服务端未返回用量的失败明确标为 `usageAccountingIncomplete`，不能据已知 token 合计推断完整账单。非法 Decision 返回协议错误给模型，在总预算内允许其再次决定。

## 启动

默认生产配置没有 `autonomy` 目标，因此保持仅启动宿主和观察的行为。自主目标配置示例：

```powershell
$env:MCT_RUNTIME_CONFIG = 'config/mct-mvp/new-runtime-autonomous.example.json'
npm start
```

示例配置只定义目的地，不含路线。运行前按实际测试场景填写目标、维度、服务器和模型 profile；模型密钥沿用现有环境变量或本地密钥边界。执行该入口会连接真实 Minecraft，并可能调用付费模型；本轮实现和离线验证未执行该命令。

配置 `autonomy` 支持：

- `goal.objective`、`goal.target:{x,z,y}`、`goal.radius`、`goal.dimension`；省略维度时绑定首个有效观察的自身维度。
- `maxDecisions`、`maxDurationMs`、`modelTimeoutMs`、`actionTimeoutMs`、`toolTimeoutMs`。
- `maxTotalTokens`：累计已返回的供应方 token 用量；达到预算后不再执行返回动作或发下一请求。单次已发请求仍会产生费用，故此字段不是预付费金额上限。缺少用量返回 `usage_unavailable`，避免静默绕过计量。
- `historyLimit`：最近决策和历史失败各自的有界窗口；模型可用 `note` 保留自己的简短计划和经验。
- `maxTerrainCells`：地形查询上限。超预算返回结构化反馈，由模型调整查询范围/精度。
- `beliefDetail`：`summary`（默认）向模型提供事实值、状态、新鲜度、来源/冲突计数和最新来源 ID；`full` 额外保留完整来源/冲突数组。完整来源始终留在 Runtime 和 JSONL 证据中。默认 summary 减少历史 provenance 重复，不改变独立世界验收。 

模型 wire 还将静态工具契约放入 system/instruction，将动态 user context 的稳定 goal/terrain/route 放在每轮游标和观察之前；这为供应方的稳定前缀缓存提供条件。自定义注入 provider 的 request context 仍保留完整 `contract`，legacy 和 OpenAI-compatible 外部 user message 会移除它。首次离线历史转换测得动态 user JSON 字符减少 27.08%；完整 system 每次重复计入时总量减少约 7.08%，实际 token/cache 收益需以供应方 usage/cache 字段复核。 


程序 API：已启动的生产宿主可调用 `host.startNavigationGoal(goal, options)`，返回本目标完成 Promise。目标结束后可提交新目标。当前为单 Agent、单自主目标，不包含多人自主决策或复杂生存策略。

## 暂停、停止和验收

运行时暂停、HTTP `/lifecycle/pause`、目标停止、机器人断线或总预算耗尽都会中止当前循环，并撤销本目标的排队意图；迟到模型结果不执行。支持的供应方会收到 AbortSignal，默认 DeepSeek 及 OpenAI-compatible HTTP 路径已接入。

HTTP pause 的范围是本 Agent Runtime，响应包含 `pauseScope:agent_runtime`、`worldFrozen:false`。这不冻结 Minecraft 世界。resume 恢复 Runtime 的可用状态，不复活已取消目标或旧动作；继续旅行需提交新目标。完整世界/多人冻结恢复仍是另一项工作。

模型自报、Action success、自由文本报告均不构成抵达。`verify_goal` 通过 WorldEvidenceAdapter 读取真实位置和维度，按用户目标检查距离，记录 observed world_state，再调用 VerificationPolicy 完成 Task 并释放租约。`y:null` 的目标用水平距离，显式 `y` 用三维距离；维度必须匹配。

## 记录与验证

生产自主入口在 `run/evidence/<sanitized-runId>/autonomy-<timestamp>.jsonl` 追加记录完整上下文、Decision、预览、工具结果和验收，带稳定事件 ID/父 ID。启动输出包含 `autonomyRecordPath`；停止时等待记录刷盘。观测端同步收到有界事件投影，仍然只读。

离线验证命令：

```powershell
npm run mct:rewrite:autonomy-tools
npm run mct:rewrite:autonomy-context
npm run mct:rewrite:autonomy-projection
npm run mct:rewrite:autonomy
npm run mct:rewrite:autonomy-lifecycle
npm run mct:rewrite:autonomy-production
```

这些测试使用真实 Runtime、ModelGateway、工具、生产 Host、Socket/HTTP 与世界证据代码，注入本地模型/世界替身。覆盖预览失败→模型修改→动作失败→模型再决定→独立验收、错误维度和自报完成、暂停排队意图、动作归属、迟到修复响应、预算、网络暂停及停止刷盘。生产集成测试通过本地 HTTP 假模型验证真实 wire 协议，不调用真实 LLM。

测试输出明确标记 `offline`/`realLlmInvoked:false`。它们证明控制链与边界，不证明真实模型的路线质量或真实 Minecraft 长程抵达。

后续已完成 [2026-11-08 真实 LLM 短程测试](LIVE-LLM-NAVIGATION-20261108-075013.md)：真实 DeepSeek + Minecraft，5 次决策、115.422 秒，距目标 1.5555 格，位置/维度验收通过并释放租约。参数失败后由模型主动查询和调整，身体动作无失败。该结果覆盖短程自主导航；复杂地形改线、长程和多人场景仍未覆盖。

后续[问题优化与真实对照](LLM-NAVIGATION-OPTIMIZATION-20261108.md)完成工具限制/错误反馈、可还原编码及 Observatory 显示修复：45 个离线 smoke 与 Java/实际客户端验证通过，最新成功轮 75.697 秒、6 次决策、56,681 token。中间的模型失败轮同样保留，具体用量、不同输出预算和能力边界见报告。
