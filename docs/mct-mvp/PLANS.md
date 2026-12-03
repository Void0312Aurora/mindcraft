# Agent 共同计划

计划保存 Agent 提出的目标、分工、认领、会面约定和表决。它不读取其他
Agent 的位置、背包或动作，不指派工作，也不调用移动或停止动作。
这里的生命周期属于计划记录，不是强制 Agent 进入某种行为状态。

## 最小工具与必要性

| 命令 | 用途与必要性 |
| --- | --- |
| `!createPlan(objective, tasks, meeting, meet_after_seconds)` | 建立可共同查阅的结构化提案；分工描述用 `|` 分隔。也可用空 tasks、meeting 提出有原因和复审期限的空计划，复用相同表决链路。 |
| `!plans` | 读取当前版本、认领者、缺口和本人声明；避免依赖被压缩的旧对话。 |
| `!plan(plan_id, revision, operation, task_id, reason)` | 用一个入口认领、撤回、提交、报告与结束；身份固定为调用者，不能代替其他 Agent 承诺。 |
| `!revisePlan(plan_id, revision, objective, tasks, meeting, meet_after_seconds, reason)` | 完整替换提案，明确撤销旧版本的承诺与表决。 |

批准直接复用现有 `!vote`，没有增加另一套投票命令。

## 始终存在的计划状态

Agent 登录时即登记计划状态，尚未创建任何计划也会返回 `unassessed`，其中
`plan: null`、`decision_required: true` 和待判断起始时间明确存在。这不是已经
同意“暂时无计划”，也不会因为读取或重连而推迟待判断时间。每次模型决策都使用
MindServer 推送并在本地保存的当前计划板，普通和缓存提示布局都附加当前状态，
不依赖历史摘要。

模型在 `unassessed` 时先判断是否需要协作计划：可以提出工作草稿，也可以提出
明确的限时空计划。系统不会拦截新的身体任务，也不会因为尚未创建计划而停止已有
动作；状态会在提示中明确显示，agent 自己决定何时建立计划。查询、通信、投票、
停止及直接来自用户的命令都可继续使用。这个入口约束不替 Agent 编写目标、分工或
会面地点，也不把自主行动改成脚本流程。

显式空计划沿用已有工具，不增加专用命令：

```text
!createPlan("尚需了解任务，暂不约定共同分工", "", "", 120)
!plan("plan-1", 1, "submit", "", "请表决这段限时空计划")
```

这里 objective 是原因，tasks 与 meeting 同时为空，期限是批准后到复审的真实
秒数。允许 1–300 秒，服务端校验这个有限窗口；空计划也必须由全部参与者明确
投赞成票才生效。草稿／投票中不能表述为已获批的空计划，空计划也没有工作认领
或会面报告。到期或主动 `expire` 后进入 `review`；`keep` 必须再次全员投票才
能延长，`revision` 必须全员投票才进入草稿，随后可用 `!revisePlan` 转为工作
计划。任何参与者已有当前决策时，不能叠加相冲突的空计划来覆盖它。

最后一项当前计划完成或取消，或成员被修订移出最后一项计划时，状态立即回到
`unassessed` 并记录新的待判断时间；历史记录继续保留。日志中的 `planning.required`
记录登录／终态产生的待判断事件，计划变更继续使用 `plan.*`。状态更新通知与
已有计划通知合并，不按固定时间反复发送催办消息。

`!plan` 的操作：

- `claim` / `release`：认领或撤回自己的某一项分工。
- `submit`：检查分工覆盖后，打开批准表决；此操作不自动投赞成票。
- `expire`：由参与者提前结束一个已批准计划，进入到期审议；不会停止任何身体动作。
- `keep` / `revision`：在到期审议中分别请求延长当前版本或进入草稿修订；两者都打开全员明确赞成的表决。
- `done` / `blocked` / `reopen`：报告自己认领分工的完成、受阻或重新开展。
- `arrived` / `leave`：报告自己已到达或已离开会面地点。
- `complete`：所有认领者报告完成、所有参与者报告会面后，记录计划完成。
- `cancel`：提议者取消计划；提议者离线超过宽限期后，其他参与者也可取消。

非分工操作的 `task_id` 使用空字符串。报告必须带本人说明；重复相同
报告不会重复广播。操作需要精确版本，过期版本会返回最新计划供重新判断。

## 分工与批准

每项分工初始无人认领，允许多人认领同一项，也允许一个 Agent 认领多项。
命令创建的每项分工至少需要一人；服务端 API 的 `min_agents` 可以要求更多人。
任何必需分工没有达到人数要求，都不能提交表决。提议中夹带的认领名单不会生效。

批准表决使用 `kind: plan_approval`、`subject: planId@revision`；到期审议表决使用
`kind: plan_review`、`subject: planId@revision:review:keep|revision`。两者都采用
所有参与者明确赞成的规则。`no` 或 `abstain` 都不构成对这份协作承诺的同意；
原有普通表决和结束目标表决的弃权语义保持原样。计划表决没有自动截止时间，
提议者可通过现有 `!closeVote` 撤回；审议表决撤回后仍停留在 `review`，成员
可以重新选择 `keep` 或 `revision`。

批准意味着该版本可作为共同约定。执行、暂停、回头、帮助队友仍由 Agent
自主选择；没有因为尚未批准或尚未创建记录而禁止身体动作。

## 会面地点与时间

会面地点必须由 Agent 明确填写为坐标或团队已知地标。服务器不提供真实队友
位置，也不自动填充集合点。

坐标形式可使用 `area(x,z,radius)`（水平区域，高度不限），或
`position(x,y,z,radius)`（要求高度的三维脚下格）。服务端校验这些形式并保存
`meeting_target`，所有成员的计划上下文显示同一目标语义。原有地标文字继续
允许，但须由 Agent 确认其高度与范围，不会自动猜成坐标。导航命令的对应模式、
策略与限制见 [NAVIGATION.md](NAVIGATION.md)。到达仍是自报，不会自动读取世界验证。

`meet_after_seconds` 表示**批准后多少真实秒在最终地点会面**，包括工作及返回
耗时；批准时固定为 UTC 时间戳并显示给各成员。这个时间不是 Minecraft 世界
刻数，也不是从草稿创建时计时。到期后计划进入 `review`，不强制集合；成员必须
通过 `keep` 或 `revision` 发起审议表决。`keep` 通过后保留原分工、工作和会面
报告，并从表决完成时重新计算下一次会面时间；`revision` 通过后进入新版本
`draft`，清空认领与报告，之后可以用 `!revisePlan` 修改字段并重新认领、批准。
已批准计划也可以用 `expire` 提前进入同一审议流程。

## 版本与断线

- 认领或撤回会增加版本并撤销旧批准；其他成员已有的认领保留，需要重新表决。
- 完整修订会清空所有认领、工作及会面报告，新版本必须重新认领和表决。
- 修订明确以当时在线的 Agent 作为新参与者名单；旧成员也收到被替换的通知。
- 并发操作基于同一旧版本时，只接受先到的变更，另一个操作必须读取新版本再决定。
- 沿用现有 45 秒断线宽限期。超过后删除该成员的认领、撤销批准，保留参与者名单；
  不会通过减少投票人数而让计划自动获批。
- 宽限期内重启 Agent 进程会重新同步计划。超过宽限期后回来，不自动恢复承诺。

记录状态为 `draft`、`voting`、`approved`、`review`、`review_voting`、
`needs_revision`、`completed`、`cancelled`。`review_voting` 的表决只决定
`keep` 或 `revision`，不是批准工作本身；`revision` 之后仍需新的 `voting`。

状态转移的核心路径是：

```text
draft -> voting -> approved
approved --到期或 expire--> review
review --keep--> review_voting --全员 yes--> approved
review --revision--> review_voting --全员 yes--> draft(新 revision)
review_voting --no、abstain、撤回--> review
```

`keep` 和 `revision` 的投票不会替 Agent 移动、停止或自动认领任务。
工作受阻是成员报告，不会自动改变其他成员的行为。

## 死亡与重生

成员死亡会让已批准计划进入 `review`，关闭尚未完成的计划表决，并撤销该成员的到达和工作报告；服务器只记录死亡事实，不记录或广播死亡位置。死亡期间不能选择 `keep`，也不能重新认领或提交执行批准。成员重生后，计划仍停在 `review`，之前的批准不会自动恢复；全员可以投票 `keep` 继续原地点和分工并重新计时，也可以投票 `revision` 进入草稿并重写计划。两种选择都要求全员明确赞成。死亡前的任务认领会保留为旧版本承诺，`keep` 会保留它们，`revision` 会清空并要求重新认领。草稿或初次批准表决阶段发生死亡时，撤销该成员认领及未完成的批准表决，进入 `needs_revision`；此时尚无已批准版本可供延续。

Mineflayer 的 `respawn` 事件只表示收到重生/维度切换数据包，不能当作恢复完成；只有先收到本人的 `death`，再收到正生命值产生的 `spawn`，才向计划板报告恢复。事件调用者由已登录 socket 决定，载荷不能冒充其他成员；重复事件不会重复广播。

决策上下文明确要求先查看计划中的会面地点、时间、分工和本人报告，再决定是否发消息。稳定约定保存在计划字段中；新的受阻、求助、资源变化、改约建议仍由 Agent 判断并通信。系统没有按关键词拦截聊天，也没有自动把聊天中的地点写进计划。

## 三人示例

下列编号仅作示例；实际使用命令返回的计划、版本和表决编号。每次认领后版本
都会变化，不能将第一次读取的版本重复用于后续变更。

```text
A: !createPlan("Prepare travel", "Scout route|Collect food|Handle danger", "area(1,3,6)", 600)
A: !plan("plan-1", 1, "claim", "task-1", "I will scout")
B: !plan("plan-1", 2, "claim", "task-2", "I will collect food")
C: !plan("plan-1", 3, "claim", "task-3", "I will handle danger")
A: !plan("plan-1", 4, "submit", "", "Every task has a claimant")
A: !vote("vote-1", "yes", "I accept my task and the meeting")
B: !vote("vote-1", "yes", "I accept my task and the meeting")
C: !vote("vote-1", "yes", "I accept my task and the meeting")
```

各成员随后自主行动，并用当前版本报告任务和会面。最后由参与者调用 `complete`。
同一项有多个认领者时，需要这些认领者都报告完成，不能由其中一人替其他人完成承诺。

## 上下文、证据与验证边界

每个决策回合都附加计划状态及计划板，包括尚未创建计划的情况，兼容普通与缓存
布局，避免历史摘要丢失承诺。此前空计划上下文被直接省略的缺口已修复；未同步时
也有显式待判断状态，同步失败会标注缓存不能证明批准。状态提示不会变成动作拦截器。
计划推送使用现有系统消息队列；进行中的身体动作不会因为通知被自动中断。
Agent 可以在 talk-only 回合使用计划工具，动作继续执行。通知仍受现有系统队列
调度影响，不保证在长动作中立即触发新的模型回合。

完成和到达都明确标记为**成员自报，未经世界验证**。开启现有 telemetry 后，
`plan.*` 事件保存变更者、原因和计划快照，可在事后与观测数据比较。运行期间不
把观察端的位置数据反馈给 Agent。

和现有 VoteBook 一样，计划只保存在 MindServer 内存中；Agent 进程重启可恢复，
MindServer 重启不会恢复。开启 telemetry 留下的历史是审计证据，不是恢复文件。

验证命令：

```powershell
npm run mct:plans-smoke
npm run mct:plans-integration-smoke
npm run mct:votes-smoke
npm run mct:goal-vote-smoke
```

前两项分别验证规则和三个独立进程的真实命令、Socket、投票及上下文链路。
规则测试覆盖初始待判断、显式空计划校验与全员表决、空计划到期及 keep/revision、
转为工作草稿，以及完成／取消／移出名单后的连续状态。集成测试从未创建计划的
三人登录开始，验证真实解析、Socket、空计划投票、决策前刷新和两种提示布局，
并验证模型在尚未判断时仍能自主行动，以及查询／通信可用。
这些测试不启动 Minecraft、不调用真实模型，因此不证明 Agent 在旅行中会主动
采用计划，也不证明分散或消息数量已改善；这些需要下一次真实运行验收。
