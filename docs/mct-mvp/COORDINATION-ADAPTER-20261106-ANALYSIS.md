# 扩展生存协调适配层测试复盘

记录时间：2026-11-06（北京时间）

## 1. 测试身份

- run：`coord-expanded-20261106-adapter`
- 环境：`ordinary-survival-1.20.1`
- Minecraft：127.0.0.1:25587
- Agent：MCT_A、MCT_B、MCT_C
- 实际运行：8.7 分钟
- 终止：time_limit
- 死亡：0
- 重启：0
- 丢失消息：0

原始证据目录：`run/evidence/coord-expanded-20261106-adapter/`

## 2. 最终评分

- `task_done=false`
- 工作台：无
- 熔炉：无
- 箱子：无
- 箱子木棍：无
- decisions：120
- actions：69
- interrupted actions：5
- processed turns：48
- group messages：15，投递 `30/30`
- telemetry events：3,270
- duplicate ids：0
- dangling parents：0
- deaths：0
- process restarts：0
- model calls：119
- model cost：约 `$0.0992`
- cache hit rate：`85.5%`

最终评分文件：`run/evidence/coord-expanded-20261106-adapter/final-score-before-stop.json`

## 3. PlanBook → CoordinationKernel 镜像结果

本轮第一次在真实 Agent 运行中观察到适配层事件：

| 协调事件 | 数量 |
|---|---:|
| `coordination.task.created` | 18 |
| `coordination.task.ready` | 3 |
| `coordination.task.claimed` | 3 |
| `coordination.task.lease_expired` | 3 |
| `coordination.task.cancelled` | 15 |
| `coordination.task.evidence_recorded` | 0 |
| `coordination.task.verified` | 0 |

最终批准的计划为 `plan-1.r5`，三个任务分别被镜像并认领：

```text
plan-1.r5:task-1 → MCT_A → lease-1
plan-1.r5:task-2 → MCT_B → lease-2
plan-1.r5:task-3 → MCT_C → lease-3
```

三个 lease 同时建立，随后在约 3 分钟后全部过期。没有 action adapter 调用 `startTask()`，也没有 heartbeat，因此 lease expiry 是预期结果。

## 4. 已验证的新增行为

### 4.1 计划 revision 会产生新的 coordination task

本轮先后出现多个 PlanBook revision。旧 revision 的 coordination task 被取消，新 revision 的 task 被创建，例如：

```text
plan-1.r2:task-1 → cancelled
plan-1.r3:task-1 → cancelled
plan-1.r4:task-1 → cancelled
plan-1.r5:task-1 → ready/claimed
```

这证明 revision 隔离和旧任务清理在真实 MindServer telemetry 中生效。

### 4.2 Approved plan 的 claimant 自动获得 lease

最终计划批准后，三个 PlanBook claimant 都自动映射为 coordination claimant。这个行为此前只在 smoke 中验证，本轮已在真实 Agent 运行中出现。

### 4.3 旧 PlanBook 自报不会伪造 verified

本轮没有 `plan.done`，因此没有产生 pending evidence。适配器统计显示：

```text
plan.done = 0
coordination.task.evidence_recorded = 0
coordination.task.verified = 0
```

此前的 server smoke 已验证 `!plan done` 会进入 evidence pending，而不会直接进入 verified。

## 5. 关键缺口

本轮暴露出 action adapter 尚未接入：

```text
PlanBook claim
→ CoordinationKernel lease
→ [缺失] startTask
→ [缺失] heartbeat
→ Agent action
→ [缺失] world evidence
→ [缺失] verifyTask
```

结果是：

1. lease 可以创建，但无法随动作启动自动转为 running；
2. action 运行期间没有 heartbeat；
3. 3 个 lease 在约 3 分钟后全部过期；
4. Agent 的实际采集/合成动作没有和 coordination task 建立生命周期关联；
5. 本轮最终世界目标全部未完成；
6. 适配层目前能约束承诺的有效期，但尚未提升任务完成率。

## 6. Agent 行为观察

与前一轮相比，本轮没有完成工作台、箱子或熔炉目标：

- 前一轮 5.7 分钟：工作台和箱子完成，箱子有 4 根木棍；
- 本轮 8.7 分钟：三个目标均为空。

本轮仍有可见的群消息和 PlanBook 行为，但 Agent 大量在原木搜索、等待材料和计划调整中消耗时间。MCT_C 的最长动作间隔约 344 秒，MCT_A/B 也分别有 3/4 次超过 60 秒的动作间隔。

因此当前适配层的真实效果是：

```text
协调状态可观察性：明显提高
lease 失效检测：已生效
任务执行闭环：尚未形成
任务完成率：本轮未改善
```

## 7. 清理结果

测试结束后已运行 profile cleanup。服务器状态为 stopped，管理器报告 `allClean=true`；没有保留本轮 Minecraft 测试进程。

## 8. 下一步

优先实现最小 action adapter：

1. 当 Agent action 开始时，根据当前 PlanBook task/claim 调用 `startTask()`；
2. 在 action heartbeat 或 telemetry tick 中调用 `heartbeat()`；
3. action 完成时记录 action result，但不直接 verify；
4. inventory、block、position 观察器生成 `world_state` evidence；
5. 只有 `verifyTask()` 成功后才允许协调任务进入 `verified`；
6. lease 过期后将对应 action 标为 stale/blocked，并通知 Agent 重新规划；
7. 再运行同一 8 分钟任务，比较 lease expiry、verified 数量和世界完成率。
