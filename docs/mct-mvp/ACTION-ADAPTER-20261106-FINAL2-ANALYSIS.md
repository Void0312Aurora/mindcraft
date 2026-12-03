# 最新协调修复最终生存复测

测试：`coord-action-20261106-final2`

## 结果

- 运行时间：8.7 分钟
- `task_done=false`
- 工作台：1 个
- 熔炉：0
- 箱子：0
- 死亡：0
- MCT_B 重启：1
- 清理：`allClean=true`

评分：`run/evidence/coord-action-20261106-final2/final-score-before-stop.json`
事件：`run/evidence/coord-action-20261106-final2/events.jsonl`

## 生命周期结果

| 事件 | 数量 |
|---|---:|
| `task.started` | 6 |
| `task.failed` | 5 |
| `task.retry` | 4 |
| `task.lease_expired` | 1 |
| `task.heartbeat` | 1 |
| `task.action_completed` | 1 |
| `task.evidence_recorded` | 1 |
| `task.verified` | 0 |

本轮第一次在真实生存运行中观察到：

```text
task.started
→ task.heartbeat
→ task.action_completed
```

对应 MCT_B 的 task-2：

```text
13:16:14 task.started action:collectBlocks
13:16:24 task.heartbeat
13:16:31 task.action_completed
```

这证明 heartbeat、action completion 和 lease 续租链路已经真实工作。

## World evidence 结果

最终世界目标没有完成：

```text
crafting_table: 1
furnace: 0
chest: 0
```

因此 `convo-score` 正确返回：

```json
{
  "coordination_evidence": {
    "attempted": false,
    "reason": "world_not_done_or_token_missing"
  }
}
```

没有向 verified task 写入错误的世界证据，`task.verified=0` 符合当前世界结果。

## 修复效果

相对 `coord-action-20261106-postfix`：

| 指标 | post-fix | final2 |
|---|---:|---:|
| task_done | false | false |
| task.started | 6 | 6 |
| task.retry | 4 | 4 |
| task.heartbeat | 0 | 1 |
| task.action_completed | 0 | 1 |
| task.verified | 0 | 0 |
| world crafting_table | 0 | 1 |
| world furnace | 0 | 0 |
| world chest | 0 | 0 |

改善点：

1. 真实 heartbeat 已出现；
2. 真实 action_completed 已出现；
3. MCT_B 的采集任务在 lease 过期/重试后重新 claim 并成功完成 action；
4. lease rebind 路径有真实运行证据；
5. scorer 在世界目标未完成时保持 evidence 未发布。

尚未解决：

1. 资源前置依赖仍然导致最终世界目标失败；
2. MCT_B 的成功采集没有自动转化为 task-2 的 world evidence；
3. task-3 没有完成工作台/熔炉/箱子全链路；
4. MCT_B 仍发生一次重启；
5. final2 的 PlanBook revision 在测试结束前尚未再次批准完成，因此没有触发最终 verifier。

## 运行指标

- messages：19
- group delivery：`34/34`
- processed turns：67
- dropped：2
- decisions：145
- actions：68
- interrupted：5
- telemetry events：2,983
- duplicate ids：0
- dangling parents：0
- MCT_B restart：1
- model calls：142
- cache hit rate：86.7%
- model cost：约 `$0.0678`

## 结论

本轮已经证明最新 action lifecycle 修复有效：

```text
匹配 action
→ retry/reclaim
→ task.started
→ heartbeat
→ action_completed
```

但真实任务完成率仍受资源前置和 Agent 重启影响。`verified` 没有出现不是 verifier 失效，而是 RCON 世界状态尚未满足完整目标，scorer 按预期没有发布 world evidence。
