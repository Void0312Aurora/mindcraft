# 真实 LLM 自主导航测试：2026-11-08 首轮

## 结果

**成功抵达并通过独立世界验收。** 本轮使用真实 DeepSeek 模型与真实 Minecraft 世界，没有替身模型、预置 waypoint、脚本选路或对被测 Agent 的人工传送。

| 项目 | 实际结果 |
|---|---|
| 运行编号 | `run:llm-navigation-2026-11-08T07-50-13-360Z` |
| 模型 | 项目现有 `deepseek-flash`，thinking enabled / reasoning_effort high |
| 世界 | 普通 Minecraft 1.20.1，既有独立测试存档 |
| 条件 | Survival、Normal，沿用 `doMobSpawning=false`；现场有雨 |
| Agent | `MCT_LiveLLM`，初始背包为空 |
| 初始位置 | `(-5.5, 100, 35.5)` |
| 目标 | 水平区域中心 `(-64, 32)`，任意 Y，半径 4 格，Overworld |
| 初始水平距离 | 58.60 格 |
| 最终位置 | `(-64.61982455065608, 98, 33.42665651517989)` |
| 最终水平距离 | **1.5555 格** |
| 自主目标有效时长 | **115.422 秒** |
| 真实模型响应 | 5 次 |
| 身体动作 | 1 次 navigate，成功 |
| 最终生命 / 饥饿 | 服务端 RCON：20 / 20 |
| Task / Lease | `verified` / 已释放 |
| 资源 | Agent/生产 Host 已退出，观察客户端和服务器均已关闭 |

启动阶段上限为 6 分钟、24 次决策、120,000 累计 token；本轮在上限内提前完成。时长不包含服务端和客户端冷启动。

## 模型实际行为

| 轮次 | 模型选择 | 工具结果 | 观察 |
|---|---|---|---|
| 1 | `route_preview`，目标 `(-64,null,32)`，timeout 15,000ms | `invalid_input / invalid_preview_budget` | 超过真实预览工具 10,000ms 上限，未提交动作 |
| 2 | `terrain_query`，bbox x=-70..0、z=16..48，resolution=4 | `queried` | 模型主动选择补查；返回 153 cells、280 edges，本区域 unknown=0 |
| 3 | `route_preview`，目标 `(-64,98,32)`，采用默认 timeout | `reachable` | 真实 Pathfinder 预览成功 |
| 4 | `navigate`，目标 `(-64,98,32)`，动作 timeout 45,000ms | `succeeded` | Runtime 在执行前重新预览；本次工具调用约 31.415 秒，包含预览与运动 |
| 5 | `verify_goal` | `succeeded` | 独立观察位置与维度，VerificationPolicy 通过，Task verified 并释放 lease |

这条链中的补查、目标参数调整、行动和验收请求均由真实模型产生。局部运动路径由真实 Pathfinder 搜索与执行。

本轮没有使用 `route_plan` 或 `route_edit`，也没有遭遇身体动作失败；因此覆盖的是**参数失败后的反馈调整、短程自主导航、独立验收**。复杂障碍导致的改线、长距离连续旅行、多人协作、跨夜和补给仍未覆盖。

## 用量与耗时

| 决策 | 输入 token | 输出 token | 模型响应时间 |
|---|---:|---:|---:|
| 第 1 次预览 | 1,925 | 705 | 13.775 秒 |
| 地形查询 | 2,657 | 639 | 5.227 秒 |
| 第 2 次预览 | 22,192 | 7,895 | 49.130 秒 |
| 导航 | 24,195 | 1,197 | 9.648 秒 |
| 验收 | 33,247 | 211 | 2.582 秒 |
| 合计 | **84,216** | **10,647** | **80.362 秒** |

多轮累计 **94,863 token**。这是累计计量，不代表一次请求占用 94,863 token。没有基于价格假设估算费用。

地形查询后的决策上下文由约 5,111 字符增加到 56,954 字符，后续达到约 59,972 字符；地形网络和累积上下文已成为明显的数据量热点。第三次调用同时出现本轮最长响应和最多输出，是否由输入体积、thinking 策略或供应方速度主导，需要后续对照试验。

## 实跑暴露的问题

1. **工具限制没有充分暴露给模型。** 模型看到了总 toolTimeout=15 秒，却没有在工具说明中看到 preview 最大 10 秒；参数错误也未返回具体合法区间。它随后调整成功，但第三轮理由把初次错误描述成 null-Y 问题，解释与真实错误原因不完全一致。
2. **地形与连续上下文偏重。** 一次 58.6 格目的地测试消耗约 94.9k 累计 token；查询 153 格网络后，单次输入增长到 22k+。可据此继续评估字段紧凑化、按需追加信息和上下文分层；保持查询范围与路线判断由 LLM 选择。
3. **Observatory 投影仍有缺口。** 真实截图能显示 run 和 Task/Lease，但 HP/Food 为 `?`，Actual/Plan 点数为 0；结束时 Evidence/Verify 出现 `[truncated]`，Goal 为 unknown。这说明当前观察端展示还没有完整反映本次真实运行。完整验收依据来自原始事件与 RCON，不能用 HUD 空值判断 Agent 未移动。

本轮没有在运行中修改生产逻辑，也没有人工告诉模型下一步路线。观察者曾被设置为 spectator，并传送到被测角色附近取景；这些操作没有移动 Agent。服务器的 Normal 难度、怪物生成规则和时间沿用原值。

## 证据

- [原始完整事件](../../run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/autonomy-1794124220054.jsonl)：上下文、结构化 Decision、预览、工具结果、世界证据和验收父链。
- [原始运行摘要](../../run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/summary.json)：模型调用用量、RCON 最终位置/生命/饥饿/维度、任务状态。
- [计算后的指标](../../run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/analysis.json)：时长、距离、上下文大小和分轮用量。
- [本轮服务端日志快照](../../run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/server.log)：入服、旁观者取景、退出与服务器停止。
- [运行中截图](../../.mct/screenshots/llm-navigation-live-overview.png)。
- [结束截图](../../.mct/screenshots/llm-navigation-live-finished.png)。
- [真实测试入口](../../tools/mct-rewrite/real-autonomous-navigation.mjs)。

测试环境由 [mc-pilot](C:/Users/30483/.dsh/skills/mc-pilot/SKILL.md) 的现有实例管理流程启动和停止。运行目录、存档与原始记录保留；进程资源已回收。
