# LLM 自主资源任务循环

本实现把生产 Runtime 中的观察、局部路径预览、单目标动作和 Task 验收串为一个通用 LLM 循环。它不展开资源依赖、不指定材料地点、不挑选工具、不选择工作台位置，也不自动追逐掉落物。

## 决策与执行边界

- **模型决定**：信息需求、查询范围、资源数量与地点、清障、站位与路线、工具、配方 ID、制作顺序、失败后的调整，以及何时申请验收。
- **程序提供**：有界事实查询、真实 Pathfinder 预览、输入与状态复核、动作互斥/取消、硬预算、事件记录及独立世界验收。
- **SDK 局部搜索**：Pathfinder 仅落实模型已选的导航目标；生产策略关闭挖掘、隐式搭桥和单柱搭高。它不承担资源选择或任务分解。
- **独立验收**：模型报告、SDK 成功、本地背包变化都不是生产 Task 完成条件；验收回调和 WorldEvidence 通过后才提交 Task verification。

## 接口

`src/mct/runtime/autonomous-task.js` 导出 `AutonomousTaskLoop`。调用方注入已启动的 `ProductionBootstrap`、独立 `verifyGoal`、事件接收器和预算，执行 `loop.run({objective, ...高层目标字段})`。当前常规 `npm start` 仍以自主导航入口为主；资源任务的真实入口是独立探针，而不是宣称默认入口已支持所有任务类型。

工具包括：`observe`、`query_resources`、`query_sight`、`query_collection`、`query_crafting`、`query_placement`、`terrain_query`、`route_preview`、`navigate`、`collect`、`dig`、`craft`、`place`、`wait`、`verify_goal`、`report_blocked`、`stop`。

### 资源发现

`resource-inspection.js` 只读取已加载世界。默认水平半径 6、垂直偏移 -3..4，恰好 1352 个 blockAt 调用；硬上限 8192 格、单页 64 项。超界返回参数错误，不悄悄缩小查询。支持精确名称数组或单个字面子串 `nameIncludes:string`，不能将其误写成数组。

方块按 x/y/z 固定坐标序分页，不按“最近/最好”排序；未知、未加载、空气、可见性三态及覆盖范围分开记录。实时 `dropEntities` 来自已加载实体，给出名称、数量与位置，但不宣称其属于某次挖掘，也不触发移动。

### 显式视线查询

`block-sight-inspection.js` 从观测眼位向调用者指定的整数方块中心调用一次真实 `world.raycast`，返回 firstHit、交点、距离及射程事实。它不选清障目标，不移除障碍，也不替换现有 `canSeeBlock` 执行门禁。无命中不等价于已加载且视线畅通。

### 上下文

每轮读取 self；最后一份详细查询按类型放在 context 根部，显式 observe 的 Observation 数组另放顶层 `requestedObservations`，避免深层坐标被 Gateway 默认 depth=6 裁剪。`requestedObservationMeta` 保留 scope/时间，完整查询仍写入事件文件。模型自己的 note 原样保留（4096 字符上限），历史有界；不使用脚本摘要代写模型计划。

查询事实可能在执行前变化，本地背包也可能随服务端同步而修正。动作必须重新核验；`TARGET_CHANGED`、`HAND_SLOT_REQUIRED`、`PICKUP_NOT_CONFIRMED`、`CRAFT_NOT_CONFIRMED` 都返回模型，而不是脚本换目标或重试。

## 离线测试

```powershell
npm run mct:rewrite:resources
npm run mct:rewrite:task
npm run mct:rewrite:task-context
npm run mct:rewrite:movement-policy
npm run mct:rewrite:stone-regression
```

资源查询 24 场景、基础任务 8 场景、上下文/取消回归 6 场景、移动策略 7 场景、视线查询 16 场景均有独立 smoke。上下文测试经过真实 Bootstrap、WorldAdapter 和默认 Gateway；移动测试使用真实 Mineflayer plugin loader/Pathfinder/Movements；视线测试使用真实 Prismarine World 射线。它们是离线验证，不冒充真实模型或 Minecraft 实跑。

## 真实五件套探针

```powershell
.\tools\mct-mvp\mct.ps1 server start ordinary-survival-1.20.1 --eula
npm run mct:real-stone-set
```

需要本地模型配置、密钥和专用服务器的 RCON 配置。探针使用真实 DeepSeek、Mineflayer 和 vanilla 1.20.1。仅给出五种成品与数量，不发原料/工具、不放资源块、不传送到材料坐标、不提供生产依赖或配方 ID。普通存档可能保留此前测试的地形变化；空背包不等于全新世界种子。

本轮是 **和平难度的生存资源规划基线**：设置白天，关闭自动进食，不涵盖战斗/饥饿压力。预算为 160 次决策、20 分钟、120 万累计 token、单次模型输出 8192 token；预算是硬上限，不是完成承诺。`setup.json`、`events.jsonl` 和最终 `summary.json` 写到各自 `run/evidence/run_stone-set-*` 目录。

验收交叉检查：初始本地/服务端空背包、五项服务端 `minecraft.crafted` 增量、同时持有五件物品、生命与耐久；生产 Task 另由 WorldEvidence 提交。最终实跑结果及验收局限以该轮证据和专项报告为准。

## 已修复的生产时序问题

Mineflayer 在 `inject_allowed` 前只排队 `loadPlugin`。原来紧接 Pathfinder 注册就检查 `bot.pathfinder`，可能跳过整段策略而实际使用 SDK 默认挖掘/搭桥。现在将 `mctMovementPolicy` 作为排在 Pathfinder 后的具名插件注入，覆盖 queued/loaded 两种时序；缺依赖明确失败。探针同时核对 `bot.pathfinder.movements === bot.mctMovements` 和实际 flags，不只检查 marker。

## 当前边界

- 结构化世界事实，而非连续视觉/VLM 感知；观察客户端截图用于过程辅证，不自动进入模型。
- 短程导航存在成功和失败事实；资源任务成功也不证明长程、多 Agent 或一般生存稳定。
- 每次采集只有一个显式方块，拾取追踪是局部相关证据，不是严格因果证明。
- 模型服务错误、预算耗尽或硬阻塞会终止本轮，不生成脚本替代计划。
- 同次运行取消有回归；进程被外部关闭后的完整资源任务恢复尚未实现。长测试应使用托管后台任务，而非随轮次关闭的交互终端。
