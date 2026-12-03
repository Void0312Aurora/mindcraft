# MCT 800 格测试观察与问题分析

## 测试范围

本轮启动的是统一 Runtime 的单 Agent 长程路线替代测试：

```text
MCT_800A
(0,101,32) → (-800,101,32)
arrivalRadius=12
```

观察端：

```text
MCT_Observer
GET http://127.0.0.1:30887/snapshot
```

Observatory 已实际显示：

```text
run:mct-800-observed
MCT_800A
Plan/Task/Lease
Intent admitted
Action started
Observation sequence
```

## 已验证的统一控制链

```text
Plan created
→ Plan committed
→ Task committed
→ Task lease acquired
→ Intent admitted
→ Action started
→ navigation observations
```

本轮尚未到达：

```text
Action completed
→ WorldEvidence final
→ Task verified
→ lease release
```

## 三次实跑结果

### Run 1：普通 normal survival

前置准备：无。

结果：

```text
MCT_800A joined
→ 被 Zombie 击杀
→ 连接 timed out
→ navigate failed
```

结论：纯 `navigate` 没有战斗/逃生策略，普通生存环境的敌对生物会直接中断路线。

### Run 2：连接后 RCON 清理

前置准备：Agent 入服后执行：

```text
gamerule doMobSpawning false
kill zombie/skeleton/creeper/spider
```

结果：

```text
RCON 清理期间 Agent keepalive timeout
```

结论：世界准备必须在 Agent 连接前完成；重型 RCON 操作不能阻塞在线 Agent 的连接窗口。

### Run 3：连接前清理所有非玩家实体

前置准备：

```text
difficulty normal
gamerule doMobSpawning false
kill @e[type=!player]
time set day
```

控制链结果：

```text
Plan committed
Task committed
Lease acquired
Intent admitted
Action started
```

路线行为：

```text
起点约 x=-1.8
短程移动到约 x=-8.6
随后 Agent timed out/disconnected
Action failed
```

服务端没有记录新的击杀；因此本轮主要问题已从敌对生物隔离为：

```text
长程 Pathfinder / Mineflayer connection stability
```

## 已修复的问题

第一次 800 运行的 Transport event payload 携带完整 Runtime state，Observation 高频事件可能形成过大的事件投影。

现在 [`production-host.js`](../../src/mct/runtime/production-host.js) 使用 bounded projection：

```text
status
generation
revision
pauseRequested
pendingIntentIds
activeAction 摘要
```

不会把完整 ObservationStore、EvidenceStore 和深层 Runtime snapshot 重复广播到 Observatory。

ProductionHost 与 RPC verification smoke 已重新通过。

## 证据

- [`mct-800-analysis-20261107.json`](../../run/evidence/mct-800-analysis-20261107.json)
- [`observatory-800-live-start.png`](../../.mct/screenshots/observatory-800-live-start.png)
- [`observatory-800-failure-analysis.png`](../../.mct/screenshots/observatory-800-failure-analysis.png)
- [`real-800-observed.mjs`](../../tools/mct-rewrite/real-800-observed.mjs)
- [`latest.log`](../../run/ordinary-survival-1.20.1/logs/latest.log)


## 后续阶梯与修复结果

### 自动 Observation 节流

无自动观察时，20 格路线约 8 秒完成；默认高频 `move/entity/time` 观察会在约 60 秒触发 Mineflayer keepalive timeout。

ProductionBootstrap 现在默认：

```text
事件白名单：death, respawn, health, move
move 最小间隔：250ms
```

这使 20 格路线恢复成功，并让 800 格测试可以持续观察到位置变化。

### Action timeout 传播

长程测试还暴露了两层 timeout 不一致：

```text
ActionExecutor 默认：30s
MineflayerCapabilityFacade 默认：30s
```

Intent 虽然携带了 `timeoutMs=1800000`，但之前没有稳定传入两层执行器。现在：

- ActionExecutor 读取 `action.timeoutMs` 和 `input.timeoutMs`；
- ProductionBootstrap 在 Runtime→ExecutionPort 边界复制 timeout；
- real runner 显式设置 outer/facade `defaultTimeoutMs`。

Smoke 回归保持通过。

### 单次长路径结果

显式 timeout 修复后，800 格单次 Pathfinder 可以运行约 172 秒，位置从起点推进到约 `x=-66`，随后返回：

```text
CAPABILITY_FAILED
Took to long to decide path to goal!
```

这已经排除原先的 30 秒 Action 截断，但说明单次 800 格 Goal 在当前地形上会触发 Pathfinder 决策超时。

之后 Agent 仍继续产生移动事件，说明 facade 的失败/取消与底层 `pathfinder.goto` 生命周期没有完全同步；最终服务端又出现：

```text
MCT_800J was kicked for floating too long!
Flying is not enabled on this server
```

这暴露出第二个真实生存问题：Pathfinder 在坡地/落差路径上可能使 Bot 长时间处于服务器判定的浮空状态。

### Pathfinder Movement 与横向 detour

Production launcher 现在为每个真实 Mineflayer Agent 安装共享 Movement：

```text
allowParkour=false
allow1by1towers=false
allowSprinting=true
maxDropDown=8
canDig=false
```

复测结果：

- 20 格分段第一段成功，约 6.9 秒到达 `x≈-18.9`；
- 第二段固定 `z=32` 仍在 `x≈-37.5` 失败；
- 横向 detour `(-40,101,64)` 绕过了初始 `z=32` 节点，推进到 `x≈-43,z≈61,y≈105`；
- detour 运行约 184 秒后仍返回 `Took to long to decide path to goal!`。

结论：Movement 配置改善了第一段稳定性，但当前区域存在更深层的高差/可达性问题。单个固定 waypoint 或单次 `goto` 都不能替代地形高度采样与有界局部搜索。

Observatory 证据：

- [`observatory-800-detour.png`](../../.mct/screenshots/observatory-800-detour.png)

截图中可见：

```text
run:mct-route-800-detour
agent: MCT_800D
navigation sequence: 251
position: x≈-43.5, y≈104
```

第一段：

```text
(0,101,32) → (-40,101,32)
```

运行到约：

```text
x=-36.5, y=100, z=34.5
```

随后 Pathfinder 仍返回：

```text
CAPABILITY_FAILED: Took to long to decide path to goal!
```

所以 waypoint 分段降低了单次目标范围，但没有解决当前局部坡地节点的可达性/Pathfinder 决策问题。

### Observatory 事件链改进

Action started 现在携带：

```text
intentId
taskId
```

此前截图中 `Intent — / Task — / Verification —` 为空；修复后统一事件中已经可见：

```text
runtime.action.started
Action: navigate
taskId: task:mct-800
```

新增 `releaseTaskLease` 包装方法，并在分段 runner 的成功路径中加入：

```text
WorldEvidence
→ verification.completed
→ task_lease.released
```

本轮由于 Pathfinder 在第一段失败，尚未触发成功 Verification；失败证据已经保留。


## 最新执行链修复

导航契约回归已通过：

```text
ActionExecutor
→ CapabilityDriverBridge
→ RealCapabilityDrivers
→ MineflayerCapabilityFacade
```

修复内容：

- facade 模式保留完整 `range/timeoutMs/taskId/intentId`；
- 原始 bot 方法继续接收 xyz target；
- Pathfinder `goto` 使用稳定 receiver；
- 直接导航验证实际位置；
- `goal_reached` 事件需要目标/实际位置匹配；
- 失败和取消同时执行 `setGoal(null)`、`pathfinder.stop()`、`clearControlStates()`、`bot.stop()`；
- 失败后不再继续旧路径移动。

回归：

```text
navigation-contract-regression: PASS
real-capability-drivers-smoke: PASS
mineflayer-capability-facade-smoke: PASS
capability-drivers-smoke: PASS
production-launcher-smoke: PASS
production-bootstrap-smoke: PASS
observation-performance-regression: PASS
```

最新真实取消复测中，Pathfinder 在 `x≈-37.55` 返回失败后，位置在后续多个 Observation 中保持稳定，证明取消收敛已经改善。该 run 仍因坡地 Pathfinder 失败结束，未达到 800 格目标。

800 格测试现在已从“30 秒默认 timeout”推进到真实地形行为阶段。主要剩余问题是：

1. Pathfinder 在约 `x=-36..-70` 的坡地节点上决策超时；
2. facade action 失败后底层 `goto` 仍可能继续移动；
3. 服务器 `allow-flight=false` 会把坡地浮空状态升级为踢出；
4. 需要地形感知的 waypoint/高度规划，而不是固定 `z=32` 的直线分段；
5. 三 Agent 共享 Run/Task/Lease/Barrier 仍未接入本轮真实路线。
