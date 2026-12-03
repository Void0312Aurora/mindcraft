# 合成能力：模型选配方、运行时核实条件

## 本轮结果与范围

沿用[放置能力的分工](LLM-PLACEMENT-FEEDBACK-20261108.md)，把材料、配方和工作台条件变成可查询事实；由 LLM 明确选择 recipeId 和合成次数，并根据失败决定下一步。程序不选第一个可用配方，也不自动采集材料、找工作台、移动或补做。

本轮完成查询/驱动边界和有界真实 LLM 探针，尚未把所有资源行为接成通用自主生存循环。导航长程、复杂地形和超时恢复的稳定性缺口仍保留，见[项目状态](README.md)。

## 实现

- [crafting-inspection.js](../../src/mct/adapters/minecraft/crafting-inspection.js) 查询配方目录，包括材料不足或需要工作台的配方。每页最多 32 项，提供 totalRecipes/nextOffset/truncated，模型可以自主翻页。目录不是 recipesFor 的“当前可做子集”。
- recipeId 是配方结构内容哈希，不是列表下标。执行时重新解析当前目录并精确匹配；配方消失时报告 RECIPE_NOT_FOUND，没有替代选择。
- crafts 是配方重复次数，count/amount 仅作为兼容别名；一次木棍配方通常产出 4 根。零数、负数、小数、字符串和冲突别名均返回参数错误，不取整、不夹到 1。单次请求最多 64 次重复。
- 只读事实包括逐项所需/可用/缺少材料、每次产量/总产量、预计净变化、维度和显式 craftingTablePosition 的真实方块与距离。未给台仍列出需要台的配方，并标明条件缺口；即使是手工配方，显式给出的台也必须有效。没有自动查找、移动或放置工作台。台距离约束为 4.5 格，默认眼高假设明确标注。
- [WorldAdapter](../../src/mct/adapters/minecraft/mineflayer-world-adapter.js) 暴露 previewCrafting(request) 和 observe({scope:'crafting',item,...})，后者发布 crafting_preview Observation。[Facade](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js) 的 observe 也支持该 scope。
- 执行要求显式 recipeId。每次调用 SDK 之前重新检查剩余材料、配方、台与维度；逐次调用 bot.craft(recipe,1,table)，不把整个批次数交给 SDK 内部循环。每次返回后比较消耗和产物的本地库存净变化，成功标签为 local_inventory_delta，taskVerified 始终为 false。

查询示例：

    world.observe({ scope: 'crafting', item: 'stick', crafts: 1 });

执行示例（recipeId 必须来自本次目录）：

    facade.craft({ item: 'stick', recipeId: chosenRecipeId, crafts: 1 });

## 真实 SDK 差异与取消边界

独立只读审查与本地源码交叉核对揭示了几项接口细节，均已纳入实现和测试：

1. 无序配方的 ingredients.count 在 SDK 中为 -1，不能据此判断成非法配方。材料毛消耗按实际输入槽位统计，重复原料累加。
2. SDK Recipe.find 的 metadata 过滤存在字段判断问题。适配器独立核验输出 metadata；null 目录通配与某个确定变体不是同一事实，未证实的变体不替换。
3. 当前 [prismarine-recipe](../../node_modules/prismarine-recipe/lib/recipe.js) 处理 outShape 时读取了 inShape，可能算错返还容器的 delta。因此毛消耗和净变化直接从输入槽、无序原料、返还槽及结果推导，保留 sdkDeltaConsistent 供核对。离线使用真实 1.12 蛋糕配方验证奶桶消耗及空桶返还；这不等于实跑了 1.12 服务器。
4. [Mineflayer craft](../../node_modules/mineflayer/lib/plugins/craft.js) 没有原子取消接口。取消时不主动关闭其正在点击的窗口，防止后续点击落到背包。最多已进入 SDK 的一次调用仍可能改变库存，不承诺回滚。
5. [crafting-session.js](../../src/mct/adapters/minecraft/crafting-session.js) 按 bot 共享 SDK 执行锁及身体动作登记。外层 Action 取消/超时、Facade dispose 或切换 Facade 后，原调用排空前仍拦截新的身体动作；观察和纯等待可用。反方向上，其他 Facade 的身体动作仍在运行或排空时，也阻止新合成。
6. SDK 若先改变库存再抛错，失败反馈保留 attemptedCrafts、confirmedCrafts、已确认步骤及失败尝试的库存变化和 effectStatus。零次确认不等于零次材料变化；retryRequiresFreshObservation 提醒后续决策先补查，程序不补做。

配方行中的错误仅保留简洁字段，材料数字放在同层 ingredients、工作台事实放在 workstation，避免重复嵌套后被现有上下文深度限制裁剪。执行失败的顶层错误保留完整详情和 inspection；探针把 crafting 报告放在决策上下文根字段。没有扩大模型上下文预算来掩盖字段丢失。

## 验证

新增 [crafting-feedback-smoke.mjs](../../tools/mct-rewrite/crafting-feedback-smoke.mjs)，命令为 npm run mct:rewrite:crafting-feedback。28 个场景包含：

- 原料不足的替代配方仍可见；显式选方、目录重排、过期 ID、分页与数量语义。
- 真实无序配方、重复原料、metadata 变体、返还容器的 SDK delta 差异。
- 无台、未知/错误/超距台、显式台不忽略、批次间台丢失、材料变化和维度变化。
- 回调无变化、只增产物不扣原料、SDK 部分变更后抛错的准确反馈。
- 取消/超时/dispose 后迟到 resolve/reject、跨 Facade 双向动作互斥，确认不会启动下一次合成。
- 默认上下文深度保留材料事实，以及模拟 provider 根据真实结构化错误自行改选配方。

**最终全部 48 个 MCT 离线 smoke 文件通过**，日志位于[最终回归目录](../../run/evidence/crafting-feedback-final-20261108/)。模拟 provider 仅证明控制链，不代替真实模型测试。

旧 [短合成样例](../../config/mct-mvp/new-runtime-short-craft.json) 已补上针对 Minecraft 1.20.1、oak_log 到 oak_planks 的明确配方 ID；这是固定静态测试样例。真实模型总是查询当前目录后选择，未沿用该固定 ID。

## 真实 DeepSeek + Minecraft 1.20.1

使用 [mc-pilot](C:/Users/30483/.dsh/skills/mc-pilot/SKILL.md) 核对 CLI、schema、项目和既有专用服务器状态。运行[真实合成探针](../../tools/mct-rewrite/real-crafting-feedback.mjs)，只清理本探针角色的库存并给 2 个 birch_planks，不预先给模型配方 ID，不改地形或导航行为。

[2026-11-08 20:00 的完整证据](../../run/evidence/run_crafting-feedback-2026-11-08T12-00-06-612Z/summary.json)记录：

1. 模型主动 query_crafting(item=stick,crafts=1)。目录含 12 个配方；第一个 oak_planks 配方材料不足，白桦配方可行。
2. 模型选择 recipe:be05f8ce09c195ebf0f1cfae，明确 crafts=1；实际消耗 2 块白桦木板，产出 4 根木棍。
3. 模型主动 verify，没有把 taskVerified=false 的动作结果当任务完成。
4. 客户端新库存为 stick=4、birch_planks=0；独立 RCON 对服务器玩家 NBT 条件检测返回 Test passed，原始 NBT 仅有 Count:4b 的 stick 栈。

共 **3 次模型决策、1 次查询、1 次合成，10,351 token**；生命和饥饿均为 20。该轮约 17.9 秒，包含探针启动及收尾，不含专用服务器启动时间。没有据单轮数据宣称性能或长期稳定性提升。

probe 的 verified=true 是独立测试结论；生产 Task 未自动标记 verified。Mineflayer 存在本地预测库存，本地 delta 标签不声称服务器权威确认。

## 真实工作台追加验证

[2026-11-08 20:30 的完整证据](../../run/evidence/run_crafting-workbench-feedback-2026-11-08T12-30-20-694Z/summary.json)补齐了 3×3 工作台路径。运行同一[真实合成探针](../../tools/mct-rewrite/real-crafting-feedback.mjs)，设置环境变量 MCT_CRAFTING_MODE=workbench；夹具仅在已独立确认为 air 的 (-5,100,34) 用 setblock keep 放置工作台，给本测试角色 3 块白桦木板与 2 根木棍。

1. 模型主动 query_crafting(item=wooden_pickaxe,crafts=1)，显式指定 craftingTablePosition。
2. 在目录中选择白桦配方 recipe:9699c99291c3078f55b35155，crafts=1；没有使用脚本选择第一项或写死手工配方。
3. 实际 windowOpen 记录 type=minecraft:crafting、inventoryStart=10，证明打开的是工作台 3×3 窗口；并非仅按目录 requiresTable 标记推断。
4. 消耗 3 块白桦木板和 2 根木棍，产出 1 把 wooden_pickaxe。模型再主动 verify；新库存、RCON 对产物和材料缺失的 NBT 条件、台仍存在的服务器检查一致，均 Test passed。

共 **3 次决策、1 次查询、1 次合成、11,877 token**；生命/饥饿均 20。probe 的 verified=true 来自独立测试判定，动作本身仍 taskVerified=false。

已清掉本角色产物并停止 Host/bot，且只删除本探针先前在 air 格创建的工作台；既有地形保留。服务器在后续[采集验证](LLM-COLLECTION-FEEDBACK-20261108.md)完成后也已优雅关闭。新一阶段的[最终回归](../../run/evidence/collection-feedback-final-20261108/regression-summary.json)中全部 49 个离线 smoke 文件通过，包含原合成 28 场景。

## 清理与剩余边界

已清掉本探针产出的 4 根木棍、停止 Host/bot，并优雅关闭本轮启动的专用服务器 PID 41524，状态确认为 running=false；没有启动或关闭其他图形客户端。

目前真实覆盖 2×2 手工与 3×3 工作台合成。满背包/丢落、其他自定义服务器规则、修理品 NBT/品质和多 Agent 资源协作尚待真实验证；配方查询不承诺库存容量或特殊服务器规则一定允许执行。

工作台实测与[明确目标的采集接口](LLM-COLLECTION-FEEDBACK-20261108.md)现已完成；下一步将这些原语接入统一资源任务循环，串联旅行补给与营地任务。导航超时后恢复继续单列为稳定性工作。
