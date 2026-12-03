# Action Adapter 真实生存复测

记录时间：2026-11-06（北京时间）

## 1. 测试身份

- run：`coord-action-20261106-live`
- 环境：`ordinary-survival-1.20.1`
- Agent：MCT_A、MCT_B、MCT_C
- 运行时间：9.1 分钟
- 终止原因：`task_done`
- action adapter：启用
- `MCT_COORDINATION=1`
- telemetry：启用

原始证据目录：`run/evidence/coord-action-20261106-live/`

## 2. 最终世界状态

本轮真实任务完成：

- `task_done=true`
- 工作台：`19,99,29`、`21,99,32`
- 熔炉：`20,99,32`
- 熔炉与工作台相邻：true
- 箱子：`18,99,30`
- 箱子内木棍：4

评分文件：`run/evidence/coord-action-20261106-live/final-score-before-stop.json`

运行记录：`run/evidence/coord-action-20261106-live/run.json`

原始事件：`run/evidence/coord-action-20261106-live/events.jsonl`

Agent 日志：`run/evidence/coord-action-20261106-live/agents.log`

## 3. Coordination 事件统计

| 事件 | 数量 |
|---|---:|
| `coordination.task.created` | 32 |
| `coordination.task.cancelled` | 32 |
| `coordination.task.ready` | 3 |
| `coordination.task.claimed` | 3 |
| `coordination.task.started` | 3 |
| `coordination.task.heartbeat` | 0 |
| `coordination.task.action_completed` | 0 |
| `coordination.task.failed` | 3 |
| `coordination.task.evidence_recorded` | 4 |
| `coordination.task.verified` | 0 |

本轮第一次在真实 Agent 运行中出现完整的 action start 事件：

```text
plan-1.r6:task-1 → MCT_A → action:collectBlocks
plan-1.r6:task-2 → MCT_B → action:wait
plan-1.r6:task-3 → MCT_C → action:collectBlocks
```

## 4. 已验证的 action adapter 效果

### 4.1 Action start 已与 mirrored task 关联

三个 PlanBook claimant 都成功获得 coordination task 和 lease，随后真实 Agent action 自动生成 `coordination.task.started`。

这证明：

```text
PlanBook claim
→ mirrored task
→ lease
→ AgentTelemetry actionStarted
→ coordination task started
```

链路已经在真实服务器中生效。

### 4.2 Action failure 已被记录

三个任务都记录了 action failure：

- MCT_A：`action_failed`
- MCT_B：`action_interrupted`
- MCT_C：`action_failed`

这说明 action adapter 能将真实 ActionManager 的结束状态传入协调层，而不是只保留 PlanBook 的自报状态。

### 4.3 PlanBook 自报已进入 evidence pending

出现 4 个 `coordination.task.evidence_recorded`，但全部保持：

```text
verificationPending=true
coordination.task.verified=0
```

因此本轮没有把 `!plan done` 直接当成世界完成事实。

## 5. 尚未形成的闭环

本轮没有出现：

```text
coordination.task.heartbeat
coordination.task.action_completed
coordination.task.verified
```

主要原因是当前 Agent 的实际 action 很短或被中断，三个 mirrored task 在 action 结束时进入 `failed`，没有进入成功完成路径。

另外，当前 `recordEvidence()` 允许在 failed task 上追加 PlanBook report，因此 evidence 会保留为 pending，但后续必须先 retry/reassign 才能再次 verify。这一语义需要在后续适配层中明确化。

## 6. 任务结果与前一轮比较

### 前一轮扩展测试

`coord-expanded-20261106-adapter`：

- 8.7 分钟
- `task_done=false`
- 工作台、熔炉、箱子均为空
- `coordination.task.started=0`
- lease expiry=3

### 本轮 action adapter 测试

`coord-action-20261106-live`：

- 9.1 分钟
- `task_done=true`
- 工作台、熔炉、箱子均完成
- `coordination.task.started=3`
- lease expiry 未出现
- `coordination.task.verified=0`

本轮结果明显改善，但现有证据不能把世界任务完成完全归因于 action adapter。适配层确定改善的是：

```text
任务动作生命周期的可观察性：改善
lease 长时间悬挂：本轮未出现
世界目标完成：本轮成功
Coordination verified：仍未形成
```

## 7. 运行指标

- messages：26
- group delivery：`52/52`
- processed turns：94
- decisions：222
- actions：114
- interrupted actions：10
- telemetry events：4,566
- duplicate ids：0
- dangling parents：0
- deaths：0
- Agent restart：MCT_C 1 次
- MCT_C restart 原因：代码执行停止超过 25 秒
- model calls：220
- model cost：约 `$0.0997`
- cache hit rate：87.9%

虽然任务完成，但 MCT_C 仍出现一次强制重启，action adapter 尚未解决代码动作停止超时问题。

## 8. 当前问题

1. action adapter 会把 Agent 的第一个 assigned task 绑定到 action，但该 action 不一定语义上属于该 PlanBook task；本轮 MCT_B 的 `action:wait` 就是一个例子。
2. action 失败后任务进入 failed，但没有自动触发 retry 或重新选择 Agent。
3. 没有足够长的 action 运行到 10 秒 heartbeat 周期，因此 heartbeat 未被真实观测到。
4. PlanBook evidence 在 failed task 上仍可追加，后续 verify 会被状态限制，需要显式 retry。
5. world verifier 尚未自动把工作台、熔炉、箱子状态转换成 `world_state verified=true` evidence。
6. 任务完成仍由 `convo-score` 的 RCON 评分确认，CoordinationKernel 自身没有进入 verified。

## 9. 清理

测试结束后执行 profile cleanup，结果为 `allClean=true`；服务器最终状态为 `running=false`。

## 10. 下一步

优先处理三个问题：

1. 为 PlanBook task 增加 task capability/action label 匹配，避免 `wait`、聊天或无关动作抢占任务 lease；
2. failed task 自动进入结构化 retry/replan，而不是只留下 pending evidence；
3. 将 RCON/telemetry 世界评分适配为 `world_state` evidence，在任务完成后真正调用 `verifyTask()`。

之后再进行一次相同任务复测，目标是同时看到：

```text
coordination.task.started > 0
coordination.task.heartbeat > 0
coordination.task.action_completed > 0
coordination.task.evidence_recorded > 0
coordination.task.verified > 0
```
