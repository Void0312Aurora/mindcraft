# MCT Runtime Ports（MVP）

> 状态：可审查契约草案（只定义边界，不修改旧实现）  
> 适用：`Game/mindcraft` 的 AgentRuntime 重写；所有端口只接受/返回可 JSON 序列化的结构化对象。  
> 依据：[`ARCHITECTURE-REWRITE.md`](./ARCHITECTURE-REWRITE.md)、[`REWRITE-MIGRATION-MAP.md`](./REWRITE-MIGRATION-MAP.md)、现有 `src/mct/core/*` 与 `src/mct/collaboration/*`。

## 1. 目的与共通约定

Runtime 只依赖本文件定义的 port，不直接依赖 Mineflayer、Socket.IO、模型 SDK、RCON、文件系统或旧 Agent singleton。Adapter 可使用这些实现，但必须在边界处完成转换。

下文的 TypeScript 记法是 wire contract 的说明；实际实现可以是 JavaScript。所有字段名以 camelCase 为规范 wire 名称；旧接口的 snake_case 仅在 adapter 内转换。

### 1.1 通用请求、结果和错误

```ts
type Id = string;                  // stable、非空、run 内唯一
 type Revision = number;            // 正整数；计划/任务的逻辑版本
 type Generation = number;          // worker/动作代次；从 1 开始递增

interface PortRequest<T> {
  requestId: Id;
  runId: Id;
  actorId: Id | null;
  expectedRevision: Revision | null;
  generation: Generation | null;
  input: T;
  signal?: AbortSignal;             // 进程内取消，不出现在 JSON wire
  requestedAt: number;
}

interface PortMeta {
  requestId: Id;
  runId: Id;
  revision: Revision | null;
  generation: Generation | null;
  producedAt: number;
  parentIds: Id[];
}

interface PortOk<T> { ok: true; value: T; meta: PortMeta; }
interface PortErr {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;                // 面向日志/调试；调用方不得按文字分支
    retryable: boolean;
    details?: Record<string, unknown>;
  };
  meta: PortMeta;
}
type PortResult<T> = PortOk<T> | PortErr;

type ErrorCode =
  | 'INVALID_INPUT' | 'NOT_FOUND' | 'FORBIDDEN' | 'CONFLICT'
  | 'REVISION_CONFLICT' | 'STALE_RESULT' | 'DUPLICATE'
  | 'UNAVAILABLE' | 'TIMEOUT' | 'CANCELLED' | 'PAUSED'
  | 'LEASE_EXPIRED' | 'PRECONDITION_FAILED' | 'INTERNAL';
```

- 业务失败和传输失败都必须落成 `PortErr`；adapter 不把异常、socket ack 超时或模型原始文本直接泄露给 Runtime。
- `INVALID_INPUT`、`FORBIDDEN`、`REVISION_CONFLICT`、`STALE_RESULT`、`PRECONDITION_FAILED` 默认 `retryable=false`；`UNAVAILABLE`、`TIMEOUT`、`LEASE_EXPIRED` 可重试，但是否重试由 Runtime/Coordinator 决定；`CANCELLED` 是明确的控制结果，不应自动重试。
- 不抛出可预期的业务错误。实现层异常需映射为 `INTERNAL`（保留 `details.causeId`），并通过 `EventSink` 记录；不得把 stack、secret、bot/socket 句柄放进 payload。
- `signal.aborted` 或 run 已进入停止/暂停屏障时，尚未提交的调用返回 `CANCELLED` 或 `PAUSED`；已提交的外部副作用必须等待其最终 ack，并在结果中标注 `cancelRequested=true`。

### 1.2 revision、generation、stale 的统一规则

1. Runtime 在启动异步调用时捕获 `expectedRevision` 与 `generation`。回调提交前再次比对当前 Runtime/Plan/Task revision 和该动作 generation。
2. `expectedRevision` 非空且不等于服务端当前 revision：拒绝并返回 `REVISION_CONFLICT`，details 至少包含 `expectedRevision`、`actualRevision`、`resourceId`。不能隐式把请求重放到新 revision。
3. 旧 Plan revision 的未终态 Task、lease、Intent 和未完成 Action 不继承到新 revision；新 revision 重新生成 ID、claim 和 action。
4. `generation` 不匹配（例如动作已被取消、重启或被更新动作替换）：结果为 `STALE_RESULT`。stale 结果不得改变 Task/World/Belief/lease，只可写一条 `runtime.stale_result` 事件。
5. 取消优先于 stale 的本地呈现：若先收到取消 ack，返回 `CANCELLED`；若 worker 结果晚到且 generation 已改变，记录 `STALE_RESULT` 事件但不二次提交。
6. 成功返回不代表任务完成。`ActionExecutor` 的 `succeeded` 只能产生 action result；只有 `WorldEvidenceAdapter` 产出的 `world_state` Evidence 经 VerificationPolicy 才能产生 `verified`。
7. 所有结果和事件带 `requestId`、`runId`、`parentIds`，用于定位输入到结果；重复 `requestId` 必须幂等或返回 `DUPLICATE`，不能再次执行外部动作。

## 2. 端口一览与依赖方向

```text
WorldAdapter ───────────────┐
                            v
                       ObservationStore
                            v
CollaborationTransport ─> Runtime/EventQueue ─> ModelGateway
                            |                    |
                            v                    v
                       Coordinator/Task      Decision -> Intent
                            |                    v
WorldAdapter <──────── ActionExecutor <──── Scheduler
      |                     |
      └──────────────> WorldEvidenceAdapter -> Evidence/Verification

Runtime/Coordinator/Adapters ───────────────> EventSink（只写，不回写）
```

允许的方向：

- `ModelGateway` 只消费裁剪后的 `DecisionContext`，不得依赖 WorldAdapter、ActionExecutor、Socket 或 Agent。
- `WorldAdapter` 只提供世界观察、世界控制和底层 capability primitive，不认识 Decision、Plan、Task 或模型文本。
- `ActionExecutor` 消费已通过 admission 的 Intent/Task lease，调用 WorldAdapter；不得反向调用 ModelGateway 或直接改 Coordinator 状态。
- `CollaborationTransport` 只做连接、身份、MessageEnvelope、Coordinator RPC 和事件接收；跨 Agent 事实进入 Runtime EventQueue，不直接触发 skill/model。
- `WorldEvidenceAdapter` 只读取有界世界事实并产出 Evidence；独立于 ActionExecutor，不读取模型上下文、聊天或 Action success。
- `EventSink` 是单向观察投影，不能被任何事件回写 Runtime、Task、World 或 lease。

## 3. ModelGateway

### 3.1 职责

将结构化 `DecisionContext` 发送给一个模型供应商，并返回 schema 已解析的 `Decision`。模型文本（若保留）仅为审计附件，不能作为命令协议。

```ts
interface DecisionContext {
  contextId: Id;
  runId: Id;
  agentId: Id;
  observations: ObservationView[];       // 有界、带 observedAt/source
  beliefs: BeliefView[];                 // 带 confidence/status/freshness
  activePlan: PlanView | null;
  availableTasks: TaskView[];
  ownIntent: IntentView | null;
  ownAction: ActionView | null;
  collaboration: MessageEnvelope[];     // 仅已共享消息
  constraints: {
    paused: boolean;
    deadlineAt: number | null;
    capabilities: string[];
  };
  contextRevision: Revision;
}

interface ModelRequest {
  context: DecisionContext;
  responseSchema: { name: string; version: string; schema: unknown };
  model: { provider: string; name: string; temperature?: number };
}

interface Decision {
  id: Id;
  agentId: Id;
  contextId: Id;
  contextRevision: Revision;
  choices: Array<{
    intent: IntentInput;
    priority: number;
    rationale?: string;
  }>;
  selectedIntentIds: Id[];
  status: 'accepted' | 'rejected' | 'repair_required';
  usage?: { inputTokens?: number; outputTokens?: number };
}
```

`ModelGateway.complete(request: PortRequest<ModelRequest>): Promise<PortResult<Decision>>` 的约束：

- 输入必须是 immutable snapshot；不得包含 bot/socket/Promise、未共享队友私有位置/背包或凭据。
- 原始供应商响应先通过 schema validator；解析失败返回 `INVALID_INPUT`（模型输出无效）或一个 `repair_required` Decision，绝不进入执行。
- 模型超时返回 `TIMEOUT`；调用方取消返回 `CANCELLED`；新 context revision 产生后晚到的响应返回/记录 `STALE_RESULT`。
- 相同 `requestId` 只允许一次有效提交；provider request id 写入 `meta`，不得作为领域 ID。

**旧实现对应关系**：`src/models/prompter.js` 的 `Prompter.promptConvo/promptCoding/promptVision`、`src/models/*` 各供应商和 `src/models/_model_map.js` 迁移到 `adapters/model/model_gateway.js`。`History`、`SkillLibrary`、profile/prompt 拼装变为 `DecisionContextBuilder` 的输入准备；旧 `!command` 文本解析不是 ModelGateway 契约。

## 4. WorldAdapter

### 4.1 职责

封装 Mineflayer/RCON/Pathfinder 等世界连接，输出结构化 Observation，并提供可取消的底层世界控制与 capability primitive。它不判断任务是否完成，不持有 Plan/Decision。

```ts
interface WorldSnapshotRequest {
  scope: 'self' | 'nearby' | 'entities' | 'blocks' | 'full';
  center?: Position;
  radius?: number;
  maxItems?: number;
}
interface Observation {
  id: Id;
  runId: Id;
  agentId: Id | null;
  kind: string;
  value: unknown;                       // position/inventory/block/entity 等 bounded facts
  source: 'minecraft' | 'rcon' | 'runtime';
  observedAt: number;
  worldTick?: number | null;
  confidence?: number | null;
  parentIds: Id[];
}
interface WorldControlResult { operation: string; state: 'applied' | 'already_applied'; }
interface PrimitiveRequest {
  capability: string;                   // navigate/collect/craft/place/share/... 
  input: Record<string, unknown>;
  taskId: Id | null;
  actionId: Id;
  policy: Record<string, unknown>;
}
interface PrimitiveResult {
  status: 'succeeded' | 'failed' | 'interrupted';
  output: Record<string, unknown>;
  observedIds: Id[];
}
```

```ts
interface WorldAdapter {
  observe(req: PortRequest<WorldSnapshotRequest>): Promise<PortResult<Observation[]>>;
  executePrimitive(req: PortRequest<PrimitiveRequest>): Promise<PortResult<PrimitiveResult>>;
  freeze(req: PortRequest<{ reason: string }>): Promise<PortResult<WorldControlResult>>;
  resume(req: PortRequest<{ runId: Id }>): Promise<PortResult<WorldControlResult>>;
  close(req: PortRequest<{ reason: string }>): Promise<PortResult<{ closed: true }>>;
}
```

- `observe` 是追加事实；adapter 不把 Belief/Decision/verified 写进 Observation。
- `freeze` 成功前不得宣称 Runtime 已 paused；需要 world tick/物理/生存消耗冻结的确认结果。
- `executePrimitive` 只接受已验证的 capability input；取消时尽快停止并返回 `interrupted`/`CANCELLED`。不可中断的 Mineflayer 等待必须报告 `details.nonInterruptible=true`，由 Supervisor 决定是否重启。
- 观察数据必须有界（`radius`/`maxItems`），超出预算返回 `INVALID_INPUT` 或截断并在 value.metadata 标注 `truncated=true`。

**旧实现对应关系**：`src/agent/library/world.js`、`full_state.js`、`nearby.js`、`navigation.js`、`skill_navigation.js`、`skill_resources.js` 与 Mineflayer/Pathfinder/collectblock 能力迁入 `adapters/minecraft/*`。`src/agent/agent.js` 中直接读 `bot` 的行为不属于新端口。

## 5. ActionExecutor

### 5.1 职责

把 admitted Intent 映射为有限 capability，绑定 Task lease/action/revision，负责 start、heartbeat、cancel、finish 生命周期。Action 完成不是 world verification。

```ts
interface IntentInput {
  id: Id;
  kind: 'navigate' | 'collect' | 'craft' | 'place' | 'share' | 'observe' | 'wait' | 'stop' | 'replan';
  goal: string;
  target: Record<string, unknown>;
  preconditions: unknown[];
  expectedEffects: unknown[];
  taskId: Id | null;
  planRevision: Revision;
  timeoutMs?: number;
}
interface ActionStartInput {
  intent: IntentInput;
  taskId: Id | null;
  leaseId: Id | null;
  actionId: Id;
  actionGeneration: Generation;
  expectedRevision: Revision;
}
interface ActionHeartbeatInput { actionId: Id; taskId: Id | null; leaseId: Id | null; progress?: Record<string, unknown>; }
interface ActionCancelInput { actionId: Id; taskId: Id | null; reason: string; }
interface ActionResult {
  actionId: Id;
  taskId: Id | null;
  generation: Generation;
  status: 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'stale';
  output: Record<string, unknown>;
  error: { code: ErrorCode; message: string } | null;
  observedIds: Id[];
  cancelRequested: boolean;
}
```

```ts
interface ActionExecutor {
  start(req: PortRequest<ActionStartInput>): Promise<PortResult<ActionResult>>;
  heartbeat(req: PortRequest<ActionHeartbeatInput>): Promise<PortResult<{ actionId: Id; expiresAt: number }>>;
  cancel(req: PortRequest<ActionCancelInput>): Promise<PortResult<ActionResult>>;
}
```

- `start` 前检查 capability、preconditions、Task lease、`expectedRevision` 和 Runtime barrier；不满足返回 `PRECONDITION_FAILED`/`LEASE_EXPIRED`/`PAUSED`。
- 同一 `actionId` 的重复 start 必须幂等；不同 action 不能抢占正在运行的 action，除非 Scheduler 先发 cancel。
- heartbeat 只续租和记录进度，不能把 progress 作为 world evidence；lease/action revision 不匹配返回 `REVISION_CONFLICT` 或 `LEASE_EXPIRED`。
- cancel 是幂等控制请求：已完成 action 返回现状；运行中返回最终 `cancelled`/`interrupted`；晚到旧结果必须 stale-drop。
- ActionResult 必须转成 `action.completed`/`action.failed`/`action.cancelled` 领域事件，随后由独立 Evidence/Verification 流程处理。

**旧实现对应关系**：`src/agent/action_manager.js` 的 `runAction/resumeAction/stop/_startTimeout` 是迁移来源，但不保留其任意 JS callback、`bot.output` 文本和 `cleanKill` 作为新契约。`src/agent/library/skills.js`、`skill_core.js`、`skill_movement.js`、`skill_resources.js` 拆成 capability drivers；`src/mindcraft/coordination/kernel.js` 的 start/heartbeat/lease 校验迁入 Coordinator + ActionScheduler。

## 6. CollaborationTransport

### 6.1 职责

提供跨 Agent 的连接、身份、MessageEnvelope、Coordinator RPC 和只读事件广播。消息进入 Runtime EventQueue；transport 不直接调用模型、skill 或修改 Task。

```ts
interface MessageEnvelope {
  id: Id;
  runId: Id;
  senderId: Id;
  recipientIds: Id[];                    // 明确列表；广播需显式 system policy
  channel: 'direct' | 'group' | 'system';
  sentAt: number;
  replyTo: Id | null;
  parentIds: Id[];
  body: { kind: 'info' | 'request' | 'proposal' | 'ack' | 'report'; data: unknown };
  delivery: 'queued' | 'delivered' | 'processed' | 'dropped';
  revision: Revision | null;
}
interface RpcRequest { method: string; params: Record<string, unknown>; idempotencyKey: Id; }
interface TransportEvent { type: string; payload: Record<string, unknown>; sequence: number; }
```

```ts
interface CollaborationTransport {
  connect(req: PortRequest<{ endpoint: string; agentId: Id }>): Promise<PortResult<{ sessionId: Id }>>;
  disconnect(req: PortRequest<{ reason: string }>): Promise<PortResult<{ disconnected: true }>>;
  send(req: PortRequest<{ message: MessageEnvelope }>): Promise<PortResult<{ message: MessageEnvelope }>>;
  rpc(req: PortRequest<RpcRequest>): Promise<PortResult<Record<string, unknown>>>;
  subscribe(req: PortRequest<{ topics: string[] }>, onEvent: (event: TransportEvent) => void): Promise<PortResult<{ subscriptionId: Id }>>;
}
```

- 服务端身份覆盖客户端提交的 actor；sender/recipient、runId、revision、lease 权限由 transport/Coordinator 校验。
- `idempotencyKey` 或 message id 重复时返回同一结果，不重复发送；乱序消息保留 sequence/parentIds，由 Runtime reducer 决定是否应用。
- 连接断开返回 `UNAVAILABLE`，不得自动伪造 Task completed；重连后必须重新读取当前 revision/state。
- event broadcast 只读；观察端 ack/订阅结果不能写回领域状态。

**旧实现对应关系**：`src/agent/mindserver_proxy.js` 的 socket connect/login/chat、plan/vote/resource/coordination RPC 拆为 `adapters/collaboration/mindserver_transport.js` 与 `ports/coordinator_client.js`。`src/agent/conversation.js` 的队列/drain/回复路由迁入 Runtime EventQueue/CollaborationBus；`src/mindcraft/mindserver.js` 仅保留 transport/session host，旧 singleton `serverProxy` 不得成为领域状态源。

## 7. EventSink

### 7.1 职责

以 append-only 方式接收已产生的领域事件，写 JSONL、内存 snapshot 或观察端广播。EventSink 是副作用投影器，不是 reducer、Coordinator 或 verifier。

```ts
interface DomainEvent {
  id: Id;
  runId: Id;
  sequence: number | null;              // sink 可分配，但不能重写已有 sequence
  type: string;
  at: number;
  source: string;
  payload: Record<string, unknown>;
  parentIds: Id[];
  causationId: Id | null;
  correlationId: Id | null;
  revision: Revision | null;
}
interface EventAppendResult { accepted: boolean; duplicate: boolean; sequence: number | null; }
interface EventQuery { runId: Id; afterSequence?: number; types?: string[]; limit?: number; }
```

```ts
interface EventSink {
  publish(req: PortRequest<{ event: DomainEvent }>): Promise<PortResult<EventAppendResult>>;
  publishBatch(req: PortRequest<{ events: DomainEvent[] }>): Promise<PortResult<EventAppendResult[]>>;
  snapshot(req: PortRequest<EventQuery>): Promise<PortResult<{ events: DomainEvent[]; nextSequence: number | null }>>;
  close(req: PortRequest<{ reason: string }>): Promise<PortResult<{ flushed: true }>>;
}
```

- `publish` 按 event id 幂等；同 id 不同 payload 返回 `DUPLICATE`/冲突，不覆盖原事件。
- Sink 写入失败返回 `UNAVAILABLE`/`INTERNAL`，不能阻塞或回滚 Runtime 状态；宿主可重试，但重试必须保持事件 id。
- snapshot 是只读、有界、按 sequence 返回；EventSink 不执行 Action、不验证 Evidence、不改变 Task/Belief。
- 事件至少保留 `runId/sequence/id/parentIds`，禁止把模型 secret、socket 句柄和未裁剪的异常对象写入。

**旧实现对应关系**：`src/observability/agent_telemetry.js`、`src/mindcraft/telemetry_store.js` 和 `src/observability/*` 的 JSONL/snapshot 能力迁入 `adapters/observability/event_sink.js`/`run_recorder.js`；`src/mindcraft/mindserver.js` 的 telemetry 广播属于 host。旧 telemetry 反向改变任务状态的行为退役。

## 8. WorldEvidenceAdapter

### 8.1 职责

从世界读取 bounded、可追溯的事实并生成 Evidence；不读取 ModelGateway 上下文、聊天、计划报告或 Action success，不自行把 evidence 标成 verified。

```ts
interface EvidenceQuery {
  taskId: Id;
  subjectId?: Id | null;
  requirements: unknown[];               // acceptance 所需的字段/谓词
  scope: { position?: Position; radius?: number; maxEntities?: number; maxBlocks?: number };
  worldRevision: Revision | null;
}
interface WorldEvidence {
  id: Id;
  type: 'world_state' | 'inventory' | 'block' | 'position' | 'entity' | 'time' | string;
  subjectId: Id | null;
  taskId: Id;
  data: Record<string, unknown>;         // bounded facts, not free-form report
  source: 'minecraft_observer' | 'rcon' | 'world_adapter';
  observedAt: number;
  worldTick: number | null;
  confidence: number;
  observationIds: Id[];
}
interface EvidenceReadResult { evidence: WorldEvidence[]; complete: boolean; missingScopes: string[]; }
```

```ts
interface WorldEvidenceAdapter {
  read(req: PortRequest<EvidenceQuery>): Promise<PortResult<EvidenceReadResult>>;
  observe(req: PortRequest<EvidenceQuery>, onEvidence: (evidence: WorldEvidence) => void): Promise<PortResult<{ subscriptionId: Id }>>;
  close(req: PortRequest<{ reason: string }>): Promise<PortResult<{ closed: true }>>;
}
```

- `read/observe` 只返回事实，不直接调用 `Coordinator.verifyTask`；VerificationPolicy 消费 evidence 并返回 `VerificationResult`。
- `complete=false` 或 `missingScopes` 时，验证结果应为 `inconclusive/missing`，不能猜测为失败或 verified。
- `worldRevision`/worldTick 不匹配时保留来源和时间并标注 stale；不能用旧位置、背包或方块事实证明当前目标。
- 采集失败、RCON 超时、世界冻结或查询超预算分别映射 `UNAVAILABLE`/`TIMEOUT`/`PAUSED`/`INVALID_INPUT`；不把“没有查到”当成 `verified=false` 的世界事实。
- Evidence id 幂等；同一事实重复采样可产生新 id，但必须带 observedAt/worldTick，VerificationPolicy 决定是否足够新。

**旧实现对应关系**：`src/agent/library/full_state.js`、`nearby.js`、`world.js` 的世界读取迁入 `adapters/minecraft/minecraft_observation_adapter.js` 与本 adapter；`src/mindcraft/coordination/kernel.js` 的 `recordEvidence/verifyTask` 只保留结构化匹配和状态语义，不能伪装成 Minecraft 观察器；`tools/mct-mvp/convo-score.mjs`、RCON verifier 作为外部 evidence producer。PlanBook `done/blocked/reopen`、普通聊天、模型输出、Action success 只能是 `reported/derived`，不足以满足 `world_state` acceptance。

## 9. 运行时提交顺序与暂停

一次正常闭环：

```text
WorldAdapter.observe / CollaborationTransport.receive
  -> Observation/Input
  -> reducer + Belief
  -> ModelGateway.complete
  -> Decision -> IntentValidator/admission
  -> Coordinator claim/start + ActionExecutor.start
  -> heartbeat / ActionResult
  -> WorldEvidenceAdapter.read
  -> EvidenceStore + VerificationPolicy
  -> Coordinator transition
  -> EventSink.publish
```

暂停/恢复：

1. RunController 先阻止新 Decision、Intent admission 和 Action start。
2. Runtime 向 ModelGateway/CollaborationTransport 发 cancel；向 ActionExecutor 发 cancel；等待每个 active action 的最终结果。
3. WorldAdapter.freeze 返回确认后，所有 Runtime/World ack 才能释放 run-level barrier。
4. paused 状态仍可 `observe/read/snapshot`；不得执行 primitive、发送新 action 或把旧结果续跑。
5. resume 先解除世界冻结，再重新 observe、刷新 Belief；旧 generation 的 ActionResult 全部 stale-drop，不续跑。

## 10. 旧实现总表（只读迁移索引）

| 新端口 | 旧实现/证据 | 迁移结论 |
|---|---|---|
| ModelGateway | `src/models/prompter.js`、`src/models/*`、`src/models/_model_map.js` | 保留供应商能力，改为结构化 Decision adapter；移除模型到 `!command` 隐式链 |
| WorldAdapter | `src/agent/library/world.js`、`full_state.js`、`nearby.js`、`navigation.js`、Mineflayer/Pathfinder | 保留底层 driver，隔离 bot；Observation/primitive 均有界、可取消 |
| ActionExecutor | `src/agent/action_manager.js`、`library/skills*.js`、`navigation.js` | 重写为 Intent/capability executor；Action success 不等于 verified |
| CollaborationTransport | `src/agent/mindserver_proxy.js`、`conversation.js`、`src/mindcraft/mindserver.js` | Socket 只传输/鉴权/RPC；消息先进入 Runtime EventQueue |
| EventSink | `src/observability/agent_telemetry.js`、`src/mindcraft/telemetry_store.js` | 保留 JSONL/snapshot/broadcast 投影，不反向写状态 |
| WorldEvidenceAdapter | `full_state.js`、`world.js`、RCON verifier、`coordination/kernel.js` evidence API | 观察事实与 verifier 分离；PlanBook/Action 自报仅 reported/derived |

## 11. 明确不属于端口契约的内容

- 任意模型文本中的命令、旧 `!command` 语法、自由文本 PlanBook report。
- 直接传递 `agent`、`bot`、`socket`、模型 SDK client、Promise 或 module singleton。
- `EventSink` 触发 Coordinator 状态转移；观察客户端写回 Runtime。
- 以 Action completed、plan done、arrival message 或画面显示替代 `world_state` Evidence。
- 跨 revision 复用旧 Task/lease/Action/evidence，或以“重试”掩盖 `STALE_RESULT`。

本文件只定义端口边界；实现迁移、旧入口删除和真实三 Agent 验收按 `ARCHITECTURE-REWRITE.md` 的阶段顺序另行执行。
