# 放置能力：沿用 LLM 决策、事实查询与独立验收

## 当前状态

导航的短程闭环已跑通，但不能据此宣布稳定。2026-11-08 18:15（北京时间）的最新导航实跑在 ACTION_TIMEOUT 后连续出现 CAPABILITY_FAILED，最后由模型报告 blocked；复杂障碍、长程、多 Agent 和超时后的动作恢复仍待验证。证据见[该轮摘要](../../run/evidence/run_llm-navigation-2026-11-08T10-15-13-618Z/summary.json)。本轮不把导航标为完成产品，也没有添加脚本选路或恢复策略。

本轮将同一分工推进到旅行补给和营地建设所需的**放置能力**：LLM 选择目标、请求信息、处理失败和请求验收；Runtime 查询世界事实、校验参数、执行原子动作和保留证据。合成、采集、战斗及完整营地规划仍是后续独立工作。

## 已实现

- [placement-inspection.js](../../src/mct/adapters/minecraft/placement-inspection.js)：只读、最多 7 次方块读取，返回目标是否加载/被占用、库存数量、6 个相邻支撑面的实际方块和距离、可用参考面、维度以及结构化失败。只接受明确的整数方块坐标，不做地表高度猜测或坐标取整。
- 已知注册表碰撞形状与实体宽高可用时，检查 TARGET_INTERSECTS_SELF；未知形状保留 selfCollision=null，不把未知当成无碰撞。使用真实 registry.blockCollisionShapes，状态对应不同形状时保持未知。
- 非空气目标（包括碰撞盒为空的既有对象）也拒绝替换；没有自动挖掘、寻找替代目的地或移动。调用者可显式给 referencePosition。未给参考面时，驱动仅按固定顺序选一个已观察到、在约束距离内的合法点击面。
- [MineflayerWorldAdapter](../../src/mct/adapters/minecraft/mineflayer-world-adapter.js) 支持 previewPlacement(request) 和 observe({scope:'placement',block,target,...})；后者产生 placement_preview Observation。Facade 的 observe(scope=placement) 同样可查询。
- [MineflayerCapabilityFacade.place](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js)：执行前预检，装备完成后再次检查目标、库存、参考面、距离和维度；取消/超时后迟到的装备结果不再触发放置。
- 放置回调返回后，重新读取指定坐标和维度。没有观察到请求的方块时返回 PLACEMENT_NOT_CONFIRMED；成功结果明确 taskVerified=false。任务完成仍需独立验收。
- [RealCapabilityDrivers](../../src/mct/adapters/minecraft/real-capability-drivers.js) 和 [ActionExecutor](../../src/mct/adapters/minecraft/action-executor.js) 保留 code/message/field/received/allowed/details/inspection，修复包装 Error 后丢失不可枚举 message 或丢掉详情的问题。能力失败事实能进入下一轮模型判断。

### 查询示例

```js
world.observe({
  scope: 'placement',
  block: 'stone',
  target: { x: -5, y: 100, z: 34 },
  // referencePosition: { x: -5, y: 99, z: 34 }
});
```

默认放置距离约束为 4.5 格，从角色眼部到支撑面中心计算；实体未报告 eyeHeight 时会明确标注 nominal_player_default=1.62。该约束是执行预算，不是脚本对位置的战略选择。预检 ready 仅表示这些已观察到的前置条件满足，不保证服务器接受，也不代替任务验收。其他实体、射线遮挡、特殊交互方块、复杂多状态放置与模组规则仍可能导致执行失败。

## 离线验证

新增 [placement-feedback-smoke.mjs](../../tools/mct-rewrite/placement-feedback-smoke.mjs)，命令为 npm run mct:rewrite:placement-feedback。19 个场景覆盖：只读/预算、占用、未知区块、材料缺失/库存未知、无支撑/支撑未知、距离、显式参考面、非法参数不取整、预检后世界变化、装备期间世界或维度变化、取消/超时后的迟到结果、回调无真实方块变化、动作确认不等于 Task 验收、自身碰撞与未知形状，以及模拟 provider 根据原始错误自行改目标。

**最终 47 个 MCT 离线 smoke 文件全部通过**，日志保留于 [最终回归目录](../../run/evidence/placement-feedback-final-20261108/)。模拟 provider 只验证控制链和反馈，不作为真实模型能力证明。

## 真实 DeepSeek + Minecraft 验证

通过 [mc-pilot](C:/Users/30483/.dsh/skills/mc-pilot/SKILL.md) 核对既有专用服务器；使用真实 Mineflayer 客户端、真实 DeepSeek 和生产 bootstrap/driver。测试只在开始前固定本探针角色的位置并给 2 个 stone；不清空地形、不预设动作答案。提供固定候选坐标的只读事实，由模型选择位置。期间没有修改导航策略。

### 三次探针结果均保留

1. [19:01 首轮](../../run/evidence/run_placement-feedback-2026-11-08T11-01-46-324Z/summary.json)：预检遗漏自身碰撞，服务器没有确认第一次放置，500ms blockUpdate 超时详情传回模型；模型自行改位置并实际放置成功，但独立验收前触及探针 token 上限。进程输出累计 30,867 token；旧摘要只保存了前两次已分派响应，不能把摘要中的局部用量当完整账单。已补自身碰撞检查和预算前响应计量。
2. [19:06 第二轮](../../run/evidence/run_placement-feedback-2026-11-08T11-06-42-993Z/summary.json)：模型直接选中非碰撞空格，一次放置成功，然后请求 verify。探针使用聊天广播作为 RCON 响应判断，实际没有可匹配的反馈文本；模型如实 report_blocked，未虚报完成。已核对真实服务器和 RCON 原始返回，把验收命令改为明确返回 Test passed/Test failed 的 execute if block。此轮 9,543 token，失败属于验收探针。
3. [19:09 最终轮](../../run/evidence/run_placement-feedback-2026-11-08T11-09-08-333Z/summary.json)：**2 次模型决策、1 次放置、5,596 token，独立验收通过**。LLM 自行选择 (-5,100,34)，下一次决策为 verify；重新读取为 stone，RCON 原始反馈为 Test passed，生命/饥饿均为 20。

最终轮只证明这一项短程放置闭环。probe 的 verified=true 是独立测试结论；放置驱动本身继续返回 taskVerified=false，没有伪造生产 Task verified 事件。

新增的 [真实探针](../../tools/mct-rewrite/real-placement-feedback.mjs) 明确限制候选范围、最大决策数、模型/动作预算，使用既有 Belief 摘要和紧凑观察，完整预检和动作证据单独留在摘要中。模型可以主动查询完整 placement 观察。这里的预算和候选集是测试边界，不是通用资源 Agent 的策略。

## 清理与下一步

探针只在原目标确实为已观察到的空气、且当前位置仍为本次 stone 时恢复该测试方块。每轮 Host/bot 已停止；本轮启动的专用服务器已关闭，原有其他世界与客户端未触碰。

接下来优先把此模式推广到合成：只读配方/材料/工作台事实、明确配方选择、消耗前复核、真实库存变化与独立任务验收，避免程序直接挑第一个配方。之后再串联采集、补给与营地建设，最后扩大到多 Agent 长程旅行。导航超时后恢复仍作为独立稳定性缺口保留，不因放置闭环通过而关闭。
