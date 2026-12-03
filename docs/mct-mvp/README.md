# MCT 三人旅行 MVP

目标：三个独立角色从 A 前往 B，途中至少过夜一次，处理安全和补给，争取全员存活抵达。先搭环境和保留原版行为，再由实际遇到的问题决定要补什么。

Mindcraft/MCT 与 Tellus 全球地图定制属于同一全球旅行工程；MCT 负责 AI 陪伴与自主旅行主体，普通 Minecraft 世界是可独立运行的验证基线。设计原则：LLM 更适合的理解、查询、路线、任务与失败调整判断交给 LLM；程序提供事实、工具、局部寻路、受控执行和独立世界验收。

**当前入口：** `npm start` → `main-mct.js` → 统一 `src/mct` Runtime。已接入可配置目标的单 Agent LLM 自主导航循环，使用真实 Pathfinder 预览和世界位置验收。实现与启动方法见 [LLM 自主导航](LLM-AUTONOMOUS-NAVIGATION.md)。离线回归后已完成一轮真实 DeepSeek + Minecraft 短程测试：5 次决策、115.4 秒、最终距目标 1.56 格，独立世界验收通过；详见 [真实测试记录](LIVE-LLM-NAVIGATION-20261108-075013.md)。随后完成[实跑问题优化与对照](LLM-NAVIGATION-OPTIMIZATION-20261108.md)：工具契约/纠错反馈、可还原的上下文编码和 Observatory 投影均已修正；同地形数据体积减少 73.6%，最新成功轮 75.7 秒、56,681 token（成功轮前后比较少 40.2%，单样本），45 个离线 smoke 及 Java/真实客户端验证通过。复杂地形改线、长程和多人旅行仍待实跑覆盖。下文 Phase 0/1、旧 MindServer 和历史 profile 记录保留作阶段资料。

**稳定性与后续能力：** 导航已有短程成功证据，但最新实跑仍在动作超时后以 `CAPABILITY_FAILED` 受阻，尚未证明稳定长程旅行。已将同一 LLM 分工推进到[放置查询、执行复核与独立验收](LLM-PLACEMENT-FEEDBACK-20261108.md)：最终真实轮 2 次模型决策、1 次放置、5,596 token，客户端读取与 RCON 检查一致；47 个离线 smoke 全过。单 Agent 通用资源任务已在下述五件套测试中验证；多 Agent 完整自主闭环仍待独立实现与实跑。

**合成能力：** 已完成[配方/材料/工作台查询与显式选方执行](LLM-CRAFTING-FEEDBACK-20261108.md)。真实 DeepSeek 自主查询后选择白桦木板配方，一次合成产出 4 根木棍，再请求独立服务器 NBT 验收；3 次决策、10,351 token，48 个离线 smoke 全过。随后真实 3×3 工作台也已通过：模型指定工作台并选白桦木镐配方，真实工作台窗口与材料/产物服务器检查一致；3 次决策、11,877 token。后续已串联单 Agent 的完整自主资源任务，见下述石质五件套记录。

**采集与挖掘：** 已完成[明确目标/工具查询、单块执行与分层拾取反馈](LLM-COLLECTION-FEEDBACK-20261108.md)。不再让 collectblock 自动找块、选工具、寻路、追物或清包；模型明确选 target、tool/toolSlot 和 pickup 条件。真实成功轮 3 次决策、1 次采集、7,822 token，服务器确认目标为空且新增 1 块圆石；另保留树叶遮挡后模型主动报告受阻的失败轮。采集 32 个场景、全部 49 个离线 smoke 通过，Host/bot 和本轮专用服务器均已清理。动作结果不自动升级为生产 Task 完成；该条是显式采集原语的阶段证据，导航稳定性仍待改进。

**自主资源整任务：** 已补齐[资源感知与通用 LLM 任务循环](LLM-AUTONOMOUS-RESOURCES.md)，并完成[空背包 → 石质五件套真实测试](LLM-STONE-SET-20261108.md)：模型自行选择查询、资源坐标、工具、配方、站位、清障及失败恢复，未由脚本提供材料/路线/生产顺序。102 次决策、39 次身体动作、13 分 23 秒、922,415 token；五项服务器 crafted 统计各 +1，最终五种工具各 1、Damage 均 0、Health 20，独立世界及生产 Task 验收通过。55 个离线 smoke 全过，客户端/服务器/Host 与临时统计均已清理。此为和平难度下的一次单 Agent 资源任务成功，不推断普通难度生存或长程导航稳定。

**2026-11-09 协调基础已切换：** 生产入口、Agent Runtime 与 HTTP/Socket 现在共用唯一 run 级权威；TaskRef、版本、租约 fence、执行前门禁、SDK 排空和独立证据验收一并收口。旧默认简化 Coordinator、位置参数 RPC、布尔 proof 与直接执行旁路已退役。见[统一协调 P0/P1 记录](UNIFIED-COORDINATION-20261109.md)。本轮以离线回归验收；默认通用目标入口、模型维护任务 DAG 和真实多 Agent 决策闭环尚待后续完成，下面的真实实验数字是各自历史版本证据。

暂停范围已确认：同次运行内三人整体暂停、观察和继续，保留进程与连接；关闭程序后恢复不纳入首版。

- [初步测试计划](TEST_PLAN.md)
- [过程记录与可视化 MVP](OBSERVABILITY.md)
- [Telemetry 事件垂直切片](TELEMETRY.md)
- [版本与许可证矩阵](VERSION-LICENSE-MATRIX.md)
- [Agent 共同计划：认领、表决与会面](PLANS.md)
- [导航目标、策略与执行反馈](NAVIGATION.md)
- [2026-11-04 800 blocks 实跑复盘](TRAVEL-20261104-ANALYSIS.md)
- [通用多 Agent 协调内核](COORDINATION.md)
- [2026-11-04 生存短程协调实跑复盘](SURVIVAL-COORDINATION-20261104-ANALYSIS.md)
- [2026-11-06 扩展协调适配层实跑复盘](COORDINATION-ADAPTER-20261106-ANALYSIS.md)
- [2026-11-06 Action Adapter 生存复测](ACTION-ADAPTER-20261106-LIVE-ANALYSIS.md)
- [2026-11-06 Action Adapter 修复后复测](ACTION-ADAPTER-20261106-POSTFIX-ANALYSIS.md)
- [2026-11-06 Action Adapter 修复后根因分析](ACTION-ADAPTER-20261106-POSTFIX-ROOT-CAUSES.md)
- [2026-11-06 Action Adapter Final2 验证](ACTION-ADAPTER-20261106-FINAL2-ANALYSIS.md)

## RFC #2 Phase 0：真实 agent 事件记录

当前已把真实 Mindcraft agent 的 Pathfinder、位置、决策、动作、对话、昼夜和自动进食事件接入 MindServer。它默认关闭；启用后不会改变 agent 行为，也不要求观察客户端在线：

```powershell
$env:MCT_TELEMETRY = '1'
$env:MCT_TELEMETRY_TEXT = '0'
$env:MCT_RUN_ID = 'path-overlay-spike-01'
npm start
```

事件写入 `run/evidence/<runId>/events.jsonl`。`client/observatory` 提供独立的 Fabric 1.20.1 观察客户端：从 MindServer 只读端点读取事件，在 Minecraft 内显示实际轨迹与计划路径。`tools/mct-mvp/real-pathfinder-agent.mjs` 可在普通世界中产生真实 Pathfinder 事件。观察端已有 `I` 事件检查器、`U` 选角色、`B` 简化视图与 `O` 显示开关；时间回放和完整暂停尚未实现。当前单 Agent 操作见 `client/observatory/README.md`，验证结果见 [2026-10-28 记录](VALIDATION-20261028.md)。

## 早期外部脚本演示（历史工具）

早期使用三个确定性脚本 agent 验收轨迹、事件时间线、决策链和同次运行暂停/继续，不调用模型，也不需要 Minecraft 或 Tellus：

```powershell
npm run mct:observability-demo
# 浏览器打开 http://127.0.0.1:8090
```

演示运行记录写入 `run/evidence/<runId>/events.jsonl`。它只验收观测层，不代表 Mineflayer 寻路或真实生存行为已经通过。

## Minecraft 内展示演示

旧的 Minecraft 内展示演示仍可用于检查世界空间渲染，但它是临时渲染探针，不是 RFC #2 的正式 Fabric 观察客户端。准备专用普通 MC 服务器并启用本地 RCON 后运行：

```powershell
$env:MCT_MC_PORT = '25586'
npm run mct:ingame-observability-demo
```

脚本 agent 会在世界内绘制三种颜色的方块/粒子轨迹，在关键位置生成决策浮字，并通过聊天和 actionbar 显示事件。终端输入 `p`、`r`、`q` 分别暂停、继续和退出。这个演示会改变专用演示世界中的方块和显示实体，不应接入已有存档。
- [本机设施与准备结果](ENVIRONMENT.md)
- 场景草案：`config/mct-mvp/scenario.json`。
- 原始需求：[Mindcraft issue #1](https://github.com/Void0312Aurora/mindcraft/issues/1)。

## 已有 Tellus 环境操作（历史检查）

以下命令仍指向先前建立的 Tellus 环境，保留供查阅。当前默认 profile 是 `ordinary-observability`，真实 Agent 启动器默认使用独立的 `survival` profile；测试级整体暂停尚未实现。

在仓库根目录使用 PowerShell：

```powershell
# 查看本次专用环境，避免使用其他项目的默认环境
.\tools\mct-mvp\mct.ps1 info
.\tools\mct-mvp\mct.ps1 server start tellus-mvp-1.20.1

# 可选：启动本次专用观察客户端
.\tools\mct-mvp\mct.ps1 client launch fabric-mindcraft-mvp-1.20.1 --server 127.0.0.1:25585
.\tools\mct-mvp\mct.ps1 client wait-ready fabric-mindcraft-mvp-1.20.1

# 只检查三个机器人连接，不调用 LLM，不开展旅行
node tools/mct-mvp/smoke.mjs

# 停止本项目的服务器和观察客户端
.\tools\mct-mvp\mct.ps1 down
```

## 开始真实模型试跑之前

先确定并实现观测/暂停方案，完成普通世界准备及无模型检查，再进行以下工作。

1. 勘察并填写 A/B 的游戏坐标；预先确认路上有安全起点、可获取资源和可行的路线。
2. 决定睡眠规则，填写 `sleepPolicy`：`allow-sleep` 或 `full-night`。当前尚未决定。
3. 确认起始物资。目前每人的石斧、石镐、4 原木、2 面包、4 火把只是提议；启动器不会自动发放物品、传送或清理存档。
4. 将 `config/mct-mvp/model.local.example.json` 复制为 `model.local.json`，选择对话和 embedding 模型，并按供应商需要填写 `api`、`model`、`url`。Mindcraft 会初始化技能 embeddings，需把它们计入费用。密钥从环境变量或仓库根目录被忽略的 `keys.json` 提供。
5. 确认本次运行时长、调用费用上限和手动停止方式。当前未实现强制费用限额。
6. 配置好模型和场景后，执行：

```powershell
node tools/mct-mvp/start-agents.mjs
```

此命令会启动三个完整 Mindcraft 进程，并可能在初始化 embeddings 时产生费用；不会自动发送旅行目标。三个角色进入后，先完成 A 点就位和初始物资核对，再逐条发送 `run/mission-commands.txt` 中的任务命令，开始计时和记录。原有自动模式可能在准备期间活动，正式启程前需核对三人的实际状态。

当前测试配置使用 `response_language=zh-CN`，要求模型直接用简体中文进行普通发言、团队/私聊交流、计划说明与投票理由；普通与缓存友好提示路径均生效。常见自动生存/战斗/拾物播报及收件人前缀在本地显示中文。`language=en` 仍用于关闭额外的 Google 翻译调用，不代表模型输出英语；命令名、ID、枚举参数和 agent 名保持原样。修改后在下次启动 agent 时生效。

生存环境准备命令（不启动模型）：

```powershell
$env:MCT_RUNTIME_SOURCE = (Resolve-Path 'run/ordinary-mvp-1.20.1').Path
$env:MCT_RUNTIME_PROFILE = 'survival'
.\tools\mct-mvp\prepare-ordinary.ps1
.\tools\mct-mvp\mct.ps1 server start ordinary-survival-1.20.1 --eula
```

## 当前运行配置与验收边界

运行配置集中在 `config/mct-mvp/runtime.json`。`observatory` 指向创意观察世界（25586 / MindServer 8080），`survival` 指向独立的普通生存世界（25587 / MindServer 8082），`journey` 只保留历史 Tellus 环境（25585 / MindServer 8086）。脚本和观察端通过 `MCT_RUNTIME_PROFILE` 选择，不再在多个脚本中分别写死端口。`start-agents.mjs` 和 `smoke.mjs` 默认使用 `survival`；`node tools/mct-mvp/runtime-config-smoke.mjs` 会检查三个 profile 及环境变量覆盖。

当前已通过的是创意观察世界中的单脚本 Agent 观察链：真实 Mineflayer / Pathfinder 完成抵达、中断和改令，且轨迹、决策和动作事件可在 Observatory 中读取。新的生存服务端已经完成启动、客户端入服和生存状态核对，但还没有在其中运行真实 Agent。脚本链不等同于真实 LLM 旅行；仓库没有 `config/mct-mvp/model.local.json`，因此没有启动模型或产生付费调用。过夜、饥饿、三 Agent 协作和整体暂停仍未验收。

## 已有环境范围

生存服务端位于 `run/ordinary-survival-1.20.1`（25587 / MindServer 8082），观察服务端位于 `run/ordinary-mvp-1.20.1`（25586 / MindServer 8080），观察客户端为 `fabric-mindcraft-mvp-1.20.1`。历史 Tellus 服务端仍位于 `run/tellus-mvp-1.20.1`（25585 / MindServer 8086），不属于 Mindcraft 的必要依赖。

Tellus 使用普通区域地球生成器，缩尺 30，成都附近仅作为环境准备的临时地理起点；它还不是正式 A 点。普通 Overworld 高度范围用于降低首轮适配负担。本 MVP 不要求跨越 cube-net 接缝。昼夜、天气不与现实时间同步。

这套配置是此前环境检查的产物，不是 Mindcraft 的必要依赖，也不是修订后的普通世界测试基线。`mct.json` 当前默认指向观察世界 `ordinary-mvp-1.20.1`（端口 25586），另有 `ordinary-survival` profile 指向生存服务端；观察客户端控制端口 25582、只读记录服务端口 8080。`prepare-ordinary.ps1` 按 `MCT_RUNTIME_PROFILE` 生成普通世界，默认生成生存 profile，不复制 Tellus JAR。

运行文件、存档、原始日志和本地模型配置被 Git 忽略。保留上游源码的行为；固定 Mineflayer 为上游补丁对应的 4.33.0，并添加可选事件接入和观察端。没有复制旧工程的密钥或角色配置。

重新准备一个全新环境时，`prepare.ps1` 可复用本机已有 Fabric 缓存和 Tellus JAR；它会拒绝覆盖已有服务器目录。已有世界需先保留，再另行决定如何重建。
