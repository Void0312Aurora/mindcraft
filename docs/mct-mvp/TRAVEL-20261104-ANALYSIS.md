# travel-800-20261104：最新实跑复盘与当前修复状态

记录时间：2026-11-04（北京时间）。本报告以原始事件为准，运行期间没有重启付费模型测试。

## 1. 运行身份与结论

- run：`travel-800-20261104-1013-navfix-1793787319886-d5ca1c53`
- 原始目录：`run/evidence/travel-800-20261104-1013-navfix-1793787319886-d5ca1c53/`
- 事件时间：2026-11-04 18:15:20–18:30:07（约 886.6 秒，14.8 分钟）
- `run.json`：`status=stopped`、`termination=time_limit`；不是完整 800 格成功运行
- 目标：`area(-800,32,12)`；三人最终没有全部进入半径 12
- 终止时位置/水平距离：
  - A：`(-737.5,83,34.36)`，约 62.5 格
  - B：`(-735.5,79,33.59)`，约 64.5 格
  - C：`(-739.5,86,38.67)`，约 60.9 格
- 终止时三人均已到达约 92% 的横向进度；没有死亡、进程重启或 `agent.killed`
- 夜晚：1 次 sunset、0 次 sunrise、0 次睡眠命令；因此没有完成“有效过夜”验收
- `latest-score.json` 与 `final-score-before-stop.json` 均为 `task_done=false`

**结论：** 本轮比上一轮更稳定地把三人推进到目标前约 60 格，死亡循环和 coding busy 风暴没有重现；但末段地形策略/导航搜索无法完成最终接近，计划也没有把“接近终点”转化为可执行的最终路线，因此仍未通过验收。

## 2. 与上一轮 800 格运行的对比

上一轮 `travel-20261101-14` 的记录在 `TRAVEL-20261101-14-ANALYSIS.md`：22 分钟提前终止，21 次死亡，A/B/C 最后距终点约 191/404/395 格，且出现 50 次同一 `//no response` 导致的 coding lint 错误。

本轮相对变化：

| 指标 | 11-01-14 | 11-04 最新实跑 |
|---|---:|---:|
| 运行时长 | 22.0 分钟 | 14.8 分钟 |
| 死亡 | 21 | 0 |
| agent killed / 重启 | 0 / 0 | 0 / 0 |
| 事件数 | 15,022 | 9,241 |
| model usage | 475 | 448 |
| 最终最小水平距离 | 约 191 | 约 60.8 |
| coding `//no response` 风暴 | 50 次 | 未出现 |
| navigation ended | 141（旧分析统计） | 138 |
| 最终 task_done | false | false |

两轮世界使用同一测试种子，不能当作独立随机样本；进度改善应归因于执行层修复与本轮行为，不能归因于世界更容易。

## 3. 本轮原始量化结果

由 `events.jsonl` 重新统计：

- 事件 9,241 条；`agent.position_sample` 976 条；`agent.state_snapshot` 2,572 条
- `navigation.path_update`：partial 1,504、success 239、timeout 19
- `navigation.ended`：reached 78、cancelled 39、failed 21
- `navigation.path_reset`：block_updated 112、goal_moved 62、stuck 51、goal_updated 5、chunk_loaded 1、dig_error 1
- recovery started 23，recovery failed 3；3 次失败均是 `Navigation cancelled.`，发生在早期恢复过程，不是末段统一失败的唯一原因
- `decision.command_held` 31 条：A 2、B 15、C 14
- `world.food_failed` 18 条；本轮饥饿/食物动作仍有大量无效尝试
- resource claims 79、release 66、denied 0；本轮没有证据表明资源租约拒绝是主因
- code.attempt 16 条：executing 5、finished 4、lint_error 4、stage_error 1、no_code 1、interrupted 1；没有上一轮的 50 次占位文本 busy/lint 风暴
- action.failed 139 条；其中 14 条是火把相关失败，内容为“Don't have any torch to place”，直接证据是缺少 torch，不是已证明的碰撞失败
- 三名 agent 的 runtime.memory 采样峰值约：RSS 384.7–399.5 MiB，JS heap 164.7–175.5 MiB；无 OOM、无 `heap out of memory`

### 末段位置变化

- A 在约 818.8 秒到 `x=-737.4` 后，动作结束在 `goToCoordinates`，随后没有继续接近终点。
- B 在约 804.5 秒到 `x=-739.5`，之后几轮路线搜索 timeout，末段又执行 recovery/attack，最终 `x=-735.3`。
- C 在约 814 秒到 `x=-739.6`，之后多次路线 timeout，最后停在 `mode:torch_placing`。

这说明三人并非全程原地卡死；A/B/C 都有显著实际移动，失败集中在最后一段复杂坡地/树木区域和后续动作调度。

## 4. 已确认的主要问题

### P1：surface 地形约束阻断了末段路线

末段 navigation 事件反复出现：

- B `seq=8256`、约 808.6 秒：area `(-770, null, 32)`，preview partial，执行 timeout
- B `seq=8432/8535/8661/8820/8973`：连续 surface route timeout
- A `seq=8555/8680` 等：surface route timeout
- C `seq=8663` 等：surface route timeout
- B `seq=8708`：surface `noPath`，目标 `(-740,75,38)`，当前约 y=86
- C `seq=8739`：surface `noPath`，目标 `(-740,74,39)`，当前约 y=87

这些事件的 `terrain_rejections` 大量为 `drop>3@...`。因此可以确认：**当前 surface 策略在末段把低于发起高度 3 格以上的候选节点排除，导致搜索没有可接受的终点接近路径。**

这证明的是地形策略与当前路线不匹配，不等于证明“地形物理上不可达”。本轮没有足够证据决定应把默认 `maxDrop` 全局放宽到 8/16；该临时放宽已撤回，避免破坏 `goToSurface` 的“不要下沉”语义。下一步应做带明确路线策略的短程实测：比较 `area + surface(maxDrop=3)`、`area + surface(maxDrop=8)`、显式 `terrain=none`，记录抵达率、落差和洞穴误入率。

### P1：patched pathfinder 放置状态机是独立的卡死风险

`node_modules/mineflayer-pathfinder/index.js` 的放置分支曾存在以下风险：

- equip/activate/place reject 或同步异常后可能遗留 `placing=true`
- lock 失败可能错误释放其他操作持有的锁
- `setBlockStateId(..., 1)` 在服务端确认前把目标格写成本地 stone，制造 phantom obstacle
- 旧操作的晚到回调可能清理新目标状态

当前已将状态机修复同步到 `patches/mineflayer-pathfinder+2.4.5.patch`：操作带 generation/owner 语义，busy 锁等待而不是重置他人操作，旧回调不能清理新操作，删除服务端确认前的固定 stateId 写入。

`node tools/mct-mvp/pathfinder-placement-smoke.mjs` 直接 VM 加载生产安装版 pathfinder，15 项全部通过，覆盖延迟 equip、equip/activate/place reject、同步 throw、锁竞争、取消、换 goal、晚回调、缺少 refBlock 和连续门操作。

**边界：** 这说明状态机回归已通过离线仿真，不等于已在真实 Minecraft 服务端验证放置拒绝与客户端区块同步。

### P2：计划层完成/会面仍依赖自报，未闭合到执行事实

本轮有 3 个计划、5 个投票结果；最终 `plan-3` 在约 858 秒通过 keep，会议时间延长。计划事件存在任务 done/arrived 自报，但没有把“最终路线在 surface 策略下连续 timeout”“三人实际仍距终点 60 格”自动转成新的可执行策略。

这不是计划工具完全失效：投票、认领、keep 都真实发生；缺口是任务完成条件仍以 agent 自报为主，且 route failure 后没有结构化的“当前路径不可行、需要换 terrain/policy/目标”的计划状态。

### P2：held 命令仍存在，但上一轮的吞动作竞态已改善

本轮有 31 条 `decision.command_held`。最晚的两条为 C 在约 816.7/822.6 秒选择 `!goToCoordinates`，但当时 `running_action` 是 `mode:torch_placing`；它们没有证明“空闲时吞掉下一步”，而是证明 torch mode 抢占了身体动作。

当前 async-convo smoke 21 项通过，包含动作结束竞态；因此下一步应专门处理模式优先级/失败冷却，而不是重新回滚聊天 held 规则。

### P2：coding 生命周期问题本轮未再爆发

本轮只有 16 条 code.attempt，未出现 11-01 的 50 条 `//no response` lint_error。`mct:coding-lifecycle-smoke` 通过，说明 busy/null/finally 修复有效。

仍存在普通模型代码质量问题（如 stage_error、lint_error、错误使用 `require`/不存在的 skill），这属于模型生成质量与提示上下文问题，不应再称为 coding busy 死循环。

### P2：火把失败是资源/任务规划问题，不是已证实的放置碰撞问题

本轮 C 有 14 条火把失败，均报告缺少 torch；C 的末段库存快照有 torch/coal，但早期仍大量触发失败。当前没有足够证据断言“torch 目标格必然与 bot 碰撞”；Minecraft 1.20.1 本地 block 数据中 torch bounding box 为 empty，不能以碰撞假设继续改 torch 行为。

应先补“制作 torch/确认库存/失败冷却”路径，再用真实服务端验证放置结果。当前工作树已撤回基于脚下碰撞的试改。

## 5. 本轮保留的代码修复与验证

- `navigateToGoal` 对 dynamic GoalFollow：pathfinder 对 dynamic goal 不发 `goal_reached`，当前在 `physicsTick` 使用同一 `reached()` 谓词完成 owned navigation；navigation smoke 20 项通过。
- `goToPlayer` 使用显式 `{dynamic:true, policy:'walk'}`，不再传旧布尔参数；动态完成回归已覆盖。
- `moveAwayFromEntity` 改为有界 `goToGoal`，不再直接调用无 timeout 的 `pathfinder.goto`。
- `useDoor` 找不到门时不再访问 null.position，并使用有界导航；仍需真实门交互场景验证。
- patched pathfinder 放置状态机修复：placement smoke 15 项通过。
- 死亡恢复状态：只有 death 后同时观察到正 health 和随后 spawn 才报告 recovered；`end` 清理等待状态。现有 `plan-death-smoke` 11 项通过，但真实 Mineflayer death→health→spawn 事件链仍未在服务器上跑过。
- 取消了无证据的 torch 脚下碰撞试改；`goToSurface` 默认 `maxDrop=0`，文档已与代码同步。
- 掉落物拾取现在返回实际循环中观察到的拾取结果并对未改变目标继续尝试，但仍不是 `playerCollect` 事件级证明；后续应绑定 Mineflayer `playerCollect`/entity destroy 事件确认净拾取。

## 6. 当前测试结果

最终工作树已通过：

- `npm run mct:navigation-smoke`：20 项
- `node tools/mct-mvp/pathfinder-placement-smoke.mjs`：15 项
- `npm run mct:agent-kill-smoke`：7 项；stderr 中 `ECONNREFUSED 127.0.0.1:1` 和取消栈是该 smoke 的预期夹具行为
- `npm run mct:plan-death-smoke`：11 项
- `npm run mct:coding-lifecycle-smoke`：通过
- `npm run mct:mode-threat-smoke`：通过
- `npm run mct:async-convo-smoke`：21 项
- 相关 JS `node --check`：通过
- `git diff --check`：通过

这些是离线/合成回归；没有把它们写成新的真实 800 格成功证据。

## 7. 下一步顺序

1. **先做短程真实导航矩阵**：在最新同种子或专用小路线比较 surface `maxDrop=3/8` 与 terrain none，确认是否能安全跨越末段坡地；记录每次 timeout 的 action_node、落差、洞穴风险和最终位置。
2. **再做真实放置拒绝回归**：让服务端拒绝/改变 toPlace 目标，确认客户端 block 状态不产生 phantom stone，并检查旧回调不会覆盖新 goal。
3. **处理 mode 抢占**：torch_placing、item_collecting、hunting 的失败应有冷却/资源前置检查，不得长期占用动作回合。
4. **补计划证据字段**：把 route timeout、当前 policy、最近进展和未满足目标加入 blocked/revision 输入；仍保留 Agent 自主决定，不自动读取队友隐私位置。
5. 以上通过后再跑完整 800 格；当前证据不支持直接归因于模型或 OOM，也不支持宣称路线问题已全部修复。

## 8. 证据索引

- `events.jsonl`：原始 9,241 条事件
- `latest-score.json` / `final-score-before-stop.json`：真实位置和任务结果
- `agents.log`：模型与动作日志
- `minecraft-server.log`：服务端警告与登录/退出记录
- `observer-live.png`、`observer-live-2.png`：观察端轨迹截图
- `diagnostics-summary.json`：由 `tools/mct-mvp/travel-diagnostics.mjs` 生成的基础汇总
