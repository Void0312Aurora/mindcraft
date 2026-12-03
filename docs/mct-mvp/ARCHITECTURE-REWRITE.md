# MCT 目标架构规范：AgentRuntime 重写

> 状态：目标架构（可实施规范）  
> 适用范围：`Game/mindcraft` 的三 Agent MCT MVP 及其后续真实 Minecraft 运行  
> 约束：本规范替换当前并行的 Agent/PlanBook/Coordination 体系；不建立旧接口兼容层，不接受“双轨一段时间”的实现。

## 1. 决策摘要

MCT 重写后的唯一运行抽象是 **AgentRuntime**。每个 AgentRuntime 负责一个 Agent 的生命周期、输入归并、观测快照、信念更新、决策、意图、任务调度、动作执行和证据提交；它不直接暴露 Mineflayer、Socket、模型 SDK 或文件日志给领域对象。

目标数据流只有一条：

```text
外部输入
  -> Observation（发生了什么）
  -> Belief（当前认为世界是什么样）
  -> Decision（基于可见输入选什么）
  -> Intent（希望达到什么效果）
  -> Plan/Task（如何分解、承诺、租约）
  -> Action（一次可取消的执行尝试）
  -> Evidence（执行/世界事实）
  -> Verification（是否满足验收）
  -> Task 状态 / Belief 更新 / 下一轮 Decision
```

任何模型输出、Agent 自报、计划文本、聊天消息都只能产生 `Decision`、`Intent` 或 `plan_report`；它们不能直接产生 `verified`。只有受信任的 Observation 适配器产生的世界证据，经 VerificationPolicy 判定通过后，Task 才能进入 `verified`。

### 1.1 目标架构的硬约束

1. **一个运行时**：一个 Agent 只有一个 `AgentRuntime`、一个输入序列、一个状态归约器和一个 ActionScheduler。不得再由 `Agent`、`SelfPrompter`、`ConversationManager`、`ModeController` 各自启动未协调循环。
2. **结构化边界**：模型可以返回 `Decision`，决策解析器只允许输出结构化 `Intent`；没有“模型文本中出现 `!command` 即执行”的隐式通道。
3. **世界事实与承诺分离**：Observation/ Evidence 是事实侧；Belief/ Decision/ Intent 是推理侧；Plan/Task 是承诺侧；Action 是执行侧；Verification 是判定侧。
4. **单一状态机**：任务、动作、运行时分别有明确状态和合法转移；任何模块不得通过修改另一个模块的字段绕过转移。
5. **服务端拥有身份和协调状态**：Agent 端只能以连接身份读写自己的承诺和执行状态；MindServer/Coordinator 维护跨 Agent 的 Plan、Task、Lease、Barrier 和事件序号。
6. **可追溯**：每个 Observation、Decision、Intent、Task、Action、Evidence、Verification 和 Collaboration message 都有稳定 ID、时间、来源及父 ID；事件可从最终结果反查到输入。
7. **可暂停和可取消**：暂停是运行时屏障，不是停止某个 self-prompt；新的模型请求、消息消费和动作启动均受屏障控制，正在运行的动作必须收到 cancellation signal 并记录结果。
8. **MVP 只支持同次运行恢复**：进程关闭后的持久化恢复不在首版；事件文件用于记录和复盘，不作为自动恢复的事实源。

## 2. 现有仓库证据与重写结论

以下结论来自当前工作树，而非假设。

| 证据 | 当前行为 | 重写结论 |
| --- | --- | --- |
| `src/agent/agent.js` | `Agent` 同时创建 `ActionManager`、`History`、`Coder`、`MemoryBank`、`SelfPrompter`、`NPCController`、`AgentTelemetry`，并接收消息、调用模型、执行命令和处理断线 | 拆成 `AgentRuntime` 编排器，以及独立的 ModelGateway、MessageInbox、ActionScheduler、ObservationStore、EvidenceStore 和 TransportAdapter |
| `src/agent/agent.js` 的 `_turn`/`_talkTurn` | 用 Promise 锁、talk-only 分支和队列调度消息；同一 Agent 内部存在多个决定入口 | 所有输入先进入 Runtime EventQueue，由一个 reducer 按序归并；是否允许并发由 Intent/Action policy 明确决定 |
| `src/agent/action_manager.js` | 负责停止旧动作、设置超时、运行代码、读 `bot.output`，并通过 telemetry 异步通知协调层 | 替换为 `ActionExecutor` + `ActionScheduler`。执行器只接受已批准 Intent，返回结构化 ActionResult；协调生命周期不能 fire-and-forget |
| `src/agent/self_prompter.js` | 独立 ACTIVE/PAUSED/STOPPED 循环，`update()` 会自动重启 loop；`pause()` 只停部分行为 | 删除。以 Runtime 状态机和 `DecisionPolicy` 的 scheduled tick 取代，暂停由统一 RuntimeBarrier 控制 |
| `src/agent/conversation.js` | 每个对话有自己的队列，同时有共享 pending/drain/monitor；消息可在动作中走 talk-only 路径 | 删除 Agent 内部对话状态机。使用统一 `CollaborationBus` 的有序 MessageEnvelope；消息到达只产生 Observation，是否打断由 DecisionPolicy 选择 |
| `src/agent/modes.js` | 每 tick 运行 self-preservation、unstuck、战斗、采集等 mode，mode 可直接 `runAction` 并互相中断 | 删除通用 mode 优先级和隐式抢占；安全/恢复规则作为显式 `ReactivePolicy`，产生高优先级 Intent，仍经 Scheduler 仲裁 |
| `src/agent/library/full_state.js` | 直接从 bot、conversation 和 modes 拼出混合状态 | 变成 `MinecraftObservationAdapter`，只采集可观察世界事实；对话、活动和“当前认为”字段不得伪装成世界 Observation |
| `src/mindcraft/plans.js` | PlanBook 保存自由文本任务、claim、done、arrived 和投票；文档已明确它“不读位置、不验证世界” | 删除 PlanBook 作为运行时真源。计划、任务、承诺、报告和到达都使用统一领域类型；成员报告只是 Evidence candidate |
| `src/mindcraft/coordination/kernel.js` | 已有清晰的 TaskSpec、Lease、Action heartbeat、Barrier、Evidence matcher 和任务状态，但仍是独立内存内核 | 保留其经过验证的状态语义，改造成 `Coordinator` 的唯一 Task/Lease/Barrier 实现，并将 VerificationPolicy 与事件接口设为显式依赖 |
| `src/mindcraft/coordination/plan_adapter.js` | 把 PlanBook 镜像成 Coordination Task；旧计划和新任务并行，旧 report 仅 `evidence_pending` | 删除。不得镜像或双写；统一 Coordinator 直接接收 Plan revision 并生成 Task DAG |
| `src/mindcraft/mindserver.js` | 同时承载 Socket hub、VoteBook、PlanBook、CoordinationKernel、资源租约、遥测和 HTTP verifier | 保留为传输/会话宿主，移除领域决策；注入 Coordinator、CollaborationBus 和 EvidenceVerifier |
| `src/observability/agent_telemetry.js`、`telemetry_store.js` | 事件有 `schema_version`、`id`、`parent_ids`、`action_id`、`goal_id`、`path_id`；事件写 JSONL 并提供有界 snapshot | 保留为 `EventSink`/`RunRecorder` 实现。Telemetry 是事件投影，不能反向修改运行时状态 |
| `src/agent/library/navigation.js` 与 `NAVIGATION.md` | 导航已统一目标判定、策略、预览、执行、停止和进度字段；`surface` 约束造成 `maxDrop=3` 末段不可达 | 将导航作为一个可取消 `NavigationAction`；预览只能报告候选，不得自动升级 policy；失败必须生成 Evidence 和可重规划的 Intent |
| `COORDINATION-ADAPTER-20261106-ANALYSIS.md` | 真实运行曾出现 18 个镜像任务、lease 过期 3 次，但没有 `startTask`、heartbeat 或 world evidence | 目标验收必须覆盖完整 `claim -> start -> heartbeat -> action result -> world evidence -> verify`，不能只验收可观察的 lease |
| `ACTION-ADAPTER-20261106-FINAL2-ANALYSIS.md` | 已观察到真实 `task.started -> heartbeat -> action_completed`，但 `task.verified=0`，原因是世界目标未完成且没有自动 world evidence | 重写后 Action 完成仍不等于 Task 完成；必须有独立世界证据采集器和可解释 Verification 结果 |
| `OBSERVABILITY.md` | 事件类型已经覆盖 state/message/decision/action/world/run，且强调不能把旁观画面代替记录 | 将这些事件作为统一领域事件的投影；保留 `runId`、序号、父链和有界 payload |
| `TEST_PLAN.md` | 暂停要求覆盖模型入口、消息、自主循环、动作和玩家/世界物理，当前 `SelfPrompter.pause()` 不足 | 目标 Runtime 必须用 all-agent barrier 完成暂停确认；UI 只显示实际 barrier 状态 |

## 3. 领域对象与不变量

所有类型放入无外部依赖的 `src/runtime/domain/`（实现阶段可拆文件，但不改变边界）。领域类型只使用 JSON 可序列化值、注入时钟和纯函数；不得 import Mineflayer、Socket.IO、模型 SDK、Express 或 Node 文件 API。

### 3.1 Observation：发生过的可观察事实

```ts
interface Observation<T = unknown> {
  id: string;                 // runId + monotonic sequence，跨 Agent 唯一
  runId: string;
  agentId: string | null;     // null 表示世界级事实
  kind: ObservationKind;      // self_state | nearby | world_event | message_received | ...
  observedAt: number;
  worldTick: number | null;
  source: ObservationSource;  // minecraft | collaboration | runtime | verifier
  payload: T;
  parentIds: string[];
  freshnessMs: number | null;
}
```

Observation 的 `payload` 是适配器看到的内容，例如 `getFullState()` 中的 position、health、hunger、inventory、nearby 和 cave；它不包含 `belief`、模型结论或“应该做什么”。Observation 是追加事件，不原地覆盖；同一事实的最新视图由 ObservationStore 按序归约。

首批 Observation 类型：

- `self_state`：位置、维度、生命、饥饿、世界时间、背包摘要、装备；
- `world_event`：入夜、天亮、受伤、死亡、复活、拾取、消耗、区块/地形变化；
- `navigation`：目标、路径状态、重置、抵达、取消、超时；
- `message_received` / `message_delivered`：协作信封及投递结果；
- `action_result`：ActionExecutor 返回的结构化结果；
- `runtime_event`：连接、暂停、恢复、重启和错误。

### 3.2 Belief：带来源和有效期的当前判断

```ts
interface Belief<T = unknown> {
  id: string;
  subject: string;             // self、task、resource、teammate 等
  predicate: string;           // e.g. resource.available
  value: T;
  sourceObservationIds: string[];
  confidence: number;          // [0, 1]，不是世界真值
  observedAt: number;
  validUntil: number | null;
  status: 'current' | 'stale' | 'contradicted' | 'unknown';
}
```

BeliefBuilder 只读 Observation，并在冲突时保留冲突记录；不能把“成员说已到达”“Action success”直接提升为 `world.goal_reached=true`。Decision 输入必须标注 Belief 的 confidence/freshness，过期 Belief 只能触发重新观察或保守 Intent。

### 3.3 Decision：一次可审计的选择

```ts
interface Decision {
  id: string;
  agentId: string;
  createdAt: number;
  triggerObservationIds: string[];
  beliefIds: string[];
  model: { provider: string; name: string; requestId: string | null } | null;
  output: { textRecorded: boolean; text?: string; structured: unknown };
  selectedIntentIds: string[];
  rejectedIntentIds: string[];
  parseStatus: 'accepted' | 'rejected' | 'repair_required';
}
```

Decision 只描述“本轮选了什么”，不记录或声称获得不可验证的内部思维。模型文本可按本地配置脱敏；结构化 `output` 必须经过 schema validator。解析失败不得执行，改为 `repair_required` 或产生等待/观察 Intent。

### 3.4 Intent：期望效果，不是命令字符串

```ts
interface Intent {
  id: string;
  decisionId: string;
  agentId: string;
  kind: 'navigate' | 'collect' | 'craft' | 'place' | 'share' |
        'observe' | 'communicate' | 'wait' | 'stop' | 'replan';
  objective: string;
  target: Record<string, unknown>;
  priority: number;
  preconditions: Predicate[];
  expectedEffects: Predicate[];
  policy: { navigation?: 'walk'|'dig'|'build'|'dig_build'; timeoutMs?: number };
  supersedes: string[];
  expiresAt: number | null;
  status: 'proposed' | 'admitted' | 'scheduled' | 'running' | 'succeeded' |
          'failed' | 'cancelled' | 'expired';
}
```

Intent 是唯一进入 Scheduler 的模型产物。Scheduler 只能根据 runtime state、Belief、Task lease 和安全 policy 接受/拒绝 Intent；Intent 不能持有 bot、socket、Promise 或任意生成代码。`!goToCoordinates` 等旧命令语法不再是领域接口，CLI/聊天若保留，仅作为外部输入解析为 Intent。

### 3.5 Collaboration：跨 Agent 的事实传输和承诺协调

```ts
interface MessageEnvelope {
  id: string;
  runId: string;
  sender: string;
  recipients: string[];         // 明确列表，禁止隐式全员
  channel: 'direct' | 'group' | 'system';
  sentAt: number;
  replyTo: string | null;
  parentIds: string[];
  body: { kind: 'info'|'request'|'proposal'|'ack'|'report'; text?: string; data?: unknown };
  delivery: 'queued'|'delivered'|'processed'|'dropped';
}
```

`CollaborationBus` 只负责鉴权、顺序、去重、投递和 ack；不读取世界、不启动动作、不修改 Task。`Proposal` 交给 `Coordinator` 形成 Plan revision；`report` 只能成为 Evidence candidate。消息不因 Agent 正在 Action 中而旁路调用模型；它按 Runtime 输入队列进入下一次 Decision。

### 3.6 Plan、Task、Action：三个不同时间尺度

**Plan** 是团队对目标、参与者、任务 DAG、会面目标和期限的一次版本化承诺：

```ts
interface Plan {
  id: string;
  revision: number;
  objective: string;
  members: string[];
  tasks: string[];               // Task IDs
  meeting: MeetingTarget | null;
  status: 'draft'|'proposed'|'approved'|'review'|'superseded'|'cancelled';
  approval: ApprovalRecord | null;
  createdAt: number;
  updatedAt: number;
}
```

**Task** 是可领取、可租约、可验证的最小工作单元。`dependencies` 必须形成 DAG；只有依赖 Task 全部 `verified` 才能 `ready`。`acceptance` 是 VerificationPolicy 的声明，不是 Agent 自报。

```ts
interface Task {
  id: string;                    // planId.rN:taskId
  planId: string;
  planRevision: number;
  objective: string;
  capabilities: string[];
  dependencies: string[];
  preconditions: Predicate[];
  acceptance: Predicate[];
  priority: number;
  deadlineAt: number | null;
  maxAttempts: number;
  attempt: number;
  state: TaskState;
  assignee: string | null;
  lease: Lease | null;
  actionId: string | null;
  evidenceIds: string[];
  blockedReason: string | null;
  failureReason: string | null;
  revision: number;
}
```

**Action** 是一次具体执行尝试，与 Task 一对一绑定到该 attempt：

```ts
interface Action {
  id: string;
  intentId: string;
  taskId: string | null;
  label: string;
  startedAt: number;
  lastHeartbeatAt: number;
  timeoutAt: number | null;
  status: 'starting'|'running'|'completed'|'failed'|'interrupted'|'timed_out';
  result: ActionResult | null;
  cancellation: { requestedAt: number; reason: string } | null;
}
```

Action 完成只能说明执行器报告完成或失败；它永远不能单独让 Task `verified`。

### 3.7 Evidence 与 Verification

```ts
interface Evidence {
  id: string;
  runId: string;
  kind: 'world_state'|'action_result'|'observation'|'plan_report'|'barrier'|'error';
  source: 'minecraft_observer'|'action_executor'|'collaboration'|'runtime'|'external_verifier';
  subjectId: string;             // Task/Action/Agent/Plan
  observedAt: number;
  worldTick: number | null;
  payload: Record<string, unknown>;
  parentIds: string[];
  trust: 'observed'|'reported'|'derived';
}

interface VerificationResult {
  taskId: string;
  verified: boolean;
  missing: Predicate[];
  conflicts: Evidence[];
  usedEvidenceIds: string[];
  checkedAt: number;
  verifier: string;
}
```

`EvidenceStore.append()` 只追加；`VerificationPolicy.check(task, evidence)` 是纯函数，返回 `VerificationResult`。`world_state` 必须来自 Minecraft/RCON/受信任观察器，包含检查所需的 `task_id`、实际位置/库存/方块/实体等 bounded facts。`plan_report`、`message`、模型输出、Action success 属于 `reported` 或 `derived`，不能满足需要世界事实的 acceptance。

## 4. 状态机规范

### 4.1 AgentRuntime 状态机

```text
created
  -> booting -> connecting -> synchronizing -> ready
ready -> observing -> deciding -> admitting_intent -> scheduling -> executing
executing -> observing                 (Action completed; evidence pending)
executing -> blocked                    (Action failed, lease lost, or safety block)
blocked -> deciding                    (replan required)
ready/observing/deciding/scheduling/executing -> pause_requested
pause_requested -> paused              (all owned actions cancelled/interrupted and acked)
paused -> resuming -> observing
任何非终态 -> stopping -> stopped
任何阶段 -> failed                      (non-recoverable runtime fault)
```

不变量：

- `deciding` 时最多一个 active model request；模型返回晚于 pause barrier 的结果只能缓存为 stale Decision，不能执行。
- `executing` 时最多一个 body Action；talk/消息不能绕过 Scheduler 启动第二个 body Action。
- `paused` 时不得创建模型请求、消费待处理协作消息、启动/续租 Action；旁观读取可以继续。
- `stopped` 不自动重启自身；Supervisor 是否创建全新 Runtime 是外部生命周期决策，并产生新的 process identity。
- Runtime 只通过 reducer 改状态；Adapter 回调先转换为事件，不直接改状态字段。

### 4.2 Task 状态机

采用现有 `CoordinationKernel` 已验证的状态集合，但它成为唯一实现：

```text
draft -> ready -> assigned -> running -> verified
                 |          |           
                 |          +-> blocked -> ready
                 |          +-> failed  -> ready (attempt < maxAttempts)
                 |          +-> cancelled
                 +-> cancelled
failed -> cancelled (attempt exhausted or explicit cancel)
verified / cancelled = terminal
```

- `draft -> ready`：Task schema 有效、DAG 无环、所有 dependencies 为 `verified`。
- `ready -> assigned`：Coordinator 为一个 Agent 建立 Lease；Plan claim 只能提出候选，不等于 assigned。
- `assigned -> running`：ActionScheduler 真实开始匹配的 Action，并绑定 `actionId`、`leaseId`、`revision`。
- `running -> blocked/failed`：取消、超时、heartbeat stale 或执行错误，必须带 reason 和 Evidence。
- `running/assigned/ready/failed -> verified`：只有 VerificationPolicy 满足 acceptance；必要时允许 verifier 直接检查 `failed` 的后置世界事实，但不跳过记录失败。
- Lease 到期释放 assignee/action 并回到 `ready`；正在运行的 Action 记录 `stale`/`interrupted`，不得继续写入旧 revision。

### 4.3 Plan 状态机与 revision

```text
draft -> proposed -> approved -> review -> approved
       |             |             +-> superseded -> draft (new revision)
       +-> cancelled
approved -> superseded (任何修订、成员死亡、成员离线、目标失效)
```

Plan revision 变更会取消旧 revision 的未终态 Task，并以新 ID `plan-id.rN:task-id` 建立新的 DAG。禁止把旧 Task 的 lease、claims、reports 或 arrivals 自动带入新 revision。成员死亡/断线只产生 Observation 和 Plan disruption；Coordinator 按 policy 使 approval 进入 review，不能偷偷删 voter 或自动重新分配承诺。

### 4.4 Barrier 状态机与暂停

```text
waiting -> released
waiting -> failed (deadline)
```

暂停使用一个 run-level `all_of` Barrier，成员为所有 AgentRuntime 加上世界冻结确认。流程：

1. `RunController` 写 `pause_requested`，阻止新的 Decision/Intent admission。
2. 每个 Runtime 取消消息消费和模型入口，向 ActionExecutor 发 cancellation；每个 Action 必须产生 interrupted/cancelled Evidence。
3. Runtime 发 `agent.pause_ack`，确认无 active Action、无待执行 Intent、无会继续执行的模型结果。
4. WorldAdapter/服务端发 `world.pause_ack`，确认世界 tick、玩家物理和生存消耗冻结。
5. Barrier `released` 后运行状态为 `paused`，观察读取和历史查询仍可用。
6. 恢复按相反顺序解除 barrier，重新采集 Observation、刷新 Belief，再产生新 Decision；不续跑被中断的 Action。

## 5. 运行时职责与接口

### 5.1 AgentRuntime 编排接口

```ts
interface AgentRuntime {
  start(): Promise<void>;
  dispatch(event: RuntimeInput): void;
  requestPause(reason: string): Promise<PauseAck>;
  resume(): Promise<void>;
  stop(reason: string): Promise<void>;
  snapshot(): RuntimeSnapshot;
}
```

Runtime 内部固定顺序：

```text
EventQueue
  -> RuntimeReducer
  -> ObservationStore.append
  -> BeliefBuilder.reconcile
  -> Collaboration inbox merge
  -> DecisionPolicy.evaluate
  -> IntentValidator/admission
  -> Coordinator task/lease lookup
  -> ActionScheduler
  -> ActionExecutor adapter
  -> EvidenceStore.append
  -> VerificationPolicy.check
  -> Coordinator transition
  -> EventSink.publish
```

每轮只允许一个 reducer commit；耗时模型请求、寻路和 Mineflayer 操作在 adapter worker 中运行，但结果必须带 generation/revision，过期结果丢弃并记录 `stale_result`。

### 5.2 Adapter 契约

- `WorldAdapter`：连接 Mineflayer/RCON，输出 Observation，提供 `freeze/resume` 和 Action primitives；不认识 Plan/Decision。
- `ModelGateway`：输入已裁剪的 `DecisionContext`（Observation/Belief/Plan view/Collaboration view），输出结构化 Decision；不得获得 bot/socket 句柄。
- `CollaborationTransport`：Socket.IO 只实现连接、身份、消息、Coordinator RPC 和事件广播；不能让 socket handler 直接调用 skill。
- `ActionExecutor`：把 Intent 映射到有限 capability，例如 `navigate`、`collect`、`craft`、`place`、`share`、`observe`；执行前校验 policy/preconditions，执行中 heartbeat/cancel，结束返回 ActionResult。
- `WorldEvidenceAdapter`：从库存、方块、位置、实体和世界时间读取 bounded facts；不得读取模型上下文；独立于 ActionExecutor。
- `EventSink`：写 `events.jsonl`、内存 snapshot 和观察端广播；只订阅事件，不改变任何状态。
- `Supervisor`：保留 `src/process/agent_process.js` 的进程管理职责，但只启动/停止 Runtime 入口；重启后是新 process identity，旧 run 不伪装成恢复。

### 5.3 DecisionContext 的最小组成

```ts
interface DecisionContext {
  currentObservation: Observation[];
  currentBeliefs: Belief[];
  activePlan: Plan | null;
  availableTasks: Task[];
  ownIntent: Intent | null;
  ownAction: Action | null;
  collaboration: MessageEnvelope[];
  constraints: { paused: boolean; deadlineAt: number | null; capabilities: string[] };
}
```

`DecisionContext` 不包含其他 Agent 的私有世界状态；队友位置/背包只有在对方明确发送并被记录为 Collaboration message 时可见。`full_state` 的“online bots”与 nearby 事实必须分开标注，不能把服务器注册列表当成邻近世界事实。

## 6. 依赖方向与模块布局

### 6.1 唯一允许的依赖图

```text
runtime/domain (纯类型、状态机、谓词)
        ^
runtime/observation  <- adapters/world, adapters/collaboration
        ^
runtime/belief       <- observation
        ^
runtime/decision    <- belief, collaboration-view, plan-view
        ^
runtime/intent      <- decision, policy
        ^
runtime/coordination <- plan/task/lease/barrier, evidence/verification
        ^
runtime/execution   <- intent, coordination lease, adapters/world
        ^
runtime/evidence    <- observation, execution result, verification
        ^
runtime/orchestrator (AgentRuntime)
        ^
transport/mindserver, process/supervisor, observability/event-sink
```

更具体地说：

- `domain` 不依赖任何上层；
- `Observation` 不依赖 `Belief`、`Decision` 或 `Task`；
- `Belief` 只依赖 Observation；
- `Decision` 只依赖 Belief、当前 Plan/Task view 和 Collaboration view；
- `Intent` 只依赖 Decision 与 policy；
- `Coordinator` 管理 Plan/Task/Lease/Barrier，并接受结构化 Intent 的 admission，不调用模型和 Minecraft；
- `Execution` 依赖 Intent、Task lease 和 WorldAdapter，不反向依赖 Decision 或 Conversation；
- `Evidence` 可由 Observation/Action/外部 verifier 产生；`Verification` 依赖 Evidence 和 Task acceptance，不依赖模型文本；
- `Telemetry/EventSink` 订阅领域事件，不能被任何事件写回状态；
- `mindserver`、Socket、Express、文件系统和模型 SDK 只能出现在 adapters/transport/infrastructure；
- 禁止任意领域模块 import `agent`, `bot`, `socket`, `settings` 全局对象或 `process.exit()`。

### 6.2 建议目标目录

```text
src/runtime/
  domain/              # Observation, Belief, Decision, Intent, Plan, Task, Action, Evidence
  state/               # RuntimeReducer, TaskMachine, PlanMachine, BarrierMachine
  observation/         # ObservationStore, BeliefBuilder
  decision/            # DecisionPolicy, DecisionContext, schema validator
  intent/              # IntentValidator, admission rules
  collaboration/      # MessageEnvelope, CollaborationBus interface, views
  coordination/       # Coordinator, LeaseBook, TaskGraph, VerificationPolicy
  execution/           # ActionScheduler, ActionExecutor interface, cancellation
  evidence/            # EvidenceStore, WorldEvidenceAdapter interface
  agent_runtime.js     # 唯一 AgentRuntime facade
src/adapters/
  minecraft/           # Mineflayer/Pathfinder/auto-eat/resource claims
  model/               # existing src/models/* behind ModelGateway
  collaboration/       # Socket.IO transport
  observability/       # JSONL and HTTP snapshot
src/process/           # Supervisor only
```

目录是实施建议，不要求一次移动所有物理文件；但新代码必须遵守上述 import 方向。迁移中不得新增对旧模块的引用。

## 7. 删除/替换边界（旧系统退役）

这是重写，不是兼容升级。完成目标架构后，以下模块必须从运行时入口和生产构建中删除；不得保留“临时并行”或由 adapter 隐藏双写。

| 删除/退役 | 唯一替换 |
| --- | --- |
| `src/agent/agent.js` 中的巨型 Agent 生命周期、消息/模型/命令/动作编排 | `src/runtime/agent_runtime.js` |
| `src/agent/action_manager.js` | `runtime/execution/ActionScheduler` + `ActionExecutor` |
| `src/agent/self_prompter.js` | `DecisionPolicy` 的 tick/schedule + Runtime 状态机 |
| `src/agent/conversation.js` | `runtime/collaboration/CollaborationBus` + Runtime EventQueue |
| `src/agent/modes.js` 的通用 tick mode、隐式中断和全局 `_agent` | `ReactivePolicy` + 高优先级 Intent + Scheduler 仲裁 |
| `src/mindcraft/plans.js`、`src/mindcraft/votes.js` 作为计划真源 | `Coordinator` 的 Plan revision/Approval/Task DAG |
| `src/mindcraft/coordination/plan_adapter.js` | Coordinator 直接生成 Task，不做镜像 |
| `src/agent/commands/plans.js`、`commands/coordination.js` 的散落命令 API | 一个结构化 `Intent/CoordinatorCommand` schema；外部输入先鉴权再入 EventQueue |
| `!command` 文本作为模型到执行器的隐式协议 | Decision schema -> IntentValidator -> ActionScheduler |
| `src/agent/library/full_state.js` 的混合状态快照 | `MinecraftObservationAdapter` + BeliefBuilder |
| ActionManager 直接调用 `mindserver_proxy` 的异步 action adapter | Coordinator/ActionScheduler 的同步生命周期端口；网络失败产生明确 runtime/evidence 事件 |
| PlanBook 的 `done/blocked/reopen/arrived` 自报终态 | `Evidence` + `VerificationResult`；自报只能记录 `reported` |
| telemetry 事件反向驱动任务状态 | 领域事件先由 Runtime/Coordinator 产生，EventSink 只投影 |

以下能力保留，但必须降级为受限 Adapter/Capability，不再是领域层：

- Mineflayer、Pathfinder、collectblock、pvp、auto-eat 和现有 `library/skills.js` 的具体动作实现；
- 模型供应商实现 `src/models/*`，统一挂在 `ModelGateway` 后；
- `src/process/agent_process.js` 的 spawn/restart 监督；
- `src/mindcraft/mindserver.js` 的 Socket.IO/HTTP 会话、身份鉴权、静态观察端和资源锁传输；
- `src/observability/agent_telemetry.js`、`telemetry_store.js` 的事件记录能力，但事件 schema 改为消费统一领域事件；
- `History`/`MemoryBank` 作为 DecisionContext 的可选持久化/上下文存储；它们不得成为事实源或绕过 Belief。

### 7.1 明确禁止的“兼容做法”

- 保留 PlanBook 并把每次变更镜像到 Coordinator；
- 同时让 `SelfPrompter` 和新 Runtime 产生 Decision；
- 让 `ConversationManager` 继续直接调用 `agent.handleMessage`；
- 让 `ActionManager` 继续直接执行模型返回的任意代码；
- 让 `task.action_completed`、`plan.done` 或 `agent.arrived` 自动写 `verified`；
- 通过共享可变 `agent`、`bot` 或 module singleton 让新旧系统互相发现状态；
- 用 telemetry/replay 模拟世界真值，或让观察端写回运行时；
- 为旧命令维持语法兼容而恢复隐式 action/goal 语义。

## 8. 实施顺序

每阶段结束必须删除前一阶段被替代的入口，避免双轨。

1. **Domain contract**：实现 schema、ID、谓词、事件 envelope、Runtime/Task/Plan/Barrier 状态机和转移表；纯 Node 单测覆盖所有合法/非法转移。
2. **Reducer/runtime shell**：实现 EventQueue、RuntimeReducer、pause barrier、generation/revision 丢弃规则；先用 fake adapters，不连接 Minecraft。
3. **Observation/Belief**：将 `full_state` 和导航事件接入 MinecraftObservationAdapter；实现 freshness、confidence、冲突和有界快照。
4. **Decision/Intent**：把 ModelGateway 输出改为结构化 schema；IntentValidator 拒绝未知 capability、缺失 precondition、旧 revision 和 paused 状态。
5. **Coordinator**：从 `CoordinationKernel` 移植 Task/Lease/Barrier 语义；实现 Plan revision 直接建 DAG、依赖环检查、claim/start/heartbeat/retry/cancel。
6. **Execution**：将导航、采集、合成、放置、分享等 skill 封装为 ActionExecutor；Action 的 start/heartbeat/finish 与 Coordinator 在同一个 runtime 事件链中完成。
7. **Evidence/Verification**：实现世界观察器和 verifier；验证库存、方块、位置、生命/死亡、会面和跨任务依赖；删除 PlanBook adapter。
8. **Collaboration/transport**：MindServer 只传输 MessageEnvelope 和 Coordinator RPC；所有 socket handler 经过 Runtime/Coordinator port；删除旧 conversation/plans/votes 入口。
9. **Observability**：把统一领域事件投影到 `events.jsonl`、HTTP snapshot、Fabric observer；事件字段保留 `run_id/sequence/id/parent_ids`，旁观端只读。
10. **真实三 Agent 验收**：短程资源任务 -> 跨昼夜旅行 -> 800 blocks 旅行。每次复跑只调整一个变量；报告模型调用、消息、动作、证据、验证、死亡、重启和清理指标。

## 9. 验收标准

### 9.1 静态边界验收

- `git diff --check` 通过；文档、源码和事件 JSONL 无空白/编码错误。
- `src/runtime/domain` 可在没有 Mineflayer、Socket.IO、模型密钥和 Minecraft 服务端时被导入和测试。
- 生产入口只创建一个 `AgentRuntime`；代码搜索确认 `SelfPrompter`、`ConversationManager`、`PlanBook`、`PlanCoordinationAdapter` 和旧 `ActionManager` 不在运行时 import 图中。
- 领域层无 `process.exit()`、`bot`、`socket`、网络请求和文件写入。
- 同一 run 中所有跨对象 ID 唯一；所有引用的 parent ID、task ID、action ID 和 revision 可解析或明确标记 unknown。

### 9.2 纯离线契约验收

1. **Observation/Belief**：输入状态、消息、导航和死亡事件后，产生有序 Observation；过期/冲突事实不会被当作 current truth。
2. **Decision/Intent**：有效结构化 Decision 只产生 schema 合法 Intent；文本、未知命令、缺 capability、过期 revision 和 paused 状态均不进入执行。
3. **Task DAG**：重复 ID、依赖缺失、依赖环、未验证依赖均被拒绝；依赖验证后才 `ready`。
4. **Lease/action**：双 Agent claim 只有一个成功；start 必须绑定 lease/action/revision；heartbeat 可续租；stale/expiry 可回收；旧 action 的晚到结果被丢弃。
5. **Evidence/Verification**：`plan_report`、消息、模型输出和 Action success 不能单独满足 `world_state` acceptance；缺证据返回 missing；证据满足全部谓词才产生 `verified`。
6. **Plan revision**：修订取消旧 revision 未终态 Task，不继承 claim/lease/report/arrival；新 revision 的 Task ID 和事件 parent 正确。
7. **Collaboration**：重复 message 幂等；明确 recipients；reply_to/parent_ids 可追踪；消息不会绕过 Runtime 直接执行或并行调用模型。
8. **Pause**：暂停屏障释放前，三 Runtime、动作执行器和世界适配器均 ack；barrier 未释放时 UI 不能显示“已暂停”；恢复后只重新观察和规划。
9. **Event replay**：同一输入事件序列得到相同 reducer snapshot；重放不会产生新的外部 Action 或 Verification。

### 9.3 集成/真实世界验收

- 运行三个 Agent 的短程任务，事件链必须出现：

  ```text
  observation
  -> decision.requested/completed
  -> intent.admitted
  -> task.claimed
  -> task.started
  -> action heartbeat(s)
  -> action result
  -> world_state evidence
  -> verification result
  -> task.verified
  ```

- 只出现 `task.started -> heartbeat -> action_completed` 而没有 world evidence/verification，判定为“执行链通过、任务闭环失败”，不能记为成功。
- 资源竞争中，同一资源簇只能有一个有效 lease；释放、死亡、断线、超时后其他 Agent 能重新选择。
- 三 Agent 在一次运行中暂停：世界 tick、玩家物理、生存消耗、模型入口、消息消费和 Action 均停止；恢复后同一 `runId` 继续追加，旧 Action 不续跑。
- 真实旅行验收至少记录全员抵达、过夜、食物变化/补给、协作改变行动、掉队/死亡/复活、重启、最终 verification 和清理结果；未覆盖项必须明确写 `not covered`。
- 800 blocks 场景不得把 `surface maxDrop=3` 的末段过滤误报为执行器卡住；若地形策略排除节点，Observation/Evidence 必须记录 rejection reason，Decision 必须能选择重新勘察、调整 policy 或改路线。
- 端到端失败必须可按 `runId -> event sequence -> parent_ids` 定位到输入、Belief、Decision、Intent、Task、Action、Evidence 和 Verification；不能只剩自由文本日志。

### 9.4 现有检查到目标检查的映射

迁移完成后，现有 smoke 的语义保留但入口改为 Runtime：

- `mct:telemetry-smoke`、`mct:agent-telemetry-smoke`、`mct:telemetry-bridge-smoke`：改测统一 EventSink、父链和 run 隔离；
- `mct:navigation-smoke`：改测 NavigationAction 的 policy、取消、预览/执行一致性和 Evidence；
- `mct:resource-claims-smoke`、`mct:resource-claims-server-smoke`：改测 Coordinator Lease；
- `mct:coordination-server-smoke`、`mct:coordination-real-smoke`：改测唯一 Coordinator；
- `mct:action-coordination-smoke`、`mct:telemetry-coordination-smoke`：必须扩展到 world evidence + verification，不再只测 action completion；
- `mct:plan-adapter-smoke`、`mct:plan-adapter-server-smoke`：删除，替换为 `runtime-plan-task-smoke`；
- `mct:plans-smoke`、`mct:plans-integration-smoke`、`mct:async-convo-smoke`：删除旧系统断言，替换为 Plan/Collaboration/Runtime contract smoke；
- `mct:single-agent-observer-check`：验证只读事件投影，不得通过观察端控制 Agent；
- `mct:convo-score`：改从 VerificationResult 和事件链评分，不从 PlanBook 自报评分。

## 10. 完成定义

只有同时满足以下条件，MCT 重写才算完成：

1. 生产运行时只存在 AgentRuntime 一条编排链；
2. Plan、Task、Action、Evidence、Verification 各自有单一真源和单向依赖；
3. 三 Agent 协作消息、计划修订、租约、动作、世界事实和验证结果可以在同一 run 中关联；
4. 旧 PlanBook/Conversation/SelfPrompter/Mode/ActionManager 双轨代码已删除或不在构建入口；
5. 离线状态机、暂停、依赖、租约、证据和事件重放测试通过；
6. 真实短程任务出现完整验证闭环，失败时也能给出可复现的缺口；
7. 观察端是只读投影，退出/重启/网络断开不会伪造世界事实；
8. 文档中的每一个“已通过”都对应仓库内可重复命令或真实运行证据，每一个未覆盖项都明确标注。
