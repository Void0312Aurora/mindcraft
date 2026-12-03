# 采集与挖掘：模型明确选目标、工具和验收条件

## 结果与范围

延续[放置](LLM-PLACEMENT-FEEDBACK-20261108.md)和[合成](LLM-CRAFTING-FEEDBACK-20261108.md)的分工，新增单目标只读查询、明确工具的单块执行、分层拾取反馈。LLM 选择信息需求、目标坐标、工具及失败后的下一步；程序核对事实和预算，不用 collectblock 插件替代判断。

真实 Minecraft 1.20.1 + DeepSeek 的成功轮完成：模型查询 → 选定工具槽与石头 → 一次采集 → 主动请求独立服务器验收。3 次决策、1 次查询、1 次动作、7,822 token。包含启动和收尾约 22.8 秒；单次动作约 1.67 秒。仅是一轮有界原语验证，不据此宣称通用自主补给或导航稳定。

## 查询与执行接口

- [collection-inspection.js](../../src/mct/adapters/minecraft/collection-inspection.js) 的 inspectCollection/resolveCollectionRequest 仅读取指定整数 target；没有找最近方块、选最佳工具或导航。每页最多 16 项工具事实，支持 toolOffset/maxTools/nextToolOffset。裸手也是独立事实候选，并非默认替代选择。
- [WorldAdapter](../../src/mct/adapters/minecraft/mineflayer-world-adapter.js) 暴露 previewCollection(request) 及 observe({scope:'collection',target,...})，发布 collection_preview Observation。[Facade](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js) 的同 scope 也可读。
- 查询内容包括 loaded、方块 name/stateId/diggable、维度、眼距、可见性、静态掉落候选、工具槽与内容指纹、canHarvest、digTime 估计、当前窗口与光标物品、空快捷栏索引和身体动作占用。
- collect 和 dig 都要求明确整数坐标、预期 block，以及 tool（hand/held/无歧义名称）或 toolSlot。每动作只处理一块；count/amount 若给出只接受整数 1，不取整、不夹值。缺坐标、过距、遮挡、未加载、目标变化、工具歧义均返回结构化错误。
- collect 额外要求 pickup.item/minCount，拾取等待 0–2000ms。它要求工具能采收，且观察到所选物品的关联拾取；dig 只要求可破坏，不承诺掉落或入包。两者动作结果 taskVerified 均为 false。
- bot.digTime 的水中计算在当前 SDK 硬编码 false；查询把时间标为 estimate。静态 drops 不保证数量、丝触/时运结果或特殊服务器规则；canHarvest 与可破坏也不等价。单次估计挖掘时间上限 20 秒，外层动作预算另行约束。

查询示例：

    world.observe({ scope: 'collection', target: { x, y, z } });

由模型选择查询中已观察到的工具槽，然后执行：

    facade.collect({ target: { x, y, z }, block: 'stone', toolSlot: chosenSlot,
        pickup: { item: 'cobblestone', minCount: 1 }, pickupWaitMs: 2000 });

只破坏、不声称采集：

    facade.dig({ target: { x, y, z }, block: 'stone', tool: 'held' });

## 执行与取消边界

1. 每次执行使用新读取的 Block，装备所选工具后复核目标、维度、距离、可见性、窗口、工具内容，再单独 await lookAt；完成朝向后再次核实并检查取消，最后调用 bot.dig(block,'ignore')。不把普通输入对象当成 SDK Block。
2. 真实 digging.js 会先 await lookAt，之后才安装有效 stopDigging；直接调用并只取消一次会留下 late start 窗口。拆分朝向后，look 阶段取消不会进入 dig；已经进入 SDK 的调用仍可能产生迟到变化，不承诺回滚。
3. 共享身体动作锁保留到原 Promise 排空，不随外层取消/超时就释放；跨 Facade 的新移动、放置、合成、挖掘等动作在此期间被拦截。观察、stop 与纯等待仍可用。超时/取消反馈注明 phase、sdkDigInvoked 和 requiresFreshObservation。
4. 旧 collectblock 会自动选择近目标、导航、equipForBlock、追掉落、找箱子清包及修改 movements；新实现完全不调用这些方法。失败后交回模型，不追物、不换目标、不补做第二块。
5. SDK 的 unequip('hand') 在背包满时可能 tossStack。新接口不调用它：手持物存在时，徒手选择必须附上模型明确选的、观察为空的 handSlot（0–8），通过 setQuickBarSlot 切换；满快捷栏返回 HAND_UNEQUIP_NO_SPACE，不自动丢物或整理。
6. 工具指纹包含 type/metadata/NBT 与现代 components/componentMap/removedComponents；Map 排序序列化并处理 BigInt，装备换槽后仍比较内容。相同内容指纹不是物理实例唯一标识。真实 1.20.5 Item.fromNotch 的组件差异只做了离线检验，不代表实跑过该版本服务器。

## 三层结果分开

[collection-pickup.js](../../src/mct/adapters/minecraft/collection-pickup.js) 分别记录：本地目标变空、附近新掉落实体、本角色 playerCollect 与库存增量。成功标签 local_break_with_correlated_pickup 仍是本地关联证据，不是服务器权威判定或精确掉落因果证明。

- dig SDK 会本地预测空气并 resolve；因此仅变空最多报告 local_break_observed。
- entityGone 不作为本人拾取证据，他人拾取也不成立。只有附近新 drop + 本 bot playerCollect + 指定物品库存增量同时达到 minCount 才确认本地拾取。
- 记录开始时已有的实体 ID 并排除，避免旧物品合堆/metadata 更新触发 itemDrop 后被当成本次新掉落；按 entityId 去重计数。合堆到旧实体或缺事件时保守地保持未确认。
- 拾取等待超时返回 PICKUP_NOT_CONFIRMED，保留方块是否移除及 drop/pickup/库存事实；不把零确认误报为世界没有变化。随后由模型补查或请求独立验收。
- 旁边其他来源刚生成的同类掉落仍存在因果歧义。生产 Task 不自动 verified；独立世界验收另行进行。

## 离线验证

[collection-feedback-smoke.mjs](../../tools/mct-rewrite/collection-feedback-smoke.mjs)，运行 npm run mct:rewrite:collection-feedback，共 32 个场景通过。包含：

- 只读查询、工具备选可见、显式坐标/方块/工具、单块数量、分页事实及默认上下文保留。
- 未加载/方块或 state 改变/维度/过距/遮挡/不可挖，装备或朝向期间目标变化、错误工具内容、裸手能破坏但不采收。
- look 阶段取消/超时无 late dig；SDK 已进入时取消/超时的迟到 reject/resolve、跨 Facade 排空互斥与恢复。
- 回调无世界变化、本地空气无掉落、他人拾取、有 self 事件但无库存、延迟库存、旧实体 metadata 更新和重复事件。
- 满快捷栏不丢工具、明确空手槽、真实现代组件工具差异、WINDOW_BUSY/CURSOR_BUSY。
- RealCapabilityDrivers/ActionExecutor 注册 dig、保留错误事实，以及模拟 provider 依据错误自主改工具。

[最终回归汇总](../../run/evidence/collection-feedback-final-20261108/regression-summary.json)确认全部 49 个 MCT 离线 smoke 文件通过。重跑入口为 [run-resource-final-regression.mjs](../../tools/mct-rewrite/run-resource-final-regression.mjs)，不启动 Minecraft 或模型。

旧[静态短采集样例](../../config/mct-mvp/new-runtime-short-collect.json)已同步明确目标/工具/产物条件，移除只检查 position 的占位 Task 验收。它要求另行准备固定夹具，既不自动改地形，也不代表真实 LLM 自主查询。

## 真实测试：失败也保留

使用 [mc-pilot](C:/Users/30483/.dsh/skills/mc-pilot/SKILL.md) 核对 CLI/schema/info 和专用服务器；[真实探针](../../tools/mct-rewrite/real-collection-feedback.mjs)限定 6 次决策、150 秒、24,000 token、单次动作 10 秒。模型接口返回的 usage 全量记入 summary。

1. [首轮证据](../../run/evidence/run_collection-feedback-2026-11-08T13-08-24-241Z/summary.json)：21:08，模型纠正 operation=mine 参数后，读取到 BLOCK_OBSTRUCTED，主动 report_blocked。3 次决策、2 次查询、0 次动作、8,846 token。该轮不是成功采集。
2. [只读现场检查](../../run/evidence/resource-fixture-inspection-20261108/summary.json)确认射线先命中 (-6,101,34) 的 spruce_leaves。保留地形和生产可见性检查；将测试石头改到已确认 air 且无遮挡的 (-6,102,35)，原目标格已按夹具清理。坐标调整是测试准备，不是执行器自动选新目标。
3. [第二轮完整证据](../../run/evidence/run_collection-feedback-2026-11-08T13-16-56-403Z/summary.json)：21:16:56–21:17:19，模型先 query_collection(target,toolSlot=36,operation=collect)，再选 stone、槽 36、pickup=cobblestone/minCount=1，最后 verify。3 次决策、1 次查询、1 次动作、7,822 token。
4. 客户端记录新实体 51 的圆石掉落、本角色 49 的 playerCollect、库存从 0 到 1；动作约 1.67 秒。RCON 同时断言目标为空气、角色 NBT 中有 Count:1b 圆石，返回 Test passed, count: 1；原始 NBT 还保留木镐 Damage:1。生命/饥饿均 20。

## 清理与下一步

成功探针已清掉本角色的木镐和圆石（2 件物品）、停止 Host/bot；原夹具格为空，未改动原有地形。首轮及只读检查角色均已退出。恢复任务后按已记录 PID 核实所有权，优雅停止本轮服务器 PID 38948，状态 running=false；[最终清理证据](../../run/evidence/collection-feedback-final-20261108/cleanup-status.json)。没有结束其他图形客户端，也未删除世界或证据。

本轮同时完成[真实 3×3 工作台合成](LLM-CRAFTING-FEEDBACK-20261108.md#真实工作台追加验证)：查询、显式配方、窗口事件、材料消耗和产物服务器 NBT 一致。

下一阶段将这些原语接入统一资源任务循环：模型决定观察/查询、工具与目标、必要移动及失败后的补查；通用库存/方块目标验收独立进入 Task，而非把动作成功直接提升为任务完成。远处掉落拾取、连续材料计划、丝触/时运、特殊保护规则、多 Agent 资源协作仍需进一步实现和实跑；导航超时恢复与长程稳定性继续单列。
