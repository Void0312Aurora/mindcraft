# LLM 自主导航实跑问题优化：2026-11-08

## 结果与职责边界

已完成工具契约、模型上下文和 Observatory 投影三类优化，并完成真实 DeepSeek + Minecraft 对照。最新成功轮为 **75.697 秒、6 次模型决策、2 次导航尝试、56,681 token**；最终距用户目标水平中心 **3.6356 格**，小于半径 4，独立世界验收通过，Task verified、租约释放，生命/饥饿均 20。Agent/Host、观察客户端和测试服务器已退出。

LLM 仍选择查询区域与精度、目标/waypoint、路线编辑、导航及失败后的下一步。程序没有生成替代路线或自动重试。压缩属于可还原的数据编码，保持全部地形格点、连接、危险、未知状态和来源关联；用户目标验收半径没有放宽。

## 1. 工具限制和可纠正反馈

- [NavigationTools](../../src/mct/planning/navigation-tools.js) 提供由实际配置生成的 `describeLimits()`，模型上下文公布有效默认值和硬上限。明确 Pathfinder 预览预算与外围 toolTimeout 不同。
- 参数错误提供 `field`、`received`、`allowed`，查询预算还提供 inclusive grid 估算与公式。`timeoutMs=15000` 超过 10000 时明确指出超时字段，并说明合法的 `y:null` 与此错误无关。非法参数被退回，不暗中 clamp。
- `range` 明确表示到点容差，不是行程长度；自主入口的有效默认值为 2。地表粗连接不是物理不可达证明，局部可行性仍由真实 Pathfinder 预览决定。
- [真实预览适配器](../../src/mct/adapters/minecraft/path-preview.js) 修正成功空路径：以观察到的起点核对是否已满足到点范围，返回 `alreadyWithinRange`，不伪造路径。仍拒绝成功响应中实际端点超范围的情况。
- 实跑出现的动作错误 `GOAL_NOT_REACHED` 曾被上层字符串化为 `[object Object]`；已让自主循环优先传递原始结构化错误码和详情。历史记录保持原样，此项收尾修正在离线动作失败回归中验证。

## 2. 上下文减重

[上下文编码](../../src/mct/runtime/navigation-context.js) 使用 `mct-terrain/table-v1`：公共表头/常量只发送一次，变化字段按行排列；连接端点引用格点行号，外部坐标保留原值。缺失属性与 null 分开编码。没有删减格点、边或按脚本筛选走廊。

观察中相同的 payload/value 只保留一个事实副本并标明别名。Belief 来源 ID/冲突 ID 列表用公共前后缀编码，可还原完整顺序、重复项和来源关系。历史上下文保留模型选择及事实结果；理由原文保留在完整事件记录，简短持续计划仍由模型自己的 note 提供。每个 context 事件记录地形、认知、观察、历史的字符量。

固定首轮原数据回放：

| 项目 | 优化前 | 编码后 |
|---|---:|---:|
| 地形网络序列化字符数 | 51,194 | 13,514 |
| 格点 | 153 | 153 |
| 连接 | 280 | 280 |
| 还原后与原数据相等 | 原数据 | 是 |

**同数据体积减少 73.60%**；测试同时验证编码能穿过真实 ModelGateway 默认深度裁剪。

## 3. Observatory 状态与几何

[服务端显式投影](../../src/mct/transport/observability-projection.js) 替代通用 depth=4 / 数组 16 项递归裁剪，分别保留观察、目标、真实 preview path、任务、租约、证据与验收字段。原始 Bootstrap 事件和 JSONL 不裁剪。

Java 客户端兼容 value/payload、food/hunger、位置/维度与自主事件。按 goalId 排除旧目标的迟到预览；终结后清除未来路径。any-Y 目标显示水平中心和半径，不虚构三维目标点。连续静止观察不再重复生成几何点。兼容实际租约事件的不同命名，租约变化不覆盖已经独立验收的任务状态。

真实画面已核对：

- [运行中](../../.mct/screenshots/llm-optimized-live-moving.png)：HP 20、Food 20、实际轨迹 47 点、计划路径 53 点，目标为 area/any Y。
- [完成后](../../.mct/screenshots/llm-optimized-live-finished.png)：实际轨迹 76 点、计划路径 0；Evidence observed、Verify verified、Task verified、Goal arrived，租约为空。

截图中的最后一次 Action failed 是真实动作结果，保留在界面；它没有覆盖最终世界验收结果。最新构件又用该次真实完整快照回放验证：health=20、food=20、actual=76、maxPlanned=53、goal=arrived、task/verify=verified。

每条计划路径最多 512 点，超过时有原始点数和裁剪标记。长程展示仍有明确缓存窗口，原始记录不依赖画面缓存。

## 两轮优化实跑的完整经过

### 第一轮：16:51，保留失败结果

[运行摘要](../../run/evidence/run_llm-navigation-2026-11-08T08-51-21-168Z/summary.json)。3 次已返回模型决策，0 次身体动作，103.002 秒后以 `model_unavailable / MODEL_ERROR` 停止，租约释放。返回响应累计 21,526 token；失败的第四次请求缺少用量，**不将这个数当作完整账单**。

模型首先查询地形，随后选择 range=64。Pathfinder 因当前点已满足这么大的范围而返回成功空路径，旧适配器误标为受阻。模型又扩大查询。此后供应方失败的具体类别没有在旧事件中保留，现有记录不足以认定为超时。

检查代码另发现 DeepSeek 的 finish_reason=length 曾被误报为 Context length exceeded，并在保存 usage 前抛错。现在区分 `MODEL_OUTPUT_LIMIT`，保留返回的 token 用量，追加 `autonomy.model_failed` 诊断；截断 JSON 不执行，也不会自动删上下文重试。无返回用量的失败明确标记 `usageAccountingIncomplete`。这项分类/计量修正已做无网络 SDK 回归，不追改第一轮历史原因。

### 第二轮：17:07，独立验收成功

[运行摘要](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/summary.json)。同一存档，目标仍为 x=-64/z=32、任意 Y、半径 4；决策开始前一次 RCON 固定起点为 (-5.5,100,35.5)，启程后没有人工移动 Agent。保持既有 Normal 和 doMobSpawning=false。

实际模型链：

1. 自主查询 bbox x=-72..0 / z=24..48，resolution=4，返回 133 格点、240 连接。
2. 以 range=4 预览真实路径，可达。
3. range=4 导航成功，但新位置距用户目标中心约 4.27 格，仍在验收范围外。
4. 模型自主识别差距，以 range=3 再次预览。
5. 再导航产生部分位移，动作级到点检查返回 `GOAL_NOT_REACHED`。
6. 模型根据新观察请求 verify_goal；最终位置 (-61.36415457629226,93,34.50399903858037)，距原目标水平中心 3.6356 格，独立世界证据与服务端 RCON 一致，验收通过。

程序没有把动作失败改为成功；用户目标的最终成立由世界事实判定。本轮没有调用 route_plan/edit，也没有覆盖复杂障碍重新规划。

## 成功轮的量化对照

| 指标 | 首轮基线 | 本次成功轮 |
|---|---:|---:|
| 目标有效时长 | 115.425 秒 | 75.697 秒 |
| 模型决策 | 5 | 6 |
| 导航尝试 | 1 | 2（1 次动作失败） |
| 输入 token | 84,216 | 51,205 |
| 输出 token | 10,647 | 5,476 |
| 总 token | 94,863 | 56,681 |
| 最终水平距离 | 1.5555 格 | 3.6356 格 |
| 用户目标验收 | 通过 | 通过 |

成功轮的总 token 少 **40.25%**，时长少 **34.42%**。这是单次前后观察，不是可靠性或因果性性能结论：模型选择、实际路线和时间/天气不同；本次测试把单响应上限从 8192 调至 16384、模型请求超时从 90 秒调至 120 秒，仍保持 6 分钟 / 24 决策 / 120,000 累计已知 token 总预算。成功轮最大单次输出 1330 token、最慢模型响应 11.648 秒，未触及旧输出/超时上限。

第一轮失败也保留并计入测试过程，未拿它与成功基线混算节省比例；无已核实价格或完整失败请求用量，不估算金额。

## 回归与构件

- **45 个离线 smoke 文件全部通过**，日志在 [最终回归目录](../../run/evidence/optimization-smoke-verified-20261108/)。覆盖工具反馈、表/ID 还原、Gateway 裁剪、失败后的模型再决定、截断输出计量、取消/预算、生产 Host 与展示投影。
- Java `stateSmoke build --offline` 通过，既有死亡/复活、维度隔离、旧目标事件排除等检查保留；额外读取本轮真实 projection-snapshot 回放。
- 全量回归还发现 Socket.IO 随机 ID 可能以 `_` 或 `-` 开头，不符合领域 ID 格式。网络适配器现用 `socket:<opaque-id>`，保留原后缀；补了确定性前缀用例和有截止时间的握手诊断。没有放宽领域校验。
- [观察端构件](../../client/observatory/build/libs/mct-observatory-client-0.1.0.jar) 已构建并部署至已停止的专用测试客户端。旧构件备份在 `%TEMP%/mct-observatory-optimization-20261108/`，没有放到工作区根目录。

## 原始证据与复现入口

- [完整结构化事件](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/autonomy-1794128840664.jsonl)
- [原始运行摘要](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/summary.json)
- [对照指标、响应时间与失败记录](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/optimization-comparison.json)
- [实际投影快照](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/projection-snapshot.json)
- [服务端日志](../../run/evidence/run_llm-navigation-2026-11-08T09-07-15-535Z/server.log)
- [真实有界入口](../../tools/mct-rewrite/real-autonomous-navigation.mjs)、[可重复的对照计算](../../tools/mct-rewrite/analyze-navigation-optimization.mjs)、[只读条件取景](../../tools/mct-rewrite/watch-observatory-preview.mjs)

世界与客户端生命周期沿用 [mc-pilot](C:/Users/30483/.dsh/skills/mc-pilot/SKILL.md) 的现有项目实例管理流程。当前没有遗留本轮服务器、观察客户端或模型宿主；存档和证据保留。长距离、复杂障碍改线、多人协作和跨夜生存仍待后续独立验收。
