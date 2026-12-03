# 通用协调内核（Phase 1）

`src/mindcraft/coordination/` 提供一个纯内存、无 Minecraft 依赖的多 Agent 协调内核。它只管理任务承诺、租约、动作生命期、证据、同步屏障和过期回收；不读取世界、不调用 Agent skill、不访问 Socket，也不替代 MindServer 的传输层。

## 公共入口

```js
import {
  CoordinationKernel,
  CoordinationError,
  TASK_STATES,
  TERMINAL_TASK_STATES,
  BARRIER_TYPES,
  validateTaskSpec,
} from './src/mindcraft/coordination/index.js';
```

### `new CoordinationKernel(options)`

```js
const kernel = new CoordinationKernel({
  now: () => Date.now(),       // 可注入测试时钟
  defaultLeaseMs: 30_000,
  actionStaleMs: 45_000,
});
```

内核不会自行创建 timer。宿主在自己的 scheduler 中周期调用 `watchdog(now)`。

## TaskSpec

```js
{
  id: 'collect-food',
  objective: 'obtain food',
  description: 'obtain food for the team',
  capabilities: ['collect'],
  dependencies: [],
  preconditions: [],
  effects: [],
  acceptance: [
    { type: 'inventory', key: 'food', min: 8 },
  ],
  priority: 50,
  deadlineAt: null,
  maxAttempts: 3,
  metadata: {}
}
```

必填字段是 `id` 与 `objective`。`validateTaskSpec()` 会标准化数组、默认 description/maxAttempts/priority，并拒绝重复或无效字段。

任务状态：

```text
draft -> ready -> assigned -> running -> verified
                         ├-> blocked -> ready
                         ├-> failed  -> ready
                         └-> cancelled
```

`verified` 和 `cancelled` 是终态。任务的 `dependencies` 必须先进入 `verified` 才能 `markReady()`。

## 任务与租约 API

```js
kernel.createTask(spec)
kernel.markReady(taskId, { expectedRevision })
kernel.claimTask(taskId, agent, { ttlMs, expectedRevision })
kernel.startTask(taskId, agent, { actionId, leaseId, expectedRevision })
kernel.heartbeat(taskId, agent, { leaseId, actionId, expectedRevision })
kernel.blockTask(taskId, agent, reason, { leaseId, expectedRevision })
kernel.failTask(taskId, reason, { agent, leaseId, expectedRevision })
kernel.retryTask(taskId, { expectedRevision })
kernel.cancelTask(taskId, reason, { expectedRevision })
```

### Lease 语义

- `claimTask()` 创建唯一 lease，保存 owner、TTL、heartbeat 时间和到期时间。
- 同一个 ready 任务不能被两个 Agent claim；重复 claim 返回 `TASK_CLAIMED`。
- `heartbeat()` 同时续租 lease 和 action heartbeat。
- owner、leaseId、actionId、revision 均会校验。
- 过期 lease 由 `watchdog()` 回收并把任务恢复到 `ready`。
- 当前 kernel 不启动后台 timer，避免测试和宿主生命周期被隐藏状态影响。

## Evidence-based verify

```js
kernel.recordEvidence(taskId, [
  { type: 'plan_report', data: { status: 'done', note: 'reported by agent' } },
], { agent, expectedRevision }); // records only; never verifies

kernel.verifyTask(taskId, [
  { type: 'world_state', data: { task_id: taskId, verified: true } },
], { agent, leaseId, expectedRevision });
```

返回：

```js
{
  verified: false,
  missing: [...],
  task: {...}
}
```

`recordEvidence()` 只追加宿主观察到的 evidence 并保持任务未验证；它适合接收旧 PlanBook 的 `done/blocked/reopen` 自报。只有 `verifyTask()` 收到满足 acceptance 的世界证据后，任务才进入 `verified` 并释放 lease/action。支持：

- 字符串类型匹配：`'inventory'`
- `{ type, key, equals }`
- `{ type, key, min }`
- `{ type, key, max }`
- `{ type, match: { ... } }`

Evidence 是宿主提供的观察结果；内核只做结构化匹配，不声称自己验证了 Minecraft 世界。

## Barrier

```js
kernel.createBarrier({
  id: 'meet-1',
  type: 'all_of',       // all_of | quorum
  members: ['A', 'B', 'C'],
  deadlineAt: null,
});

kernel.signalBarrier('meet-1', 'A', { expectedRevision });
```

- `all_of`：所有成员 signal 后释放。
- `quorum`：达到 `quorum` 数量后释放。
- 重复 signal 幂等。
- 非成员 signal 返回 `INVALID_MEMBER`。
- barrier deadline 到期后由 watchdog 标记 `failed`。
- barrier 的 signal/释放只是协调事实；是否真的到达，需要宿主将世界观察结果转成 signal 前的 evidence。

## Watchdog

```js
const result = kernel.watchdog(Date.now());
```

watchdog 检查：

1. TaskSpec deadline：任务转 `failed`，原因 `deadline_exceeded`；
2. running action heartbeat：超过 `actionStaleMs`，任务转 `blocked`，原因 `stale_action`；
3. lease expiry：释放 owner/action/lease，任务转 `ready`；
4. barrier deadline：barrier 转 `failed`。

返回变更任务列表，同时追加 `watchdog.run` 事件。

## 事件记录

`kernel.eventLog()` 返回有序、不可共享引用的事件快照：

```js
{
  sequence: 12,
  type: 'task.heartbeat',
  at: 1700000000000,
  payload: {
    taskId: 'collect-food',
    agent: 'A',
    leaseId: 'lease-1',
    actionId: 'action-1',
    expiresAt: 1700000030000,
    revision: 5
  }
}
```

事件类别包括：

- task：`created`、`ready`、`claimed`、`started`、`heartbeat`、`action_completed`、`evidence`、`evidence_recorded`、`verified`、`blocked`、`failed`、`retry`、`cancelled`、`lease_expired`、`deadline_exceeded`
- action：`stale`
- barrier：`created`、`waiting`、`signal`、`released`、`deadline_exceeded`
- kernel：`watchdog.run`

错误统一为 `CoordinationError`，包含 `code`；常见 code：

```text
INVALID_SPEC
DUPLICATE_TASK
VERSION_CONFLICT
TASK_CLAIMED
NOT_OWNER
LEASE_MISMATCH
LEASE_EXPIRED
ACTION_MISMATCH
INVALID_TRANSITION
INVALID_EVIDENCE
DEPENDENCY_NOT_READY
RETRY_EXHAUSTED
INVALID_BARRIER
INVALID_MEMBER
```

## 与 MindServer 的集成

当前工作树已经提供第一版 adapter：

```text
Agent command / Socket RPC
  -> MindServer identity check
  -> CoordinationKernel method
  -> coordination-changed broadcast + telemetry/watchdog
```

已提供的 socket 事件包括：

```text
coordination-create-task
coordination-mark-ready
coordination-claim-task
coordination-start-task
coordination-heartbeat
coordination-block-task
coordination-fail-task
coordination-retry-task
coordination-cancel-task
coordination-verify-task
coordination-create-barrier
coordination-action-start
coordination-action-heartbeat
coordination-action-finish
coordination-record-evidence
coordination-state
```

Agent 侧命令接口包括 `!taskCreate`、`!taskReady`、`!taskClaim`、`!taskStart`、`!taskHeartbeat`、`!taskBlock`、`!taskVerify`、`!barrierCreate`、`!barrierSignal` 和 `!coordinationState`。

现有 `PlanBook` 仍保持原有投票和自由文本兼容；批准计划的 task 会被 `PlanCoordinationAdapter` 镜像为带稳定 ID 的 coordination task。计划批准后，已有 claimant 会获得 coordination lease。`AgentTelemetry` 在 ActionManager 的 action start 时自动调用 `coordination-action-start`，在动作运行期间每 10 秒发送 `coordination-action-heartbeat`，在动作结束时调用 `coordination-action-finish`。成功 finish 只把 action 标记为 completed，不会验证 Minecraft 任务；失败 finish 会将任务标记为 failed。旧 `!plan done/blocked/reopen` 只会通过 `recordEvidence()` 写入 `evidence_pending`，不会进入 `verified`。只有调用 `!taskVerify` 并满足 world-state acceptance 后才进入 coordination `verified`。计划 revision 会取消旧 revision 的未终态镜像任务。两套状态暂时并行，避免一次改动破坏已有运行。

MindServer watchdog 每秒运行一次；Agent socket 身份决定 owner，客户端提交的 actor 字段不会覆盖服务端身份。
## Mode 优先级接口

`ModeController` 现在提供轻量协调策略，不改变原有模式默认顺序：

```js
bot.modes.setCoordinationPolicy('torch_placing', {
  priority: 20,
  blocked: false,
  cooldownMs: 15_000,
});
bot.modes.getCoordinationPolicy('torch_placing');
bot.modes.clearCoordinationPolicy('torch_placing');
```

策略字段：

- `priority`：供宿主 scheduler/adapter 使用的优先级元数据；
- `blocked`：临时禁止该 mode 运行；
- `cooldownMs`：失败后的冷却时长；
- `noteCoordinationResult()`：失败时写入 cooldown，成功不会延长已有 cooldown。

失败 action 会先产生 `failed` 事件；当 `attempts < maxAttempts` 时，MindServer 自动执行一次 `retryTask()` 并把原 claimant 重新 claim，返回 `retryable=true`。达到上限后保留 `failed` 终态，等待 PlanBook revision 或人工 replan。`PlanCoordinationAdapter` 会根据任务描述推导 `capabilities` 与 `action_patterns`（例如采集任务匹配 `action:collectBlocks`，合成任务匹配 `action:craftRecipe`，放置任务匹配 `action:placeBlock`）。Agent action start 只有在 label 匹配时才会占用对应 lease；没有匹配时保留任务为 assigned，等待更合适的 action。外部 RCON/telemetry verifier 可通过 `coordination-record-evidence` 或 token-gated HTTP `POST /mct/coordination/evidence` 写入 `world_state` evidence，再调用 `coordination-verify-task` 完成闭环。`GET /mct/coordination/state` 可供 scorer 选择当前 revision 的 task。若旧 lease 已过期，task 进入 ready 且仍保留 PlanBook claimant metadata；匹配 action start 时会先重新 claim，再调用 `startTask()`。

- 纯内存：进程重启后任务、lease、barrier 全部丢失；需要持久化时由宿主保存 event log/snapshot。
- 无后台 timer：watchdog 需要宿主定时调用。
- 不执行动作：kernel 不启动/停止导航、采集、战斗或聊天。
- 不读取隐私状态：不会自行读取队友位置、背包、动作或模型上下文。
- Evidence 匹配是结构化谓词，不是世界真值证明；Minecraft/RCON/遥测 verifier 仍需由外部实现。
- 任务依赖目前只检查任务状态，不做循环依赖静态图检查；宿主应在接收 TaskSpec 时补充 DAG 校验。
- `retryTask()` 依赖 action/attempt 正确记录；当前 kernel 不自动选择新 Agent。
- barrier 的 `signal` 不是 arrival 验证；到达判定必须由外部观察端提供 evidence。

## 离线验证

```powershell
node tools/mct-mvp/coordination-smoke.mjs
npm run mct:coordination-server-smoke
npm run mct:plan-adapter-server-smoke
npm run mct:action-coordination-smoke
npm run mct:telemetry-coordination-smoke
npm run mct:coordination-evidence-http-smoke
npm run mct:mode-priority-smoke
```

当前结果：内核 smoke 23 项、MindServer socket smoke 8 项、PlanBook adapter smoke 6 项、PlanBook adapter server smoke 3 项、action coordination smoke 6 项、AgentTelemetry coordination smoke 2 项、HTTP evidence smoke 1 项、mode priority smoke 4 项通过。已有 `plans-smoke` 29 项与 `plans-integration-smoke` 16 项也通过，说明旧 PlanBook/投票命令仍可用。
