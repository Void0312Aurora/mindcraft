# Mindcraft/MCT 短程修复与复测（2026-11-11）

## 结论

本轮修复已完成并通过离线回归、真实 Minecraft 无模型诊断和原生 Observatory 接线验收；一次有硬上限的双 Agent 约 200 格真实付费复测仍未通过，因此不进入 800 格，也不追加预算。

## 已落地的修复

- Observatory 使用实际 Host 的随机 loopback `/snapshot` 端点；启动前必须收到原生客户端的同 run、完整两名 Agent ID、正 sequence ACK。旧地址或空 HTTP 200 不再被当作已连接。
- Observatory 支持 `autonomy.goal.*`、typed Root acceptance/constraints、candidate 与最终 Root proof、Task/choice input/ref、生命阶段和氧气/液体事实；死亡后清空旧轨迹和旧 preview，收到同一 Root 的新 context 后才重新绑定，收到新的 preview 后才绘制新路径。
- 地形扫描保留水/熔岩覆盖层、waterlogged、脚部/头部液体、未知高度和液体采样列；SurfaceNetwork 和模型 wire table 不再把河床误报成干地通路。世界高度上界按 Minecraft 的 exclusive height 处理。
- self observation 增加 `oxygenLevel`、`airSupply`、`inWater`、`submerged`、`feetLiquid`、`headLiquid` 和受限液体样本。缺失值为 `null`；Mineflayer 首个 metadata 呼吸包前的 `-1` 也归为未知，不传给模型作负氧气。
- death/respawn 有持久 `lifeEpoch`、phase、计数和最近生命事件；有限 ID 去重（4096）避免长程无界增长。死亡中断旧 life 的 SDK 操作与迟到决定，但不自动替 LLM 选路或重试。

## 验证证据

### 离线

- `run/evidence/stone-set-regression-2026-11-11T05-33-52-587Z`：负氧修正后的 80 个 smoke 文件通过；`life-context-smoke` 为 24/24。
- 地形液体、观察握手、Host 最终组事件和最终化回归均通过。
- Observatory JAR：`client/observatory/build/libs/mct-observatory-client-0.1.0.jar`，874095 bytes，SHA256 `A1567A0C645CDBB0D04E61ACD87D2921ED99B107B2B82DA0E1FFE788DCB13BF8`；StateSmoke/build exit 0。

### 真实 Minecraft、无模型

- `run/evidence/run_water-observer-2026-11-11T05-21-39-689Z`：modelRequests=0，5 个检查通过：同 run 双 Agent native ACK、干地已知可通行、水下 oxygen/服务器 Air/液体地形危险、death→SDK respawn→health20 后仍保留生命记录。
- 截图：`connected-water-life.png` 显示 `HP 20`、`Food 20`、`Oxygen 20/20`、`Air ticks 300`、`Life alive #2`、`Deaths 1`、`Respawns 1`。这是新 JAR 的真实客户端证据；诊断完成后客户端、服务器、端口均已清理，配置和旧 JAR 已恢复。

### 真实付费双 Agent 约 200 格

- 证据目录：`run/evidence/run_unified-travel-200-2026-11-11T05-01-14-003Z`。
- 原生 ACK：same run、精确两名 Agent、sequence 1180；部署 SHA256 为新 JAR `A1567...3BF8`。
- 起点水平距离 A=200.00、B=200.09；自然世界无注入方块、无 Agent teleport、无预置任务树/路线/waypoint。模型自行产生 2 个 plan（其中 `plan:travel-200` 被双方实际执行）、消息实际 consumed、5 次导航均成功。
- B 在 `2026-11-11 13:09:08.339 +08`（UTC `05:09:08.339Z`）发生一次真实 death；零死亡门禁立即取消 Host，未执行 Root verify。A 终点距 87.14，B（死亡后的服务器读数）距 203.89；Root `verification=null`。
- `retry-analysis.json` 确认 B 的实际 Controller context 已见 `health=12.5`、`oxygenLevel=0`、`airSupply=0`、`inWater/submerged/feetLiquid/headLiquid=true` 以及包含水危险的 terrain table；五次 SDK body action 均已完成，死亡不是在途 body 异常。
- 预算：29 个决策请求，5 个动作，已知返回 482477 tokens；取消在途请求的 provider usage 未知，因此 `accountingIncomplete=true`，不是把未知当作 0。硬上限 1500000，未扩大。
- 复测结果：`success=false`、`cancelled`、`testStopReason=zero_death_acceptance_failed`。最终 cleanup 记录 `serverStopped=true`、`clientStopped=true`、`listeners=[]`，模型配置 hash 未变，世界与证据保留。

## 仍未通过的边界

真实无模型诊断已验证新 JAR 的完整序列：death→SDK respawn/health20→同一 Root 的明确 context→fresh preview，随后截图中的 Goal 恢复为 `Root goal:observer-fixture | each:position`，旧 plan 没有自动复活。真实付费旅行因零死亡门禁在 B 死亡后立即结束，所以付费旅行本身没有形成该序列的 live 证据；两者边界分开报告。

下一步顺序：先重新执行负氧值离线回归；待液体路线恢复和在途反馈有新证据后，另行决定是否值得 800 格。
