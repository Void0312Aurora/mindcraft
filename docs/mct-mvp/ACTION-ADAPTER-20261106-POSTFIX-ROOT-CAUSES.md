# Post-fix 生存复测根因分析

分析对象：`coord-action-20261106-postfix`

原始证据：`run/evidence/coord-action-20261106-postfix/`

## 1. 结论摘要

本轮验证了 action adapter 的若干机制，但完整协调闭环仍未形成：

```text
PlanBook task
→ action pattern match
→ task.started
→ failed/retry
→ pending PlanBook evidence
→ 未进入 verified
```

本轮没有 `coordination.task.heartbeat`、`coordination.task.action_completed` 或 `coordination.task.verified`。

主要原因不是 telemetry 丢失，而是：

1. 采集 action 在真实世界中快速返回失败，未持续到 heartbeat 周期；
2. 成功的 `craftRecipe`/`givePlayer` 等 action 出现在 task lease 过期之后，未能绑定到 task；
3. PlanBook 的 `blocked` 报告被记录为 pending evidence，但它不是 world_state evidence；
4. RCON scorer 仍未调用 `coordination-record-evidence`；
5. `newAction` 的代码执行停止超时导致 MCT_A 重启。

## 2. 原始量化

| 类别 | 数量 |
|---|---:|
| action.started | 69 |
| action.completed | 37 |
| action.failed | 23 |
| action.interrupted | 7 |
| action.stop_slow | 3 |
| coordination.task.started | 6 |
| coordination.task.failed | 6 |
| coordination.task.retry | 4 |
| coordination.task.lease_expired | 1 |
| coordination.task.heartbeat | 0 |
| coordination.task.action_completed | 0 |
| coordination.task.evidence_recorded | 2 |
| coordination.task.verified | 0 |

Task-bound action label：

```text
action:collectBlocks = 6
```

全部 bound `collectBlocks` action 都以 failed 结束。

全量 action label 分布：

```text
action:collectBlocks   20
action:newAction        13
action:wait             11
action:craftRecipe       8
action:givePlayer        5
action:goToCoordinates   4
action:searchForBlock    4
mode:item_collecting    2
mode:hunting             1
mode:self_defense       1
```

这说明 action matching 已经避免了 `action:wait` 抢占采集任务，但目前只有采集 pattern 与 task-1/task-2/task-3 的 inferred metadata 发生绑定。

## 3. 采集 action 失败根因

`agents.log` 中反复出现：

```text
No oak_log nearby to collect.
Skipped elevated oak_log targets above the current standing level.
Collected 0 oak_log.
```

以及：

```text
No birch_log nearby to collect.
Collected 0 birch_log.
```

对应 action 结果为：

```json
{
  "success": false,
  "interrupted": false,
  "timedout": false
}
```

因此 `task.failed` 的直接根因主要是：

- 目标树种不在当前搜索范围内；
- 目标原木位于当前站立高度以上，被 navigation/collection 策略过滤；
- Agent 随后通过 `searchForBlock` 或 `newAction` 尝试扩大搜索，但 task-bound action 已经快速失败。

这属于真实资源/导航前置条件失败，不是 coordination socket 或 kernel 丢事件。

## 4. Retry 行为分析

MCT_A task-1 的序列：

```text
11:56:29 started action:collectBlocks
11:56:29 failed
11:56:29 retry attempts=1
11:56:32 started action:collectBlocks
11:56:32 failed
11:56:32 retry attempts=2
11:56:32 started action:collectBlocks
11:56:33 failed
```

MCT_B task-2 也出现同样模式：

```text
started
→ failed
→ retry
→ reclaimed
→ started
→ failed
→ retry
```

这证明 bounded retry 已经工作，但当前 retry 只做：

```text
failed → ready → same claimant re-claim
```

没有自动改变：

- 目标树种；
- 搜索半径；
- navigation policy；
- 工具/镐子前置条件；
- 任务描述或 PlanBook revision。

因此相同失败 action 会重复消耗 attempts。

## 5. 为什么没有 heartbeat

heartbeat 周期为 10 秒。

task-bound action 的失败时间都很短：

- MCT_A collectBlocks：约 0–4 秒内失败；
- MCT_B collectBlocks：约 0–7 秒内失败；
- MCT_C collectBlocks：约 0–6 秒内失败。

因此没有任何 task-bound action 跨越 heartbeat 周期。

全局 Agent action 中虽然存在较长的 `newAction`，但它们没有匹配当前 task capability，不能安全地占用该 task lease。这个结果说明当前 heartbeat 缺失符合 action matching 语义，而非 heartbeat 定时器失效。

## 6. 为什么没有 action_completed

全量 telemetry 中存在 37 个 `action.completed`，但没有 coordination `task.action_completed`，原因是两者集合不同：

- 成功完成的主要是 `wait`、`craftRecipe`、`givePlayer`、`goToCoordinates`、`newAction`；
- 它们发生时对应任务 lease 已过期、尚未匹配，或 action pattern 不适用；
- task-bound 的 `collectBlocks` 全部失败。

尤其是 task-3：

- lease 在约 12:00:23 过期；
- C 的 `craftRecipe` 成功 action 在约 12:01:32 之后才出现；
- 此时 task-3 已经没有有效 lease，因此没有 `task.started` 或 `task.action_completed`。

这是当前“lease 过期后等待后续正确 action”的缺口。

## 7. 为什么没有 verified

本轮 2 个 evidence 事件来自 PlanBook `blocked` 报告：

MCT_B：

```text
背包全空且无镐，徒手挖石不掉圆石；MCT_C也缺原木，剩余时间不足以先做木镐再采8圆石
```

MCT_C：

```text
背包全空，无原木也无圆石，无法制作工作台、熔炉和木棍；截止时间已到
```

它们被正确记录为：

```text
plan_report
verificationPending=true
```

但缺少：

```text
world_state verified=true
```

`convo-score.mjs` 只通过 RCON 计算最终评分，没有把评分结果发送到 MindServer 的 `coordination-record-evidence`，所以 CoordinationKernel 没有收到世界证据。

## 8. MCT_A stop_slow 根因

3 次 `action.stop_slow` 全部对应：

```text
action:newAction
step:unknown
```

随后出现：

```text
agent.killed: Code execution refused stop after 25 seconds. Killing process.
```

因此重启问题集中在 generated code action 的停止路径，不是 coordination action start/heartbeat 本身。

当前 stop 流程：

```text
requestInterrupt
→ 等待 action 结束
→ 25 秒后 cleanKill
```

代码 action 卡住时，coordination adapter 只能观察到 action 生命周期，无法打断 coder 内部等待。

## 9. 结论分层

### 已确认通过

- action pattern matching：通过；`wait` 未绑定采集 task；
- task started：真实出现 6 次；
- bounded retry：真实出现 4 次；
- PlanBook blocked report pending evidence：真实出现 2 次；
- lease expiry：真实出现 1 次；
- telemetry ids/parent links：无重复、无 dangling parent。

### 尚未通过

- task heartbeat：没有长时间匹配 action 样本；
- task action_completed：task-bound action 全部失败或 lease 已过期；
- world evidence ingestion：endpoint 存在，但真实 scorer 尚未调用；
- task verified：0；
- action failure 后的语义 replan：尚未根据失败原因改变任务；
- code stop timeout：仍可导致 Agent 重启。

## 10. 后续优先级

### P0：接入真实 world evidence

修改 `convo-score.mjs` 或新增 verifier：

```text
RCON worldCheck()
→ 找到 plan task 对应的目标
→ coordination-record-evidence(world_state)
→ coordination-verify-task
```

至少需要区分：

- task-1 wood collected；
- task-2 cobblestone collected；
- task-3 crafting/placement completed。

### P1：lease expiry 后重新绑定

当任务仍有 PlanBook claimant、lease expired 且 action label 匹配时：

```text
ready + claimant metadata
→ re-claim
→ startTask
```

这样 task-3 在晚到的 `craftRecipe` action 出现时仍可绑定，而不是因为早期等待耗尽 lease 后失去关联。

### P1：失败原因驱动 retry

不同失败原因采用不同处理：

```text
no target nearby
→ 扩大搜索范围 / 改树种 / 更新 navigation policy

missing tool
→ blocked + request prerequisite

navigation timeout
→ retry with alternate policy

code stop_slow
→ interrupt/restart coder path
```

当前 bounded retry 只重复同一 action，信息利用率不足。

### P2：heartbeat 专用长动作验证

增加一个确定性测试 action，持续 15–20 秒并保持 task label 匹配，用于单独验证：

```text
task.started
→ heartbeat × N
→ action_completed
→ world evidence
→ verified
```

不应依赖随机生存任务自然产生这个样本。
