# 统一协调权威 P0/P1（2026-11-09）

## 结论与范围

本轮实施的是此前 A/B/C 拆分中的 **P0/P1 基础收口**：唯一协调权威、任务/租约/证据语义，以及生产执行门禁。允许破坏性 API 变更，没有保留自动回退的第二套生产 Coordinator。

- Mindcraft/MCT 仍提供 AI 陪伴与自主旅行主体；Tellus 提供世界。本轮未修改 Tellus。
- LLM 继续决定理解、信息需求、路线、任务策略与失败调整；程序只提供真实观察、局部搜索、约束检查、执行互斥/取消与世界验收。
- 本轮只开展离线确定性测试和 loopback HTTP/Socket 夹具。既有石质五件套实跑是旧版本历史证据，不等于当前改动已经过真实 MC/LLM 验证。
- A（默认入口通用目标控制器）和 B（模型维护的任务 DAG/分派/恢复闭环）**尚未完成**。现有导航/资源循环已迁入同一权威链，但默认 autonomy goal 仍是导航，资源循环仍只有一个 delivery Task。

## 唯一所有权

```text
ProductionEntry / standalone Launcher composition root
  └─ CoordinationAuthorityService (one per run)
      ├─ CollaborationRuntime (only writable Plan/Task/Lease graph)
      ├─ EvidenceStore + VerificationPolicy
      ├─ command receipts / action admissions / body slots
      └─ messages / inbox / ACK
          ↑ LocalCoordinationPort                 ↑ RPC boundary
          │                                      │ HTTP / Socket
    Agent Runtime / Bootstrap                authenticated host identities
```

生产入口创建一个 authority，并向 Launcher、Bootstrap、Runtime 和 Transport 注入同一实例。Host 对实例不一致直接报错。Bootstrap/AgentRuntime 缺显式协调端口时失败，不自行新建协调状态。

每个 Agent 只保留观察/信念、本地身体调度器和只读协调投影。已移除 Runtime 的 `corePlans/coreTasks/coreVerifications` 等可写副本及独立本地验收器。裸 `AgentRuntime` 仍是内部机械调度组件，不是生产协调入口。

## 身份与版本

- `TaskRef = {runId, planId, taskId}`；同名 taskId 跨计划互不共享。内核键使用 JSON tuple，含冒号 ID 不再碰撞。
- Plan `revision` 是图/定义版本；`stateVersion` 是承诺/生命周期版本。
- Task `specRevision` 是定义版本；`revision/stateVersion` 是状态 CAS。
- Lease `epoch/fence` 是换授权代次；`version` 仅用于续租。续租不推进 Plan/Task 定义版本。
- Runtime `generation` 与 authority `bodyEpoch` 分别约束本地生命周期和世界读取期间的实际动作竞争。
- Core 与协作内核共享 Task 状态词表：`draft/ready/assigned/running/blocked/failed/verified/cancelled`。Action succeeded/completed 不等于 Task verified。

## 统一异步协议

```js
const authority = new CoordinationAuthorityService({runId, members: ['A', 'B']});
const port = new LocalCoordinationPort({authority, identity: {actorId: 'A', roles: ['agent']}});
const result = await port.command({
  commandId: 'request:unique',
  type: 'task.claim',
  ref: {runId, planId, taskId},
  expectedRevision,
  payload: {ttlMs: 30000}
});
```

- 本地/远端共享 canonical command/query 信封与 Promise 语义。写操作返回 `{ok,value?,error?,meta}`。
- actor/roles 来自主机绑定身份，不取模型 payload。Transport 直接持 authority，拒绝固定身份 LocalPort 作为共享 RPC 权威。
- 同 actor+commandId 相同内容共享 pending/completed 回执；不同内容报冲突。入队请求和每次返回值独立快照，调用方突变不污染执行或回执。
- `query:true` 信封严格只读。`command.status` 可查 pending/completed；此回执当前仅在进程内保留，不声称跨重启 exactly-once。

主要命令：`plan.create/commit/revise`、`task.commit/claim/renew/release/start/heartbeat/block/fail/retry/cancel/verify`、`action.admit/started/result/cancel`、`evidence.record`、`message.send/ack`。
主要查询：`coordinator.state`、`plan.get/list`、`task.get/list`、`events`、`command.status`、`message.inbox`。

## 任务与执行门禁

- 创建/修订前完整检查依赖存在性与 DAG，无部分 Plan/Task 写入。
- claim 检查计划成员、所有成员计划承诺、Task owner 承诺、assignee 与依赖 verified。无管理员跳过 assignee 的执行捷径。
- running 失租转 blocked，重新执行必须明确 retry；内核不会自选任务、自动重试或展开生产树。
- `action.admit` 只表示进入 Agent 有界等待队列（最多 32 个 pending），不代表身体已启动、不探测 SDK、不占 bodySlot。
- `action.started` 在真正 SDK 调用前再次检查 TaskRef、lease/fence、Runtime generation、定义版本、唯一身体槽及前一执行的 SDK 排空。
- 一个 TaskAttempt 可包含多个 Action；第二个 Action 不伪造新 TaskAttempt。验收还比较独立 bodyEpoch，捕获同一 Task revision 下的动作竞争。
- 取消/暂停/停止撤销对应意图，保留他人的排队/运行动作。旧动作迟到 result/cancel 只释放自己的槽，不清除后继动作。
- SDK 取消不等于排空，更不等于世界回滚。每个动作保存原端点的 drain probe，端点注销重连不让旧 SDK 被视作已排空。跨 owner 重派也受此门禁约束。
- 活跃 Bootstrap 共享一只引用计数租约时钟；到期检查触发机械撤销与端点通知，停止/释放时撤销时钟引用。
- `Bootstrap.execute` 已退役直接 ExecutionPort 旁路，必须提供 `{taskRef,lease}` 并通过 Runtime admission。整个预造 Runtime 注入入口也已退役。

## 证据与独立验收

- 普通 `append/appendMany/appendReported[Many]` 仅产生 reported evidence；`kind/source/trust/independent` JSON 字段不授信。
- 只有宿主注册的本地 world-reader capability 或显式注册/限域的 verifier service 可建立 observed 来源。网络 `/evidence` 只记录；验收另走 agent `task.verify`。
- EvidenceStore 用进程内标记保存来源，返回深冻结可信视图；store 的 get/all/forTask 保留标记，JSON/复制不保留。
- 批次先全量校验再提交；无效后条、重复 ID、TaskRef/数据别名冲突均无部分插入或序号推进。
- 未观察库存/方块/实体为 unknown/null，明确观察到的空集合才是已知空。源适配器和 WorldEvidenceAdapter 保留 coverage、总量/返回量、truncated 与快照信息；局部前缀不是完整世界。
- Policy 对每项必要事实分别检查作用域、定义版本、主体/维度、时间、置信度、完整性和一致快照；新鲜的无关观察不延长旧必要证据时效。缺失/冲突输出 inconclusive。
- 验收先在权威锁外读取世界，再在同一提交临界区复核 lease、Task/Plan/spec 和 bodyEpoch，之后才原子入库/计算/应用结果。陈旧 IO 不重标为新版本可信证据。
- 模型仅请求验收，不提交可信 verdict、代码或 `verified:true`。内核 verify 还要求 authority 私有能力和完整版本绑定的 proof。
- 当前导航 reached 与资源 goalSatisfied 仍由宿主控制器/独立验收回调派生，不是通用可编辑 GoalContract/predicate 注册体系；该泛化属于后续工作。

## 消息与观测

消息统一存入 authority；`stored`、`received`、`consumed` 分离。连接在线不代表模型已消费。提供 inbox/ACK 原语，但尚未把多 Agent 模型决策消费/分派闭环接齐。

Transport 与 Observatory 仅投影；投影里发布一个 `task.verified` 展示事件不会创建或完成权威 Task。停止 Transport 不销毁仍被 Agent 共用的 authority。

观察追加热路只写原始 ObservationStore，并发送有界的信念投影失效通知；完整 beliefs 在模型取上下文、调用方显式读取或完整 snapshot 时生成。迁移掉性能测试的整个 fakeRuntime 后，1200 次 move 曾暴露 47,175.5ms 的重复全历史归约；改为惰性物化后，同阈值复测 279.8ms（阈值仍为 2000ms），投影 2787 bytes，完整保留 1202 条观察，未裁剪原始事实或放宽断言。

## 兼容退役

- 移除生产 `InMemoryCoordinator` 默认值、导出、位置参数 RPC 与 `coordination-*` 旧别名。
- 退役裸 taskId 身份推断、无 fence 的 renew/start/release/verify、调用方布尔 proof、直接执行旁路和 Runtime 注入旁路。
- 新 API 全异步；旧同步调用方必须 await，不能把 Promise 当 Lease/Task/验收结果。
- 世界证据缺失/裁剪现在可能是 null/partial/inconclusive；不得以 `[]` 冒充完整。
- 显式原语 real-* 探针仅迁移执行上下文并作语法核验；未重新实跑。生产默认无 goal 仍不启动自主任务。

## 离线验收与保存

执行：`node tools/mct-rewrite/run-stone-regression.mjs`（发现全部 `*-smoke.mjs`）。最终完整验收：58 文件全部退出 0，证据目录 `run/evidence/stone-set-regression-2026-11-09T03-33-56-156Z/`，其中 `regression-summary.json` 标记 `offline:true/realMinecraft:false/realLlmInvoked:false`。此前两次失败的回归目录也保留，未通过删测试掩盖。

同批先对全部 `src/mct/**/*.js` 与 `tools/mct-rewrite/*.mjs` 执行 `node --check`，再跑全套 smoke，最后单独执行 `node tools/mct-rewrite/observation-performance-regression.mjs`：1200 moves **259.8ms**、投影 2787 bytes、完整 1202 条观察，原 2000ms 阈值不变，整批退出 0。

关键专项：内核强化 28 场景、验证完整性 41 场景、唯一权威竞争/排空/原子性 **36 场景**、真实 loopback HTTP/Socket、导航/资源循环和实际 running-body 取消后再执行。单 run 的异步世界读取期间即使 Task revision 不变、第二次身体动作已完成，旧读也被 bodyEpoch 拦截且不插入 trusted 证据。

任务前备份差异与未跟踪文件格式审计另存 `run/evidence/unification-audit-20261109/changed-files.json` 和 `whitespace-check.json`；未将整个既有脏工作树误算为本轮改动。

本轮开始前已在 `%TEMP%/mindcraft-unification-20261109-102920` 保存源码、测试、文档和 git 状态基线；未 reset/clean/提交/推送，未覆盖已有世界或历史实跑证据。失败回归输出也保留作审计。当前实现是内存权威；跨进程灾难恢复、通用模型任务 DAG、根 GoalContract 最新满足性/持有约束及真实多人生命周期仍待后续实现和独立验收。
