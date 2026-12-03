# MCT MindServer 重写切换计划

> 状态：可审查计划（只写文档，不修改旧实现）  
> 适用：`Game/mindcraft` 的 AgentRuntime 重写、三 Agent MCT MVP 及真实 Minecraft 验收。  
> 依据：[`ARCHITECTURE-REWRITE.md`](./ARCHITECTURE-REWRITE.md)、[`REWRITE-MIGRATION-MAP.md`](./REWRITE-MIGRATION-MAP.md)、[`RUNTIME-PORTS.md`](./RUNTIME-PORTS.md)、现有 `src/mindcraft/mindserver.js`、`src/mindcraft/coordination/kernel.js` 和 `src/mindcraft/telemetry_store.js`。

## 1. 目标和非目标

### 1.1 目标

将 MindServer 从“包含 Agent 决策、PlanBook、VoteBook、资源租约、协调内核、遥测和世界查询的巨型宿主”切换为一个薄的 **transport/coordinator/event host**：

```text
AgentRuntime
   │ 结构化 RuntimeInput / CoordinatorCommand
   v
MindServer Host
   ├─ Identity & Session Registry
   ├─ CollaborationTransport（Socket.IO/HTTP adapter）
   ├─ Coordinator RPC Host（唯一 Plan/Task/Lease/Barrier 真源）
   ├─ EventSink Host（JSONL + bounded snapshot + broadcast）
   ├─ WorldEvidence verifier endpoint
   └─ Runtime Supervisor / run lifecycle
```

MindServer 只负责：

1. 接受并认证连接，服务端决定 actor identity；
2. 传输 `MessageEnvelope`、Runtime input、Coordinator command 和只读事件；
3. 在服务端持有一个 Coordinator 实例，串行验证 Task/Lease/Barrier/Plan revision；
4. 将领域事件交给 EventSink，并提供有界 snapshot/broadcast；
5. 接收受信任的世界观察端 evidence，调用 EvidenceStore/VerificationPolicy/Coordinator；
6. 管理 run、session、AgentRuntime process 的启动、停止、暂停和结束生命周期。

### 1.2 非目标

- 不在 MindServer 内调用模型、解析模型文本、执行 Mineflayer skill 或持有 `bot`；
- 不将 PlanBook/VoteBook/旧命令 API 与新 Coordinator 双写；
- 不把 Action completed、PlanBook report、聊天消息或观察画面直接转成 `verified`；
- 不把 JSONL、Telemetry、浏览器 snapshot 当作运行时状态源；
- MVP 不做跨进程关闭后的自动恢复。重启后是新的 `processId`/session，旧 run 只能作为记录读取或明确标记终止；
- 不在本计划中修改旧代码。实现变更按第 8 节顺序落盘。

## 2. 目标边界和依赖方向

```text
runtime/domain + runtime/state + runtime/coordination
                  ^
                  │ 结构化 port
        runtime/agent_runtime.js
                  ^
                  │ RuntimeInput / Command / Event
        transport/mindserver_host.js
          ├── identity/session
          ├── CollaborationTransport
          ├── Coordinator RPC
          ├── EventSink / snapshot
          └── verifier HTTP
```

允许的依赖：

- Host 可依赖 Runtime ports、Coordinator、EventSink、WorldEvidenceAdapter 的接口和 infrastructure；
- Socket.IO、Express、HTTP、JSONL、进程管理只出现在 host/adapter/infrastructure；
- Coordinator 不依赖 Socket、Express、Mineflayer、模型 SDK 或文件系统；
- EventSink 只订阅事件并投影，不能调用 Coordinator 改状态；
- verifier endpoint 只把已认证的 world facts 转成 Evidence，再调用 VerificationPolicy/Coordinator；
- AgentRuntime 只能通过 `CollaborationTransport`、`ActionExecutor`、`WorldAdapter` 等 port 连接外部世界；
- 客户端不能通过 payload 自报 actor、覆盖服务端 revision 或直接选择内部对象引用。

## 3. 身份、会话和授权

### 3.1 身份字段

| 字段 | 生成方 | 语义和约束 |
|---|---|---|
| `runId` | RunController | 一次 MCT 运行唯一；启动时生成或接受未占用的外部 ID，结束后不可复用 |
| `processId` | Supervisor/AgentRuntime | 一个 AgentRuntime 进程实例唯一；进程重启生成新值 |
| `agentId` | 配置/注册表 | 稳定的逻辑 Agent 名；run 内唯一，不能由连接 payload 临时改名 |
| `sessionId` | MindServer host | 一次连接/登录会话唯一；断开后失效，重连必须重新认证 |
| `connectionId` | Socket.IO/HTTP host | 底层连接唯一，用于绑定 socket；不能作为领域对象 ID |
| `requestId` | 调用方 Runtime | 一次 port/RPC 请求唯一，用于幂等和链路追踪 |
| `messageId` | CollaborationTransport | 一条协作信封唯一；重复投递必须幂等 |
| `eventId` | Runtime/Coordinator | 一条领域事件唯一；EventSink 不覆盖已发布事件 |
| `sequence` | Coordinator/EventSink | run 内单调递增的事件序号；snapshot 以它分页 |
| `revision` | Plan/Task/Barrier | 资源逻辑版本；写请求必须显式携带 `expectedRevision` |
| `leaseId` | Coordinator | Task/resource lease 唯一；owner、TTL、revision 均由服务端检查 |
| `generation` | Runtime/Scheduler | 异步 worker/action 代次；取消、替换、重启后旧结果必须 stale-drop |

所有身份和引用必须能在 `runId -> event sequence -> parentIds` 链中解析。未知或缺失引用只能记录为 `unknown`，不能由 host 猜测。

### 3.2 连接和登录流程

```text
socket/http connect
  -> hello(runId, agentId, clientVersion, requestId)
  -> host 验证 run、agent 注册和凭据
  -> 创建 sessionId / 绑定 connectionId
  -> 返回 identity + current run revision + capabilities
  -> AgentRuntime 发送 login/ready
  -> host 发布 session.connected / agent.ready
```

约束：

1. `agentId` 必须来自服务端注册表；客户端声称的 actor 只作为候选值，不覆盖连接身份。
2. 同一 `agentId` 在同一 run 只能有一个 active session；新登录先按策略关闭旧 session，并发布 `session.replaced`。
3. 未登录的 socket 只能访问健康检查和显式允许的只读公开 endpoint，不能发送协作、Coordinator 或 verifier 写请求。
4. session 断开时发布 `session.disconnected`，释放/标记其连接资源；Task lease 是否立即释放由 Coordinator 的 lease policy 决定，不能由 Socket handler 直接篡改。
5. 重连必须重新读取当前 Plan/Task/Barrier revision；不得回放客户端旧 cache 来覆盖服务端状态。
6. 鉴权失败、agent 不存在、run 不匹配和权限不足分别返回结构化错误，并写入有限的 `auth.failed`/`session.rejected` 事件；日志不能包含 token。

### 3.3 服务端授权矩阵

| 操作 | AgentRuntime session | verifier service | observer/read-only | admin/supervisor |
|---|---:|---:|---:|---:|
| 发送自身 MessageEnvelope | 是 | 否 | 否 | 代办需显式审计 |
| 读取共享 collaboration view | 是 | 否 | 只读筛选 | 是 |
| Plan/Task/Lease/Barrier RPC | 按 actor/owner/role | 仅 evidence/verify | 否 | 是 |
| 写 world evidence | 否（可提交观察结果但不自证） | 是 | 否 | 需显式来源 |
| EventSink publish | Runtime host 内部 | 受限事件 | 否 | 是 |
| snapshot/query | 受限当前 run | 受限 | 是 | 是 |
| start/stop/pause/resume run | 否 | 否 | 否 | 是 |

## 4. CollaborationTransport host

### 4.1 Canonical envelope

Transport 在 Socket.IO、HTTP 或未来连接方式之上统一以下结构；wire 层不得发送旧的 `(agentName, json)` 隐式参数：

```ts
interface MessageEnvelope {
  id: string;
  runId: string;
  senderId: string;                 // 由 host 从 session 填充
  recipientIds: string[];           // 明确列表；system broadcast 需 host policy
  channel: 'direct' | 'group' | 'system';
  sentAt: number;
  replyTo: string | null;
  parentIds: string[];
  body: {
    kind: 'info' | 'request' | 'proposal' | 'ack' | 'report';
    data: unknown;
  };
  delivery: 'queued' | 'delivered' | 'processed' | 'dropped';
  revision: number | null;
}
```

Transport 层操作：

```text
connect/hello      -> SessionIdentity
sendMessage        -> MessageAccepted + messageId
ackMessage         -> Delivery update（只记录，不改 Task）
subscribeEvents    -> subscriptionId
coordinator.rpc    -> typed CoordinatorResult
getState/snapshot  -> bounded read-only view
```

每个请求带 `requestId`、`runId`、`expectedRevision`（需要时）和 `idempotencyKey`。响应统一使用 `PortResult<T>`，错误 code 参照 [`RUNTIME-PORTS.md`](./RUNTIME-PORTS.md)：`INVALID_INPUT`、`FORBIDDEN`、`REVISION_CONFLICT`、`DUPLICATE`、`UNAVAILABLE`、`TIMEOUT`、`CANCELLED` 等。

### 4.2 消息处理顺序

```text
socket event / HTTP request
  -> parse + size/schema validation
  -> bind senderId from session
  -> check run/session/revision/idempotency
  -> persist/append message.received
  -> enqueue RuntimeInput(message_received)
  -> route to recipient sessions
  -> append delivered/processed result
```

- 消息不会直接调用 `agent.handleMessage`、模型、skill 或 ActionExecutor；
- group 消息的 recipients 在 host 明确展开，`@all` 只是输入解析结果，不是隐式权限；
- recipient 离线时返回 `queued` 或 `dropped`（由 policy 决定），绝不假装 `processed`；
- 重复 message id/idempotency key 返回先前结果，不重复投递；乱序消息保留 sequence/parentIds，交给 Runtime reducer 判断；
- 连接断开只影响 transport delivery，不改变 Plan/Task 的完成状态；
- event broadcast 是只读投影，客户端确认不能触发领域转移。

### 4.3 旧接口迁移

| 旧事件/函数 | 新 transport 行为 | 删除时机 |
|---|---|---|
| `chat-message`、`sendBotChatToServer()` | `sendMessage(MessageEnvelope)`，由 Runtime inbox 消费 | CollaborationPort smoke 通过后 |
| `send-message`、`sendOutputToServer()` | `runtime.notice`/只读 output event；不进入 Task 真源 | 观察投影替代后 |
| `plans-sync`、`plan-changed` | `coordinator.plan.view` 事件/查询 | PlanBook 删除时 |
| `agents-status` | `session/agent.status` bounded view | 新 session registry 接管时 |
| `get-full-state` | WorldAdapter/WorldEvidenceAdapter observation RPC | full_state 混合快照删除时 |
| `listen-to-agents`、`state-update` | EventSink snapshot subscription | snapshot contract 通过后 |
| `mindserver_proxy` singleton | 注入的 `CollaborationTransport` client | 生产入口切换时 |

## 5. Coordinator RPC host

### 5.1 Coordinator 是唯一状态真源

MindServer host 创建每个 `runId` 一个 Coordinator 实例，或者注入由 RunController 管理的实例；不会同时创建 PlanBook/CoordinationKernel 两套真源。Coordinator 持有：

- Plan revision 和审批/提交状态；
- Task DAG、dependencies、acceptance、attempt；
- Task/resource lease、owner、TTL、heartbeat；
- Action binding、generation、cancel/retry；
- Evidence append、VerificationResult 和 Task verified；
- pause/barrier 状态及世界冻结 ack；
- 有序领域事件和 request idempotency registry。

Coordinator 不调用模型、Mineflayer、Socket 或 EventSink。Host 负责把 RPC 输入交给 Coordinator，并把新事件投影给 EventSink/订阅者。

### 5.2 RPC 方法

Canonical RPC 方法及最小输入：

```text
plan.create / plan.revise / plan.commit / plan.cancel
  { planId?, expectedRevision?, objective, members, taskSpecs, actorId }

task.create / task.markReady / task.claim / task.start
  { taskId, expectedRevision, leaseId?, actionId?, actorId }

task.heartbeat / task.block / task.fail / task.retry / task.cancel
  { taskId, expectedRevision, leaseId?, actionId?, reason?, actorId }

task.recordEvidence
  { taskId, expectedRevision, leaseId?, evidence[], actorId }

task.verify
  { taskId, expectedRevision, leaseId?, evidenceIds/evidence[], actorId }

barrier.create / barrier.signal / barrier.cancel
  { barrierId, expectedRevision?, members, type, actorId }

resource.claim / resource.renew / resource.release
  { resourceKey, expectedRevision?, ttlMs?, leaseId?, actorId }

coordinator.state
  { runId, afterSequence?, planId?, taskId?, limit? }
```

所有写 RPC：

1. 由 session 绑定 `actorId`，payload 中的 actor 只能作为诊断字段；
2. 校验 run、role、owner、lease、Task 状态、dependencies 和 `expectedRevision`；
3. 同一 `requestId`/idempotency key 返回此前结果；
4. revision 不匹配返回 `REVISION_CONFLICT`，details 含 expected/actual/resourceId；
5. 旧 generation/action 的晚到结果只产生 `STALE_RESULT`，不改变 Coordinator 状态；
6. 所有转移生成带 parent/correlation/causation 的领域事件，再由 host 发布；
7. 异常映射为结构化 `PortErr`，不向 socket 暴露 stack 或内部对象。

### 5.3 旧 RPC 映射

| 旧 MindServer 事件 | 新 canonical RPC | 备注 |
|---|---|---|
| `coordination-create-task` | `task.create` | Coordinator 直接创建，不再由 PlanCoordinationAdapter 镜像 |
| `coordination-mark-ready` | `task.markReady` | 依赖验证由 Coordinator 执行 |
| `coordination-claim-task` | `task.claim` | actor/lease/revision 全部服务端校验 |
| `coordination-start-task` | `task.start` | 只能绑定 admitted Intent/action |
| `coordination-heartbeat` | `task.heartbeat` | 续租和 action heartbeat 同一生命周期 |
| `coordination-action-start` | `task.start` + ActionExecutor lifecycle | 不按 action label 猜任务 |
| `coordination-action-heartbeat` | `task.heartbeat` | 不把 progress 作为 evidence |
| `coordination-action-finish` | `action.result` input，再单独 evidence/verify | action success 不等于 verified |
| `coordination-record-evidence` | `task.recordEvidence` | 只追加，默认不验证 |
| `coordination-verify-task` | `task.verify` | 只能消费受信 world evidence/VerificationPolicy |
| `coordination-create-barrier` | `barrier.create` | barrier 只协调，不证明世界到达 |
| `coordination-signal-barrier` | `barrier.signal` | signal 前需由 WorldEvidenceAdapter 提供事实 |
| `coordination-state` | `coordinator.state` | 只读 bounded view |
| `claim/release/renew-resource` | `resource.*` | 与 Task lease 共用 LeaseBook 协议 |
| `create-plan/revise-plan/plan-action` | `plan.*` | 删除 PlanBook/VoteBook 独立真源 |

## 6. EventSink 和 snapshot host

### 6.1 事件流水线

```text
Runtime/Coordinator/WorldEvidenceAdapter
  -> DomainEvent (id, runId, parentIds, revision)
  -> EventSink.publish (append-only, idempotent)
  -> events.jsonl
  -> bounded in-memory snapshot
  -> Socket/HTTP observer broadcast
```

MindServer host 负责创建 EventSink、将事件投影到 subscribers，并处理 sink 的 backpressure/错误；EventSink 不反向调用 Runtime。事件至少保留：

```text
runId, sequence, id, type/kind, at, source, parentIds,
causationId, correlationId, revision, bounded payload
```

同一 `eventId` 重复 publish 必须幂等；同 id 不同 payload 返回冲突，不覆盖原记录。sink 写失败只生成 `event_sink.error` 并返回结构化错误，不能回滚 Coordinator 已提交的领域状态。

### 6.2 Snapshot endpoint

Canonical read-only HTTP：

```text
GET /mct/observability/snapshot
  ?run_id=<runId>
  &after=<sequence>
  &limit=<bounded limit>
  &type=<optional repeated filter>
```

响应：

```json
{
  "schema_version": "mct-runtime/v1",
  "run_id": "run-...",
  "status": "running",
  "sequence": 42,
  "first_sequence": 1,
  "next_sequence": null,
  "reset": false,
  "dropped_events": 0,
  "events": [
    {
      "id": "event-42",
      "sequence": 42,
      "type": "task.verified",
      "runId": "run-...",
      "parentIds": ["event-41"],
      "revision": 3,
      "payload": {}
    }
  ]
}
```

规则：

- `run_id` 缺失时只允许返回当前公开 run 的最小状态；跨 run 查询必须显式指定并经过 read policy；
- `after` 小于保留窗口时返回 `reset=true` 和实际 `first_sequence`，客户端必须重新拉取；
- snapshot 有界（默认最多 2,000 条/响应 128 KiB），不返回完整 bot state、模型上下文、token 或未裁剪异常；
- EventSink snapshot 和 observer broadcast 均只读；Fabric 观察端不得向 host 发起领域写操作；
- 旧 `TelemetryStore.snapshot(afterSequence, expectedRunId)` 的 `run_id/reset/first_sequence/dropped_events/events` 语义保留，但 schema 统一到领域事件，不再接受任意旧 telemetry 作为状态修改输入。

### 6.3 旧可观测入口迁移

- `src/mindcraft/telemetry_store.js` 的 JSONL、sequence、bounded recent buffer、run metadata -> `RunRecorder/EventSink` adapter；
- `src/observability/agent_telemetry.js` 的父链和 action/message 事件 -> Runtime 领域事件订阅者；
- `mindserver.js` 的 `telemetry-event` -> `EventSink.publish`，禁止任意客户端直接制造 `task.verified`；
- `getTelemetryStore()` 只在迁移期间作为测试 adapter 入口，生产 host 切换后删除；
- `collectAgentStates()` 轮询不再作为世界事实真源，改由 WorldAdapter/WorldEvidenceAdapter 采集并带 source/worldTick。

## 7. World verifier endpoint

### 7.1 Canonical HTTP API

现有 smoke 已使用 `/mct/coordination/evidence`，迁移时保留该路径作为新 verifier host 的 wire route，不保留旧内部实现：

```text
GET  /mct/coordination/state
POST /mct/coordination/evidence
```

认证：

- 请求必须带 verifier service identity/token（例如 `x-mct-coordination-token` 或注入的 service credential）；
- token 只用于鉴权，不写入事件/错误 payload；
- `GET state` 返回当前 run 的 bounded task/barrier/revision/event view；
- `POST evidence` 必须声明 `runId`、`taskId`、`expectedRevision`、`requestId`、`source`、`observedAt` 和 `evidence[]`；
- server 忽略客户端的 `verified` 结论字段，VerificationPolicy 根据 acceptance 和证据来源重新计算。

请求示例：

```json
{
  "runId": "run-20261106-01",
  "taskId": "plan.r2:collect-food",
  "expectedRevision": 7,
  "requestId": "r-991",
  "source": "minecraft_observer",
  "verify": true,
  "evidence": [
    {
      "id": "evidence-55",
      "type": "world_state",
      "taskId": "plan.r2:collect-food",
      "data": { "inventory": { "bread": 8 }, "worldTick": 1234 },
      "observedAt": 1770000000000,
      "worldTick": 1234
    }
  ]
}
```

响应语义：

```json
{
  "recorded": { "accepted": true, "evidenceIds": ["evidence-55"] },
  "verification": {
    "status": "passed | pending | inconclusive | failed",
    "task": {},
    "missing": [],
    "evidenceIds": ["evidence-55"],
    "revision": 8
  }
}
```

### 7.2 Evidence 规则

1. verifier 只提交 bounded world facts；库存、方块、位置、实体、世界时间必须有 source、observedAt/worldTick 和 observation lineage；
2. `plan_report`、Agent 自报、普通聊天、模型输出、Action success 和画面显示只能是 `reported/derived`，不能满足要求 `world_state` 的 acceptance；
3. `verify=false` 只调用 `EvidenceStore.append`，任务保持未验证；`verify=true` 先追加，再让 VerificationPolicy 检查全部 acceptance；
4. 缺证据返回 `pending/inconclusive` 和 `missing`，不是成功；
5. evidence 的 task/revision 不匹配返回 `REVISION_CONFLICT`/`STALE_RESULT`，不写入当前任务；
6. verifier 超时、世界冻结、RCON 断线和 query budget 超限映射为 `TIMEOUT`、`PAUSED`、`UNAVAILABLE`、`INVALID_INPUT`；不把查询失败当成世界事实；
7. 只有 Coordinator 收到 `VerificationResult.passed` 才将 Task 变为 `verified`、释放 lease 并发布 `task.verified`；
8. 重复 evidence/request 必须幂等；服务端不会用同一请求重复推进 revision。

### 7.3 旧 endpoint 对应关系

- 当前 `GET /mct/coordination/state`：保留路径，改为 Coordinator 的 bounded read view；
- 当前 `POST /mct/coordination/evidence`：保留路径，改为 `WorldEvidenceAdapter -> EvidenceStore -> VerificationPolicy -> Coordinator` 链；
- `coordination.recordEvidence()` 与 `coordination.verifyTask()` 的结构化匹配和错误语义迁入 Coordinator；
- `convo-score.mjs`、RCON scorer、真实 Minecraft observer 是 evidence producer，不属于 MindServer 领域逻辑；
- `verifyRequest()` 的 token 判断迁入独立 `VerifierAuth`，不让每个 socket handler 自己复制鉴权。

## 8. Run lifecycle 和故障语义

### 8.1 Run 状态机

```text
created
  -> starting
  -> running
  -> pause_requested -> paused -> running
  -> stop_requested -> stopping -> finished
  -> failed
```

`finished`、`failed` 是终态；重启不会把旧 run 改回 running。每个 run 保存：

```ts
interface RunRecord {
  runId: string;
  processId: string;
  status: 'created'|'starting'|'running'|'pause_requested'|'paused'|'stop_requested'|'stopping'|'finished'|'failed';
  startedAt: number | null;
  endedAt: number | null;
  activeAgentIds: string[];
  eventSequence: number;
  failure: { code: string; message: string } | null;
}
```

### 8.2 启动

```text
Supervisor.startRun(config)
  -> create runId/processId
  -> create Coordinator + EventSink + session registry
  -> bind HTTP/Socket transport
  -> register AgentRuntime identities
  -> start runtime processes
  -> await all required agent.ready + world.ready
  -> world.run_started event
  -> status=running
```

在 `running` 之前：

- 不接受 action start、task verify 或需要 world ready 的 evidence；
- 可接受 health、identity handshake 和有限的 state query；
- 任一必需组件启动失败，run 进入 `failed`，已启动 Runtime 按 stop 流程退出；
- 监听端口已绑定不等于 run 已 running，状态以 barrier/ready ack 为准。

### 8.3 暂停、恢复、停止

**暂停：**

1. Supervisor/Coordinator 将 run 标记 `pause_requested`，拒绝新 Decision/Intent admission 和 action start；
2. 各 AgentRuntime 取消模型入口、消息消费和 active action，等待 `ActionResult`；
3. WorldAdapter.freeze 确认世界 tick、物理和生存消耗冻结；
4. 所有 Runtime、ActionExecutor、WorldAdapter ack 后才进入 `paused`；
5. paused 仍可查询 EventSink snapshot 和只读 Observation，不可发送 action。

**恢复：**

1. 解除 world freeze，进入 `running` 前重新采集 Observation；
2. 刷新 Belief/Plan view，旧 generation 的结果全部 stale-drop；
3. 不续跑被取消的 Action，由 Runtime 产生新 Intent/Action。

**停止：**

1. `stop_requested` 阻止新写请求，向 Runtime、WorldAdapter、verifier subscription 发 cancel/close；
2. 等待 action cancellation ack、world close ack、session disconnect 和 EventSink.flush；
3. 记录 `run.finished` 或 `run.failed`，写入 `endedAt`；
4. 关闭 intervals/listeners/socket/HTTP server；不得依赖 `process.exit()` 作为正常状态转移；
5. 强制退出必须由 Supervisor 记录 `shutdown_forced`，旧 run 不伪装成已优雅完成。

### 8.4 断线、租约和重启

- Agent socket 断线发布 session event；Coordinator 根据 lease TTL/watchdog 回收失联 owner；
- Socket reconnect 不继承旧 connectionId，必须新建 session 并读取当前 state；
- AgentRuntime 重启生成新 processId/generation；旧 action 的晚到结果为 `STALE_RESULT`；
- run 级 host 重启默认结束当前 run 并创建新的 runId；事件文件只供复盘，不自动恢复 Task/lease；
- verifier/RCON 断线只产生 evidence ingestion error，不将 Task 自动标成 verified/failed；
- host 的 watchdog 可以调用 Coordinator.watchdog，但不是第二状态机；所有状态变化仍由 Coordinator 事件产生。

## 9. 旧入口删除顺序

每一步完成静态检查和对应 smoke 后，删除被替代入口；禁止新旧入口在同一生产 run 双写。

### Step 0：先定义 host ports（不改旧生产入口）

- 落盘 `RUNTIME-PORTS.md`、本计划和纯领域 schema；
- 实现 fake Runtime/Coordinator/EventSink host 测试；
- 验证所有请求带 run/session/request/revision 元数据；
- 此阶段旧 MindServer 仍可运行，但新 host 只能以离线测试方式运行。

### Step 1：Host shell 和 identity

- 新建 `src/mct/transport/mindserver_host.js`、`identity/session_registry.js`、`rpc_dispatcher.js`；
- 将 `createMindServer()` 的绑定/健康检查/连接身份抽出；
- 将 `src/mindcraft/mindcraft.js` 的 run/start/stop 生命周期接到 `RuntimeSupervisor`；
- 先切换 hello/login/agents status，保留静态 UI，但不让新 host 调用旧 PlanBook。

### Step 2：CollaborationTransport

- 以 `MessageEnvelope` 取代 `chat-message`、`send-message`、`plans-sync` 的自由参数；
- `src/agent/mindserver_proxy.js` 改成注入的 transport client 后，删除 socket handler 对 `conversation.js` 的直接调用；
- `src/agent/conversation.js` 只保留迁移期间的消息解析参考，生产入口改为 Runtime EventQueue；
- 通过 direct/group/reply/duplicate/offline/reconnect smoke 后删除旧 chat route。

### Step 3：Coordinator RPC

- 从 `src/mindcraft/coordination/kernel.js` 迁移 Task/Lease/Barrier/Verification 状态语义到唯一 Coordinator；
- 先接 canonical RPC，再迁移旧命令调用方；
- 删除 `PlanBook`、`VoteBook` 和 `PlanCoordinationAdapter` 的 host import；
- 删除旧 `create-plan/revise-plan/plan-action` 与 `coordination-*` socket handlers；
- `resource_claims.js` 合并进统一 LeaseBook 后删除独立资源簿。

### Step 4：EventSink/snapshot

- 将 `TelemetryStore` 封装为 EventSink/RunRecorder adapter，接收统一 DomainEvent；
- 将 `agent_telemetry.js` 的 action/message 事件改成订阅投影；
- 删除 `mindserver.js` 中任意 `telemetryStore.record()` 直接改变协调状态的路径；
- 通过 sequence/idempotency/reset/bounded snapshot smoke 后删除旧 telemetry-event wire。

### Step 5：World verifier

- 新 verifier route 先实现 `GET/POST /mct/coordination/{state,evidence}`；
- 注入 VerifierAuth、WorldEvidenceAdapter、EvidenceStore、VerificationPolicy；
- 将旧 `coordination-record-evidence`/`verifyTask` 调用转为 Coordinator command；
- 通过 missing/accepted/revision conflict/stale/duplicate/verified smoke 后删除旧 inline verifier 逻辑。

### Step 6：Runtime process cutover

- `src/process/agent_process.js` 的 spawn/restart 保留 Supervisor 能力，入口改为 `AgentRuntime`；
- 新 Runtime 完成 observe -> decision -> intent -> task -> action -> evidence -> verify 闭环；
- 删除 `mindcraft.js` 对旧 `Agent` 创建/停止/销毁入口的生产依赖；
- 删除 `agent.js`、`SelfPrompter`、旧 `ActionManager`、旧 `ConversationManager`、旧 `modes` 的运行时 import。

### Step 7：旧 MindServer 退役

最后删除/归档：

```text
src/mindcraft/mindserver.js 中的 PlanBook/VoteBook/ResourceClaimBook/PlanAdapter imports
src/mindcraft/mindserver.js 中的旧 socket event handlers
src/mindcraft/mindserver.js 中的 get-full-state 轮询作为事实源
src/agent/mindserver_proxy.js singleton domain state
src/agent/conversation.js direct Agent callbacks
src/mindcraft/plans.js
src/mindcraft/votes.js
src/mindcraft/coordination/plan_adapter.js
src/mindcraft/resource_claims.js
```

保留能力必须在新 adapter 下被引用，而不是以旧接口名称继续暴露。每一步只删除旧生产入口，不删除仍有独立迁移测试引用的底层 driver，直到新 port 验收完成。

## 10. 真实切换验收

### 10.1 静态验收

- `git diff --check` 通过；本计划和实现不引入尾随空格、冲突标记或错误换行；
- 生产入口只创建一个 RuntimeSupervisor/AgentRuntime host；
- `mindserver.js` 不再 import `PlanBook`、`VoteBook`、`PlanCoordinationAdapter`、旧 `Agent` 或模型 SDK；
- Runtime/domain/Coordinator/EventSink 依赖图无 Socket/Express/Mineflayer/model SDK 反向依赖；
- 代码搜索确认 `SelfPrompter`、`ConversationManager`、`PlanBook`、`PlanCoordinationAdapter`、旧 `ActionManager` 不在新生产 import 图；
- 旧代码未被本计划文档修改；所有迁移差异可按步骤审查。

### 10.2 离线 host smoke

1. **Identity**：未知 agent、重复 login、actor spoof、run mismatch、reconnect session replacement；
2. **Transport**：direct/group/reply、recipients、duplicate message、offline queue、disconnect/reconnect、消息不直接执行 action；
3. **Coordinator RPC**：Task DAG、claim 独占、lease TTL、owner、heartbeat、barrier、retry/cancel、revision conflict；
4. **Stale/cancel**：旧 generation/action late result 不改变状态，pause/stop 产生 cancellation 和 stale event；
5. **EventSink**：append-only、duplicate idempotency、sequence、parentIds、snapshot after/reset/limit、sink failure 不反写状态；
6. **Verifier**：缺 world evidence 不 verified；Plan report/Action success 不满足 world acceptance；重复 evidence 和 stale revision 可解释；
7. **Lifecycle**：created -> starting -> running、pause barrier、resume fresh observation、graceful stop、forced shutdown、new processId/runId。

### 10.3 真实三 Agent 验收

短程任务必须观察到完整链：

```text
session.connected
-> agent.ready
-> observation
-> decision.requested/completed
-> intent.admitted
-> task.claimed
-> task.started
-> action heartbeat(s)
-> action.result
-> world_state evidence
-> verification.completed
-> task.verified
```

验收矩阵：

| 场景 | 必须证明 |
|---|---|
| 短程资源任务 | 三 Agent 身份正确；lease 独占；action success 与 world verified 分离 |
| 跨昼夜旅行 | pause/resume、食物/世界 tick evidence、掉队/重连可追踪 |
| 800 格旅行 | navigation rejection reason 进入 Observation/Evidence；不能把 `surface maxDrop=3` 误报为 host/action 卡死 |
| Agent 重启 | 新 `processId`/generation；旧结果 stale；当前 run/revision 不被旧缓存覆盖 |
| verifier 断线 | evidence ingestion error 可见；任务保持 pending/inconclusive，不伪造 verified |
| 观察端 | snapshot/broadcast 只读；观察端不能启动 action、改 Task 或写 evidence |

完成真实验收的最低证据：

- run record、事件 JSONL、Coordinator snapshot、verifier request/response 摘要；
- 每个关键事件均有 `runId/sequence/id/parentIds/revision`；
- 可由 `runId -> event sequence -> parentIds` 反查到 observation、decision、intent、task、action、evidence、verification；
- 未覆盖项明确标记 `not covered`，不能用旧 PlanBook 自报或 UI 画面替代。

## 11. 回滚和变更审查

- 本文对应的实现每个阶段保持小提交，旧代码只在删除阶段按表处理；
- 切换前保留旧代码的可回滚提交，但不在同一 run 让旧、新 host 双写；
- 若新 host smoke 失败，停止新 run、保留 EventSink 记录，回到上一个完整 host 提交；不要用旧事件重放外部 Action；
- 任何新增 endpoint、事件字段或状态转移都必须更新本计划、`RUNTIME-PORTS.md` 和对应 smoke；
- 端口 wire schema 变化必须增加 `schema_version`，旧 revision 不得静默解释为新 revision；
- 迁移完成后，本计划与 ARCHITECTURE-REWRITE/REWRITE-MIGRATION-MAP 的删除边界必须一致；出现双写或隐式兼容入口时，切换验收失败。

## 12. 完成定义

MindServer 重写只有同时满足以下条件才算完成：

1. MindServer host 只提供身份、传输、Coordinator RPC、EventSink snapshot/broadcast、verifier endpoint 和 run lifecycle；
2. Coordinator 是唯一 Plan/Task/Lease/Barrier/Evidence/Verification 状态真源；
3. 所有 AgentRuntime 输入、协作消息、RPC 和 verifier 结果都经过结构化 port；
4. EventSink append-only，观察端只读，telemetry 不反向改变领域状态；
5. 旧 PlanBook/VoteBook/PlanAdapter/旧 conversation/action/command 入口已从生产 import 图删除；
6. 三 Agent 真实运行通过完整 action -> world evidence -> verification 链，并保留可审查证据；
7. run pause/resume/stop、断线/重启、revision conflict、cancel/stale 规则均有离线 smoke 和真实运行证据。

本文件只定义 MindServer host 的切换计划；具体实现必须继续遵守 [`RUNTIME-PORTS.md`](./RUNTIME-PORTS.md) 的端口契约，并按上述删除顺序推进。
