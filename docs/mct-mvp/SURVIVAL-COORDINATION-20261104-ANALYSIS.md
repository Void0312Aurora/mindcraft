# 生存短程协调测试复盘

记录时间：2026-11-04（北京时间）

## 1. 测试身份

- run：`coord-short-20261104-b`
- 环境：`ordinary-survival-1.20.1`
- Minecraft：127.0.0.1:25587
- RCON：25576
- MindServer：8082
- Agent：MCT_A、MCT_B、MCT_C
- 时长：约 5.7 分钟
- 终止原因：time_limit
- 死亡：0
- 重启：0

原始证据：`run/evidence/coord-short-20261104-b/`

## 2. 最终世界状态

- 工作台：`18,99,30`
- 箱子：`19,99,31`
- 箱子内木棍：4
- 熔炉：未发现
- `task_done=false`

因此短程任务部分完成，但没有达到完整目标。

## 3. 可见的 Agent 行为

### 3.1 形成了角色分工

最终批准的 plan-2 明确分工：

- MCT_A：采集原木并交给 MCT_C
- MCT_B：挖圆石并交给 MCT_C
- MCT_C：合成、放置工作台/熔炉/箱子

事件中可见：

- MCT_A claim task-1
- MCT_B claim task-2
- MCT_C claim task-3
- MCT_A 报告采集并多次交付原木
- MCT_B 报告挖出 9 个圆石并在集合点附近交付
- MCT_C 尝试合成和放置工作台、箱子、熔炉

### 3.2 Agent 会对资源缺口进行协商

MCT_B 明确报告没有镐子，无法挖圆石，并向 MCT_C 请求使用 MCT_A 的原木制作木镐。

这是一项可观察的行为变化：Agent 不只是重复动作，而是将动作失败转化为团队资源请求。

### 3.3 出现了资源竞争与租约拒绝

资源事件：

- `resource.claimed`：61
- `resource.released`：51
- `resource.denied`：2

两次拒绝均为已有 Agent 预留目标：

- MCT_B 请求已被 MCT_C 预留的木材
- MCT_B 请求已被 MCT_A 预留的工作区目标

这说明现有 resource claim 层在真实世界中确实影响了 Agent 的目标选择。

### 3.4 计划生命周期发生了真实变化

PlanBook 事件：

- 创建计划：3
- 取消重复计划：2
- 最终批准：1
- task done 自报：2
- 计划过期：1
- keep 续期：1
- 到达集合点：2

计划在集合期限到期后进入 review，随后 Agent 选择 keep 并续期，说明计划层能响应时间约束，而不是静态停留在 approved。

## 4. 运行量化指标

| 指标 | 结果 |
|---|---:|
| telemetry events | 2,818 |
| decisions | 190 |
| model calls | 186 |
| actions | 89 |
| interrupted actions | 8 |
| processed turns | 76 |
| dropped messages | 0 |
| group messages | 23 |
| group delivery | 46/46 |
| messages with reply_to | 21/23 |
| mixed-sender turns | 3 |
| deaths | 0 |
| process restarts | 0 |
| longest action gap A/B/C | 60s / 52s / 41s |
| A 超过 60s 的 gap | 1 |

模型调用成本记录约为 `$0.0796`，缓存命中率为 `86.0%`。

## 5. 与预期的差异

### 已观察到的变化

- Agent 形成了稳定的采集/挖矿/合成分工。
- Agent 能通过群消息报告工具缺口并请求材料支援。
- resource claim 对目标竞争产生了实际拒绝。
- 计划过期后触发 review，并通过 keep 续期。
- 0 死亡、0 重启、0 丢消息。
- 工作台和箱子被真实放置，箱子中有 4 根木棍。

### 未观察到的变化

本轮 `events.jsonl` 中没有任何 `coordination.*` 事件：

- 没有 `coordination task claim`
- 没有 `coordination task heartbeat`
- 没有 `coordination task verify`
- 没有 `coordination barrier`

因此，本轮验证的是现有 PlanBook + ResourceClaim 的真实生存行为，而不是新 CoordinationKernel 被 Agent 自动使用后的行为。

当前架构仍是：

```text
LLM → 现有 !plan / resource claim / group message
```

而不是：

```text
LLM → TaskSpec → lease/heartbeat → evidence verify → barrier
```

## 6. 失败原因

1. MCT_B 初始没有镐子，圆石任务被延迟。
2. MCT_C 成功放置工作台和箱子，但熔炉始终未出现在最终世界状态。
3. 计划 meeting deadline 到期后才进行 keep，消耗了短测剩余时间。
4. MCT_A 有一个 60 秒动作间隔，说明资源采集/交付后仍存在动作调度空窗。
5. 任务完成仍使用 PlanBook 自报，未接入真实 inventory/block evidence 的 CoordinationKernel verify。

## 7. 结论

短程生存任务显示出可见的团队协作行为，尤其是角色分工、资源请求、资源租约冲突和计划续期。

但这些变化主要来自既有 PlanBook、群消息和 ResourceClaim，不能归因于新 CoordinationKernel。新内核在真实 Agent 运行中尚未被自动调用。

当前结论：

```text
真实生存 Agent 协作：部分成功
可见团队行为：有
计划/资源层行为：有
TaskSpec/lease/heartbeat/evidence/barrier 自动接入：尚未发生
最终任务完成：失败（缺少熔炉）
```

## 8. 下一步

优先实现一个协调适配层：

1. PlanBook task claim 自动创建对应 CoordinationKernel task。
2. Agent action start/complete 自动映射到 task start/heartbeat。
3. inventory、block、position 事件生成 evidence。
4. PlanBook 的 task done 先进入 evidence-pending，而不是直接视为完成。
5. meeting 到期时自动创建 barrier 或结构化 revision task。
6. 再运行同一短程任务，对比 `coordination.*` 事件、verified 比例和熔炉完成率。
