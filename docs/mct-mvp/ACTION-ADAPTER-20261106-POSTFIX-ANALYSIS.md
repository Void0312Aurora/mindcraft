# Action Adapter 修复后真实生存复测

记录时间：2026-11-06（北京时间）

## 1. 测试身份

- run：`coord-action-20261106-postfix`
- 环境：`ordinary-survival-1.20.1`
- Agent：MCT_A、MCT_B、MCT_C
- action matching：启用
- bounded retry：启用
- world evidence endpoint：启用
- 运行时间：8.7 分钟
- 终止：time_limit
- 死亡：0
- MCT_A 重启：1 次

原始证据目录：`run/evidence/coord-action-20261106-postfix/`

## 2. 最终世界结果

- `task_done=false`
- 工作台：无
- 熔炉：无
- 箱子：无
- 箱子木棍：无

评分：`run/evidence/coord-action-20261106-postfix/final-score-before-stop.json`

运行记录：`run/evidence/coord-action-20261106-postfix/run.json`

原始事件：`run/evidence/coord-action-20261106-postfix/events.jsonl`

## 3. Coordination 生命周期统计

| 事件 | 数量 |
|---|---:|
| `task.created` | 24 |
| `task.cancelled` | 21 |
| `task.ready` | 3 |
| `task.claimed` | 7 |
| `task.started` | 6 |
| `task.failed` | 6 |
| `task.retry` | 4 |
| `task.lease_expired` | 1 |
| `task.evidence_recorded` | 2 |
| `task.heartbeat` | 0 |
| `task.action_completed` | 0 |
| `task.verified` | 0 |

## 4. 修复效果

### 4.1 Wait 不再抢占采集任务

本轮 action lifecycle 中没有出现此前的：

```text
action:wait → 采集任务 lease
```

已观察到的 task action label 主要是：

```text
action:collectBlocks
```

说明 action pattern matching 已生效，wait action 没有直接占用采集 task。

### 4.2 Bounded retry 已生效

本轮出现：

```text
task.failed = 6
task.retry = 4
task.claimed = 7
```

例如 MCT_A 的 task-1 连续经历：

```text
started
→ failed
→ retry
→ claimed
→ started
→ failed
→ retry
→ claimed
→ started
→ failed
```

这证明失败 action 会在 `maxAttempts` 范围内重新进入 ready 并由原 claimant 重新 claim。

### 4.3 Evidence ingestion 已生效

本轮出现 2 个：

```text
coordination.task.evidence_recorded
```

两者都保持：

```text
verificationPending=true
```

说明 PlanBook 自报被记录为待验证 evidence，而不是直接完成任务。

## 5. 尚未形成的闭环

本轮仍没有出现：

```text
coordination.task.heartbeat
coordination.task.action_completed
coordination.task.verified
```

原因表现为：

1. 采集 action 反复失败，导致 bounded retry 消耗 attempts；
2. 没有 action 持续超过 10 秒并稳定进入 heartbeat；
3. 没有成功 action 进入 `completeAction`；
4. RCON scorer 的世界结果尚未自动提交为 `world_state verified=true`；
5. failed task 的 evidence 仍停留在 pending 状态；
6. MCT_A 在约 105 秒时因代码停止超过 25 秒而重启。

## 6. 运行指标

- messages：19
- group delivery：`38/38`
- processed turns：57
- decisions：142
- actions：67
- interrupted actions：7
- telemetry events：3,550
- duplicate ids：0
- dangling parents：0
- deaths：0
- restarts：MCT_A 1 次
- MCT_A 最大 action gap：215 秒
- MCT_B 最大 action gap：112 秒
- MCT_C 最大 action gap：84 秒
- model calls：139
- cache hit rate：87.8%
- model cost：约 `$0.057`

## 7. 与修复前对比

修复前的 `coord-action-20261106-live`：

- `task_done=true`
- 世界目标完成
- `task.started=3`
- `task.retry=0`
- `task.heartbeat=0`
- `task.verified=0`
- 出现 wait action 绑定风险

修复后的 `coord-action-20261106-postfix`：

- `task_done=false`
- 世界目标未完成
- `task.started=6`
- `task.retry=4`
- wait 不再抢占采集任务
- `task.heartbeat=0`
- `task.verified=0`

因此本轮确认了匹配和 retry 机制真实生效，但任务完成率下降，主要瓶颈转移到采集 action 本身失败、代码停止超时和世界 evidence 自动提交缺失。

## 8. 清理

已执行 profile cleanup：

```text
allClean=true
ordinary-survival-1.20.1 running=false
```

## 9. 下一步

下一阶段应优先处理：

1. 采集 action 失败原因分类，避免同一错误重复消耗 attempts；
2. 将 `action.failed` 原因与 task capability mismatch、导航失败、工具缺失区分开；
3. 增加一个持续超过 heartbeat 周期的确定性 action，验证 heartbeat 实链路；
4. 将 `convo-score` 的 world result 接入 `coordination-record-evidence`；
5. world result 满足目标后自动调用 `coordination-verify-task`；
6. 对 MCT_A 的代码停止超时单独处理，避免 Agent 重启遮蔽协调结果。
