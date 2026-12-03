# 800 blocks 测试：状态、计划、导航与 OOM 后续分析

更新日期：2026-11-01。本文分析的是历史运行 `travel-20261101-08-1793465713473-dfb55a8f`，没有重启 Minecraft，也没有开展新一轮 LLM 旅行。

## 证据与复算

- 原始事件：`run/evidence/travel-20261101-08-1793465713473-dfb55a8f/events.jsonl`，22,700 条，2026-11-01 00:55:28 至 01:26:39（Asia/Shanghai）。
- 原始中央日志：`C:/Users/30483/AppData/Local/Temp/claude/mct-llm-test/travel-20261101-08.log`。
- 全过程与时间表：同一证据目录下 `analysis.md`、`audit-events.tsv`、`audit-actions.json`。
- 本次新增汇总：同一目录下 `diagnostics-summary.json`。通过以下命令从事件、中央日志和时间窗内的 prompt 文件重新生成：

```powershell
node tools/mct-mvp/travel-diagnostics.mjs run/evidence/travel-20261101-08-1793465713473-dfb55a8f "$env:TEMP\claude\mct-llm-test\travel-20261101-08.log"
```

## nearby 的语义错误及修复

此前 `!stats`、`!entities` 和 `getFullState` 都把在线名单 `getInGameAgents()` 作为附近 bot。人类玩家走本地距离检查，bot 却跳过检查；这直接解释了日志中相隔数百方块仍声称“都在附近”。

现在附近 bot 必须同时满足：名字在在线 roster 中、对应玩家实体在本人本地实体表中、距离在现有 `getNearbyPlayerNames` 的 64 方块范围内。它表示本地已知实体的距离，**不表示无遮挡视觉确认**。在线名单单独显示为 `Online Bot Roster`，完整状态单独放在 `online.botPlayers`；不提供远处队友坐标。

离线测试覆盖本地 B 距离 4、C 距离 500 的情况：附近只有 B，在线名单仍包含 B/C。修改不证明真实模型今后不会误读，需要在后续实跑中观察。

## 死亡之后的计划效力

已批准计划的成员死亡后，计划立即进入 `review`，`expiration.kind=death`，批准失效。若审议表决正在进行，关闭旧表决并重新审议，避免死亡之前的票继续批准旧承诺。

分工、会面地点和原时间保持可查，死亡成员的到达和任务完成报告撤销；其认领保留为旧约定，不代表还在执行。成员恢复之前不能选择 `keep`、认领工作或提交新的执行批准。恢复后仍须全员明确投票：

- `keep`：确认现有分工和会面地点仍合理，保留认领，从投票通过时重新计算会面期限；已撤销的死亡成员报告不会恢复。
- `revision`：全员同意进入新版本草稿，清空认领和报告，随后修改字段、重新认领、再次批准。

尚未批准的 draft/voting 遇到死亡时，撤销当事人的认领及未完成表决，进入 `needs_revision`。终结计划不会因死亡重新打开。服务器只接收已登录成员本人的死亡/恢复报告，不采集位置；计划状态变化不直接控制其他成员身体动作。

Mineflayer 的 `respawn` 在收到重生数据包时触发，维度切换也会触发；它早于正生命值。恢复上报现在要求先有 `death`，随后有正生命值触发的 `spawn`，避免错误宣布已经恢复。本人也能收到计划失效通知，不能被“调用者已收到命令结果”的普通去重规则漏掉。

会面地点本来就是计划的 `meeting` 字段，不需要另建集合工具。每次决策附带的计划上下文已增加“先读会面地点/时间和分工，再决定是否询问”的指导。新障碍、求助和改约提案仍有通信价值；没有按关键词丢弃消息或自动改写约定。本次历史运行没有计划事件，所以该机制不能被表述为已经改善了这次运行。

## 导航与动作：进一步定位

| 现象 | 可复查证据 | 机制与影响 |
| --- | --- | --- |
| 大量搜索未完成 | `path_update`：partial 4,659，success 937，timeout 17，noPath 6 | `getPathTo` 只取生成器第一片结果，默认每片约 40 ms；即使总预算 1,000 ms，第一片也可能只是 partial。此前“Path not found”把不确定说成不可达。后续实现已改为在总预算内推进生成器，保留真实状态且不自动升级移动权限。 |
| 路径频繁失效 | 2,422 次 path_reset，其中 block_updated 2,231，stuck 109 | 约 92.1% 是已记录的方块更新触发，不能把每次 reset 都算作迷路。放置、挖掘、更新是否破坏当前路径，需要结合因果事件与搜索规模。success 路径也不等于到达，事件中 goal_reached 为 236 次。 |
| 脱困失败却返回成功 | B：01:00:28，seq 4493；01:16:00，seq 16511 | 两次 `goToSurface` 输出已经包含超时/无法挖 stone，却记录 action.completed。函数忽略 `goToPosition` 的 false 并无条件返回 true。现在透传结果，失败明确报告未到所选表面。 |
| 无法可靠取消 | 19 次 stop_slow；10 次 25 秒强杀 | A 7 次，C 2 次，B 1 次强杀。18 次慢停的 skillStep 为 unknown，另一条在 collectBlock stone: equip tool。现有证据不足以把 18 条全部归因于某一个 await。 |
| 重复尝试没有新增能力 | B 41 次 craftRecipe、44 次 action.failed；无工具挖 stone，工作台不可达 | 认知层需要读到明确失败、缺少工具和局部几何；执行层必须能终止等待。仅增加集合消息或计划不会让一个未结束的动作恢复。 |

后续实现还统一了水平区域／三维目标语义、规划与执行的工具限制、空路径失败判定、导航等待的取消清理，并将自身进展接入 Agent 上下文，见 [NAVIGATION.md](NAVIGATION.md)。尚未改造的执行契约包括：上游工具装备/挖掘/交互异步回调的完整取消，动作实例身份，旧异步动作何时彻底结束，以及超时后是否能够安全开始新动作。不能用离线 smoke 宣称复杂地形中的脱困已经解决。

下一步动作分析应给每个具体 await 记录阶段、进入/退出时间和动作实例 ID，先确定慢停卡在何处；再为对应等待提供取消与清理，并验证取消后无遗留控制、定时器或监听器。路线选择仍应由 Agent 结合自己可感知地形和已批准计划判断。

## OOM：新的排除与定位

中央日志末尾两条 GC 原文的关键量：PID 44756，Scavenge 前后 3945.7 → 3911.4 MB；Mark-Compact 前后 3940.2 → 3892.9 MB，耗时 5933.75 ms；随后 `Ineffective mark-compacts near heap limit` 和 exit 134。

完整 GC 只回收约 47.3 MB、留下约 98.8% 的已用堆，意味着当时大量对象仍被引用/保留。它不是仅凭“分配次数多”就能解释的短暂峰值。日志没有明确的 agent 名字/PID 映射，因此本文不把 44756 确认归属给某一个成员。原生栈也不足以识别具体 JavaScript 对象。

本次进一步确认：

1. **不能把 272,000 token 配置当成实际 prompt 长度。** A/B/C 实际最大输入分别为 42,247 / 42,336 / 57,186 tokens；最大日志中 conversation 字符量分别为 189,362 / 182,406 / 255,026。单份文本规模远低于接近 4 GB 的保留堆，若归因于文本，仍须证明存在大量被保留副本。
2. **历史压缩并没有发生。** 中央日志中的 `Compacting history`、`Storing memories`、`Context length exceeded` 都为 0。因此压缩时 `appendFullHistory` 全量读写虽然是一般性能隐患，却不能作为这次 OOM 的已发生原因。
3. **prompt 日志必须按运行时间窗统计。** 本轮 1,119 个文件共 162,488,726 bytes（约 155 MiB）。此前约 325 MB 的口径过宽，已在原分析中更正。磁盘累计写入量既不是进程常驻内存，也不能当成泄漏对象证据。
4. **寻路与世界数据仍是待查候选。** 当前安装的 pathfinder 默认 searchRadius=-1，A* 保留 open/closed 集合、节点父链和已访问区块；默认 thinkTimeout=5,000 ms 是时间界限，不是对象数量或内存界限。日志的 4,659 个 partial 说明搜索频繁，但没有节点数和堆采样，无法确认是否有异常搜索或被旧动作保留的上下文。
5. **退出传播机制是确定的。** `AgentProcess` 在任一子 agent `code > 1` 时直接 `process.exit(code)`；134 因而终止协调父进程，其他 agent 失去 MindServer 后也会退出。supervisor 没有及时按子树退出停止等待，最终 run.json 的结束时间又晚于最后真实事件。OOM 是结束原因之一，前面的长时间脱困、死亡、分散早已造成任务进展失败。

本次代码只做了可证实的减压与取证：`History.getHistory()` 将 JSON 序列化/反序列化深拷贝改为复制数组与 turn 对象，仍隔离会修改 role/content 的请求格式化；开启 telemetry 时每 10 秒记录 `runtime.memory`，包含 PID、堆/RSS/external/ArrayBuffer、堆限制、历史大小、输出大小、实体/区块数量和相关监听器数量；寻路事件增加 visited/generated 节点数；父进程记录每个 agent 的 PID、开始/退出时间及退出码。遥测只保存标量，不保留 A* context。

这些变更没有证明 OOM 根因已修复。当前历史运行没有 memory 样本或 heap snapshot，不能事后恢复对象引用图。下一次获得实跑授权后，应先观察各 PID 的堆曲线与历史/区块/搜索节点变化；若持续增长，再对相应进程采集堆剖析，定位保留链。进程故障隔离及 supervisor 的提前失败判定仍需单独设计，不能把自动重启造成的新起点当成原实验无缝继续。

## 当前验证边界

离线验证覆盖本地实体距离筛选、计划死亡/恢复/双路径表决、三个独立进程的实际命令/Socket/上下文、历史快照隔离、内存遥测以及表面导航失败的回传。真实 Minecraft 800 blocks 任务、模型主动采用计划的概率、地形脱困成功率和 OOM 长时间稳定性均尚未重新验收。

2026-11-01 本次执行结果：`mct:nearby-state-smoke` 7 项、`mct:plans-smoke` 23 项、`mct:plans-integration-smoke` 13 项、`mct:runtime-memory-smoke` 11 项断言、`mct:context-smoke` 12 项、`mct:agent-kill-smoke` 7 项、`mct:votes-smoke` 16 项、`mct:goal-vote-smoke` 17 项通过。命令解析 10 项和状态采集超时测试通过；`git diff --check` 无空白错误。agent-kill-smoke 的 127.0.0.1:1 连接拒绝是离线初始化测试的预期输出，没有连接实际 Minecraft 服务器。
