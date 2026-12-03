# 200 格双 Agent 真实旅行重跑报告（2026-11-11）

运行 ID：`run:unified-travel-200-2026-11-11T11-25-37-675Z`  
结论：**本轮仍未到达 Root 验收，但账务完整；停止原因是两名 Agent 的模型响应达到 `maxOutputTokens=8192`，不是死亡、不是 token 总预算耗尽，也不是 `ECONNRESET`。**

## 测试事实

- Fabric 1.20.1 真实 Minecraft：是。
- 双 Agent 真实 LLM：是。
- Observatory native ACK：本轮随机端点、同 run、精确 Agent 集合后开始付费调用。
- 目标：约 200 格自然世界旅行。
- 起点水平距离：A=`204.00`，B=`200.06`。
- 无注入方块、无 Agent teleport、无预置路线/waypoint/task tree。
- 硬上限：1500000 tokens、1200000ms、160 decisions、64 actions、8192 output tokens。
- 实际决策记录：35；实际动作：4。
- 已知账务 token：`839397`。
- `accountingIncomplete=false`，总 token 未到 1500000。
- 两名 Agent 最低生命值均为 20；最低已知氧气均为 19；死亡数为 0。

## 旅行结果

| Agent | 最近存活采样距目标 | 最终采样距目标 | 采样折线下界 | 结果 |
|---|---:|---:|---:|---|
| A | 89.10 格 | 89.10 格 | 132.70 格 | 未到达 |
| B | 79.59 格 | 79.59 格 | 141.35 格 | 未到达 |

采样折线只是被动观测下界，不是精确行走距离。Root verification 未通过，最终结果为 `model_unavailable`。

## 模型停止原因

B 在 `2026-11-11T11:34:07.305Z` 首次触发：

```text
MODEL_OUTPUT_LIMIT
Model response reached the output token limit.
```

A 在 `2026-11-11T11:35:50.964Z` 触发同一原因。两次 usage 都已返回，因此这轮账务仍然完整。

与上一轮相比：

- 上一轮是 A 的 `ECONNRESET` 导致 usage 缺失，GroupBudget fail-closed；
- 本轮是模型输出达到单请求 8192 上限；
- 本轮没有 usage 缺失，也没有触及总 token 上限。

## swim 覆盖情况

本轮模型 context 已看到 swim 工具：

- A：20 次 context 广告
- B：15 次 context 广告
- swim decisions：`0`
- swim actions：`0`
- water samples：A=`0`、B=`0`

模型在目标区域发现大型水体后连续执行 terrain query 和短程 navigate，但没有选择 `swim`。因此本轮验证了工具暴露和模型看到工具，尚未验证模型在自然河流中主动调用 swim。

## 已完成的真实动作与协作

- 两名 Agent 都创建并提交了共享旅行计划。
- 双方均 claim 了 travel task。
- 双方发送并消费了实际位置、进度和路线消息。
- A/B 都完成真实 navigate action，所有已完成动作返回 succeeded。
- A 一次 route preview 因 Pathfinder timeout 返回了明确反馈；模型随后改为地形查询和短程导航。
- 没有死亡、复活或自动重试。

## 证据

- [原始 summary](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/summary.json)
- [离线分析](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/run-analysis.json)
- [完整事件流](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/events.jsonl)
- [完整轨迹](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/trajectory.jsonl)
- [轨迹回放](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/replay.html)
- [静态轨迹图](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/trajectory.svg)
- [最终 Observatory 截图](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/after-test.png)
- [清理与恢复核验](../../run/evidence/run_unified-travel-200-2026-11-11T11-25-37-675Z/cleanup.json)

其中事件流、轨迹和服务器/客户端日志保留了本轮真实运行证据；`after-test.png` 是测试结束附近的面板截图，不是 Root 独立验收证明。

## 清理状态

- 服务器已停止。
- Observer 客户端已停止；停止时遇到一次短暂的 WebSocket 端口冲突，随后确认端口监听已清空。
- 原观察端点已恢复为 `http://127.0.0.1:8082/mct/observability/snapshot`。
- 原始客户端 JAR 已恢复，SHA256：`2B75B6299D5983AAC5921D48679CE29E63C3ADCA69E3E4E4A620D83C8DF6DA47`。
- 模型配置 SHA256 保持：`91F8C66E48A63F3F7F9CA6879B5AA4C7FC365E0230374B64BF1D24232C605A71`。
- 监听端口为空。
- 世界和证据目录保留。
- 没有进入 800 格，也没有追加预算。

## 结论与下一步

专用 swim 执行器已经进入模型 context，但连续两轮 200 格自然旅行中，模型都没有实际选择它：上一轮未进入水域，本轮虽然识别到大型水体并反复查询地形，仍然只选择 terrain query/navigate。下一步应优先缩短并压缩单次模型 context，避免 `8192` 输出上限触发；同时可以设计一轮明确存在浅水障碍、仍保持模型自主选择的短程专项测试，先验证模型是否会真正调用 `swim`，再决定是否再次运行完整 200 格或进入 800 格。