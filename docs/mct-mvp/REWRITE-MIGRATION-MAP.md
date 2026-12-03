# MCT 激进重写迁移边界

> 状态：Stage 3 首个生产组合切片已落盘，旧生产入口仍未切换
> 规则：新核心优先；旧实现不构成兼容约束；不保留 PlanBook/Coordination 双写或 Agent 多回环并行。
> 依据：当前工作树代码、`ARCHITECTURE-REWRITE.md`、MCT 导航/协作/遥测实跑复盘。

## 1. 迁移目标

生产入口从当前的多入口 Agent 编排切换为单一 `AgentRuntime`：

```text
RuntimeInput/EventQueue
  -> ObservationStore
  -> BeliefReducer
  -> DecisionPolicy
  -> IntentValidator
  -> IntentScheduler
  -> Coordinator
  -> ActionExecutor
  -> EvidenceStore
  -> VerificationPolicy
  -> EventSink
  -> 下一轮 RuntimeInput
```

新核心只接受结构化领域对象。Mineflayer、Socket.IO、模型 SDK、RCON、JSONL 和 Fabric 观察端都位于 adapter/transport/infrastructure 边界。

## 2. 现有模块迁移总表

| 现有模块 | 当前职责 | 新归属 | 处理方式 |
|---|---|---|---|
| `src/agent/agent.js` | Agent 初始化、消息、模型、命令、动作、目标、遥测混合编排 | `src/runtime/agent_runtime.js`、RuntimeReducer、DecisionPolicy、EventQueue | **重写并退役**；不拆成旧对象继续串联 |
| `src/agent/action_manager.js` | 动作互斥、停止、超时、动作结果 | `runtime/execution/action_scheduler.js`、`action_executor.js` | **重写**；只接收 Intent，不读模型文本、不直接操作 Coordinator 网络 |
| `src/agent/self_prompter.js` | 自提示循环、目标持续推进、暂停 | `runtime/decision/decision_loop.js`、Runtime 状态机、RunBarrier | **删除旧循环**；暂停不得只停止 self-prompt |
| `src/agent/conversation.js` | 私聊/群聊队列、drain、talk-only、回复路由 | `runtime/collaboration/collaboration_bus.js`、Runtime EventQueue | **重写**；消息先成为 Observation/Input，不直接递归调用 Agent |
| `src/agent/modes.js` | tick 自动模式、隐式中断、恢复和自保 | `runtime/decision/reactive_policy.js`、IntentScheduler | **重写**；mode 只能产生高优先级 Intent |
| `src/agent/commands/index.js` | 文本命令解析和参数校验 | `runtime/ports/input_parser.js`、Intent/CoordinatorCommand schema | **重写**；旧 `!command` 可作为外部输入，但不是模型到执行器协议 |
| `src/agent/commands/actions.js` | 命令到 skills 的直接分派 | `runtime/intent/intent_registry.js`、ActionCapability registry | **重写**；每个 action 先经过 admission/scheduler |
| `src/agent/commands/queries.js` | 直接查询 bot/world | `observation/query_service.js` | **重写**；返回 Observation/Belief view，不拼接自由文本作为事实 |
| `src/agent/library/full_state.js` | 混合 bot、会话、mode 和世界状态 | `adapters/minecraft/minecraft_observation_adapter.js` + BeliefBuilder | **删除混合快照**；对话和“当前认为”不伪装成世界观察 |
| `src/agent/library/world.js` | Mineflayer 世界查询和工具函数 | `adapters/minecraft/world_adapter.js`、Observation providers、Action helpers | **保留能力、重写边界**；禁止被领域层直接 import |
| `src/agent/library/navigation.js` | 目标、策略、预览、执行、取消、进度 | `adapters/minecraft/navigation_action.js` | **保留算法、重写 Action 接口**；返回 ActionResult/Evidence |
| `src/agent/library/skill_navigation.js` | 移动、跟随、脱困、地表和门 | Minecraft ActionExecutor capabilities | **重写封装**；每个技能成为可取消 capability |
| `src/agent/library/skills.js` | 采集、制作、放置、战斗、交互等全部技能 | `adapters/minecraft/capabilities/*` | **拆分并重写**；保留已验证 Mineflayer 行为和补丁，不保留旧公共 barrel 作为核心接口 |
| `src/agent/library/skill_resources.js` | 资源聚类和资源 claim 请求 | Coordinator ResourceLease adapter | **重写**；资源租约与 TaskLease 共用 Lease 协议，业务类型分开 |
| `src/agent/history.js` | 对话历史、摘要和上下文预算 | `runtime/context/history_store.js` | **重写为上下文存储**；不是 Observation/Evidence 真源 |
| `src/agent/memory_bank.js` | 位置记忆 | Belief/Memory adapter | **重写**；位置记忆必须有来源、时间和有效期 |
| `src/models/prompter.js` | prompt 拼装、模型调用、skill docs、计划上下文 | `adapters/model/model_gateway.js` + DecisionContextBuilder | **重写**；模型只返回 schema 合法 Decision |
| `src/models/*` | 各供应商模型实现 | `adapters/model/providers/*` | **保留并改接口**；统一 ModelGateway，不让领域对象 import SDK |
| `src/mindcraft/plans.js` | PlanBook、任务、认领、报告、会面和批准 | `runtime/coordination/coordinator.js` 的 PlanStore/PlanMachine | **删除旧 PlanBook**；不做镜像、不双写 |
| `src/mindcraft/votes.js` | VoteBook 和投票规则 | `runtime/collaboration/consensus_service.js` | **重写并并入协作核心**；Proposal/Vote 是协作事件，不是独立计划真源 |
| `src/mindcraft/coordination/kernel.js` | Task、lease、action heartbeat、barrier、evidence 状态机 | `runtime/coordination/coordinator.js`、TaskMachine、LeaseBook、BarrierMachine | **迁移语义、重写实现**；它成为唯一 Task/Lease/Barrier 真源 |
| `src/mindcraft/coordination/plan_adapter.js` | PlanBook 到 Coordination 镜像 | 无替代物 | **删除**；Coordinator 直接从统一 Plan revision 建 Task DAG |
| `src/mindcraft/resource_claims.js` | 独立资源 TTL lease | `runtime/coordination/lease_book.js` 的 resource lease | **删除独立实现**；统一 Lease 事件与过期处理 |
| `src/mindcraft/mindserver.js` | Socket hub、计划、投票、资源、协调、遥测、HTTP | `transport/mindserver_transport.js` + Coordinator host + EventSink host | **大幅重写**；保留连接/身份/广播/HTTP 边界，移除领域决策和直接 skill 调用 |
| `src/agent/mindserver_proxy.js` | Agent 到 MindServer 的所有 RPC | `ports/collaboration_transport.js`、`ports/coordinator_client.js` | **重写**；按领域端口拆分，禁止 singleton 作为领域状态源 |
| `src/observability/agent_telemetry.js` | Agent 侧事件捕获和父链 | `adapters/observability/event_sink.js` | **保留投影能力、重写输入**；只订阅统一领域事件 |
| `src/mindcraft/telemetry_store.js` | JSONL/run/snapshot | `adapters/observability/run_recorder.js` | **保留存储职责**；不能反向写 Runtime/Task 状态 |
| `client/observatory` | 只读轨迹和事件显示 | EventSink snapshot consumer | **保留并改 schema 适配**；始终只读 |
| `src/process/agent_process.js` | Agent 子进程启动、退出和重启 | `src/process/runtime_supervisor.js` | **保留职责、改入口**；只启动/停止一个 AgentRuntime |
| `patches/*` | Mineflayer/pathfinder/collectblock 真实缺陷修复 | Minecraft infrastructure | **保留并重新验证**；不让补丁定义领域抽象 |

## 3. 新旧接口边界

### 3.1 ObservationPort

```js
WorldAdapter -> ObservationEvent
ObservationStore.append(event)
BeliefBuilder.reduce(observations)
```

第一批来源：

- Mineflayer 自身位置、生命、饥饿、背包、装备、维度和世界 tick；
- 附近方块、实体、玩家和洞穴风险；
- Pathfinder 目标、路径、reset、抵达、取消和 timeout；
- 世界死亡、重生、进食和时间边界；
- Collaboration message delivery；
- 外部 RCON/world verifier。

约束：Observation 只能表达观测事实，不能含模型建议、任务完成结论或未经标注的队友私有状态。

### 3.2 DecisionPort

```js
DecisionContext -> ModelGateway -> Decision
Decision -> IntentValidator -> Intent
```

模型不得直接：

- 持有 bot/socket 引用；
- 调用旧 `executeCommand()`；
- 产生可执行任意 JS；
- 通过字符串中的 `!command` 绕过 schema；
- 将“我已完成”写为 verified。

### 3.3 CollaborationPort

```js
CollaborationRuntime
├─ MessageBus
├─ ConsensusService
├─ PlanStore
├─ TaskStore
├─ LeaseBook
└─ BarrierStore
```

Socket 只负责传输和身份。所有跨 Agent 操作都转成 CollaborationEvent/Coordinator command，由服务端验证 actor 身份、revision、lease 和权限。

### 3.4 ExecutionPort

```js
IntentScheduler -> ActionExecutor.start(intent)
ActionExecutor -> ActionResult
ActionResult -> EvidenceStore
```

capability 初始集合：

```text
observe
navigate
collect
craft
smelt
place
share
fight
sleep
wait
stop
replan
```

Navigation、collectblock、placement、auto-eat 和 pvp 作为底层 driver；ActionExecutor 负责 generation、取消、timeout、heartbeat 和结果结构化。

### 3.5 VerificationPort

```js
EvidenceStore.append(evidence)
VerificationPolicy.check(task, evidence)
Coordinator.applyVerification(result)
```

以下只能成为 `reported` 或 `derived` evidence：

- Agent 自述；
- Plan report；
- 模型输出；
- Action success；
- 普通聊天；
- 观察客户端画面。

需要世界目标完成时，至少要有 `world_state`，来源为 Minecraft observer、RCON 或明确受信任的 WorldEvidenceAdapter。

## 4. 删除与保留边界

### 4.1 必须从生产入口删除

- 旧 `Agent` 的 `_turn`/`_talkTurn`/`handleMessage` 多回环；
- `SelfPrompter` 自行重启 loop；
- `ConversationManager` 直接驱动 Agent 决策；
- `ModeController` tick 内直接启动 Action；
- PlanBook 与 Coordinator 双写；
- PlanCoordinationAdapter 镜像；
- `!plan done` 直接改变完成状态；
- ActionManager 直接调用 MindServer action RPC；
- 模型文本到 action 的隐式命令链；
- telemetry 反向改变任务状态；
- 领域模块访问全局 `agent`、`bot`、`settings` 或 `process.exit()`。

### 4.2 可以保留的底层能力

- Mineflayer 4.33 兼容补丁；
- Pathfinder placement 状态机补丁；
- collectblock cancel 修复；
- 导航的目标判定、surface 约束、进度和 recovery 算法；
- Mineflayer skills 的具体动作实现，迁移为 capability driver；
- DeepSeek/OpenAI/Codex 等模型供应商实现；
- JSONL recorder 和 Fabric 观察客户端；
- Supervisor 的进程生命周期能力。

保留代码不等于保留旧接口。底层实现必须通过新 port 接入。

## 5. 迁移阶段

### Stage 0：领域核心

已开始落盘：

- `src/mct/core/`：Observation、Belief、Decision、Intent、Plan、Task、Action、Evidence、Verification、Event、ID；
- `src/mct/collaboration/`：统一纯内存协作运行时；
- 对应离线 smoke。

下一步要求：所有新核心模块仅依赖纯 JavaScript 和领域契约。

### Stage 1：Runtime Shell

新建：

```text
src/mct/runtime/agent_runtime.js
src/mct/runtime/event_queue.js
src/mct/runtime/reducer.js
src/mct/runtime/decision_loop.js
src/mct/runtime/intent_scheduler.js
```

先使用 fake WorldAdapter、fake ModelGateway、fake ActionExecutor 和 fake EvidenceVerifier，验证：

```text
observation
→ belief
→ decision
→ intent
→ task claim
→ action
→ evidence
→ verification
```

### Stage 2：Coordinator

将当前 CoordinationKernel 的有效状态语义迁入新 Coordinator，但直接使用统一 Plan/Task contracts：

- Plan revision 直接创建 Task DAG；
- DAG 环检查；
- Task lease 和 resource lease 共用 LeaseBook 协议；
- Action start 必须绑定 task/revision/lease；
- stale result 丢弃；
- Verification 独立于 Action 完成。

Stage 2 完成后删除旧 PlanBook、PlanAdapter 和旧 coordination command API。

### Stage 3：Minecraft Adapter

本轮已完成第一片真实宿主组合、离线世界验证闭环和一条真实 Minecraft 单 Agent 短程闭环，但尚未切换旧生产入口：

- `MinecraftObservationAdapter` + `MineflayerWorldAdapter`：Mineflayer facade 只在 adapter 边界进入；
- `RealCapabilityDrivers`：注入式 navigate/collect/craft/smelt/place/fight/wait/observe/stop；
- `CapabilityDriverBridge` + `ActionExecutor`：统一 capability registry、取消、timeout、heartbeat、generation/revision；
- `ProductionBootstrap` + `MctProductionLauncher`：连接 bot、WorldAdapter、能力驱动和 ModelGateway；
- `configured-provider.js`：将配置模型转换成 ModelGateway JSON provider，不让模型 SDK 进入 Runtime/domain；
- `WorldEvidenceAdapter`：bounded world_state、source/trust、scope、worldTick、revision/stale metadata；
- `MctAgentRuntime.recordActionResult/recordWorldEvidence`：reported/observed evidence 分流；
- `CollaborationRuntime.verifyTask`：proof gate、Task verified、lease release、task.verified event；
- fake full-chain smoke：ActionResult → world evidence → VerificationPolicy → Coordinator verified；
- `MineflayerCapabilityFacade`：直接消费 bot 的 pathfinder/GoalNear/blockAt/wait/stop 等 primitive，向 RealCapabilityDrivers 提供统一高层 capability facade；
- `ProductionConfig`：将 host/port/auth/version/model/runtime 参数转换为 immutable launcher options，不再依赖旧 settings singleton；
- 独立 `run-production.mjs` host：只启动新 MctProductionLauncher，不调用旧 main.js；
- 真实短程证据：[`new-runtime-short-task-20261107-summary.json`](../../run/evidence/new-runtime-short-task-20261107-summary.json)；

仍待完成：

- 真实 capability driver 的逐 capability 现场迁移（observe/wait/navigate/collect/place/craft/fight/sleep 全部已验证）；
- 旧入口静态审计确认新 `src/mct` 无旧 import，但 `main.js` 仍使用旧 Mindcraft 入口；
- 真实 launcher 配置、模型 provider 和更多 world evidence 现场验证；
- 取消旧 `ActionManager`/mode/skills barrel 的生产引用。

接入清单：

- MinecraftObservationAdapter；
- NavigationActionExecutor；
- ResourceActionExecutor；
- Craft/Place/Share/Fight/Sleep capabilities；
- WorldEvidenceAdapter。

每个 adapter 只能产生/消费结构化对象，不得把旧 Agent 作为新 Runtime 的父对象。

### Stage 4：Model Adapter

现有模型供应商放在 ModelGateway 后：

```text
DecisionContext
  → provider request
  → structured Decision
  → schema validation
```

模型上下文中包含当前 Observation、Belief、Plan view、Task view、协作消息和约束；不包含队友未共享的私有位置/背包。

### Stage 5：Transport/Observability

MindServer 退化为：

- AgentRuntime transport host；
- 身份鉴权；
- Collaboration/Coordinator RPC；
- 事件广播；
- 只读 snapshot；
- verifier endpoint。

EventSink 将统一事件投影到 `events.jsonl` 和 Observatory。观察端没有控制权。

### Stage 6：生产切换

- 修改单一生产入口创建 AgentRuntime；
- 删除旧 Agent/Conversation/SelfPrompter/Modes/PlanBook/Adapter 入口；
- 旧 smoke 不再作为生产行为契约；
- 重新编写 Runtime/Collaboration/Coordinator/WorldEvidence smoke；
- 先短程任务，再跨夜，再 800 格。

## 6. 风险与验收

### 主要风险

1. 旧导航补丁和真实动作行为容易在迁移时丢失；先保留 adapter 内部实现，再重写上层边界。
2. 新 Runtime 若允许多个 loop，会重新制造旧问题；必须由 EventQueue + reducer 保证单一提交点。
3. Action completed 与 world verified 继续混淆；所有验证 smoke 必须要求 world evidence。
4. 协作 runtime 的共享状态若被 Agent 本地复制，会再次形成双账本；Coordinator 必须是服务端唯一真源。
5. 旧命令兼容会重新引入隐式语义；外部命令只能解析成结构化 Input/Intent。

### 离线验收

- 新领域模块在无 Minecraft、无 Socket、无模型密钥时可导入；
- 所有领域对象 ID、时间、来源和 parent IDs 可校验；
- Task DAG 的重复、缺失、循环依赖被拒绝；
- Task lease 独占、续租、过期和 owner 校验通过；
- Action 旧 revision 的晚到结果被丢弃；
- Plan report、聊天和 Action success 单独不能使 Task verified；
- resource lease 与 task lease 使用统一 lease 事件协议；
- Runtime pause barrier 在全部 ack 前不进入 paused；
- Event replay 不启动外部 action。

### 真实验收

完整链应出现：

```text
observation
→ decision
→ intent.admitted
→ task.claimed
→ task.started
→ heartbeat
→ action.result
→ world_state evidence
→ verification
→ task.verified
```

仅出现：

```text
task.started → heartbeat → action_completed
```

只能判定执行链通过，不能判定任务完成。

## 7. 当前新增产出

- [`ARCHITECTURE-REWRITE.md`](./ARCHITECTURE-REWRITE.md)：目标架构、状态机、依赖方向、删除边界和验收标准；
- [`src/mct/core/`](../../src/mct/core/)：纯领域契约；
- [`src/mct/collaboration/index.js`](../../src/mct/collaboration/index.js)：单共享状态源的协作运行时；
- [`src/mct/adapters/minecraft/real-capability-drivers.js`](../../src/mct/adapters/minecraft/real-capability-drivers.js)：注入式真实能力边界；
- [`src/mct/adapters/minecraft/capability-drivers.js`](../../src/mct/adapters/minecraft/capability-drivers.js)：CapabilityDriverBridge；
- [`src/mct/runtime/production-launcher.js`](../../src/mct/runtime/production-launcher.js)：真实宿主组合入口；
- [`src/mct/runtime/execution-contract.js`](../../src/mct/runtime/execution-contract.js)：ExecutionPort/CancellationToken/CapabilityContext；
- [`src/mct/runtime/action-executor-port.js`](../../src/mct/runtime/action-executor-port.js)：ActionExecutor 的统一执行端口适配；
- [`src/mct/adapters/model/configured-provider.js`](../../src/mct/adapters/model/configured-provider.js)：配置模型 provider 边界；
- [`src/mct/adapters/minecraft/world-evidence-adapter.js`](../../src/mct/adapters/minecraft/world-evidence-adapter.js)：bounded world_state evidence；
- [`src/mct/adapters/minecraft/mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js)：真实 bot primitive facade；
- [`src/mct/runtime/production-config.js`](../../src/mct/runtime/production-config.js)：immutable production config；
- [`tools/mct-rewrite/mineflayer-capability-facade-smoke.mjs`](../../tools/mct-rewrite/mineflayer-capability-facade-smoke.mjs)；
- [`tools/mct-rewrite/production-config-smoke.mjs`](../../tools/mct-rewrite/production-config-smoke.mjs)；
- [`tools/mct-rewrite/run-production.mjs`](../../tools/mct-rewrite/run-production.mjs)：新 Runtime 独立 host；
- [`REWRITE-ITERATION-20261107-03.md`](./REWRITE-ITERATION-20261107-03.md)：真实 Mineflayer facade 与 config 迭代记录；
- [`config/mct-mvp/new-runtime-short-survival.json`](../../config/mct-mvp/new-runtime-short-survival.json)：真实短程新 Runtime 配置；
- [`run/evidence/new-runtime-short-task-20261107-summary.json`](../../run/evidence/new-runtime-short-task-20261107-summary.json)：真实短程闭环摘要证据；
- [`REWRITE-ITERATION-20261107-04.md`](./REWRITE-ITERATION-20261107-04.md)：真实 Minecraft observe/wait/verification 记录；
- [`config/mct-mvp/new-runtime-short-navigate.json`](../../config/mct-mvp/new-runtime-short-navigate.json)：真实 navigate 短程配置；
- [`run/evidence/new-runtime-navigate-rerun-20261107.log`](../../run/evidence/new-runtime-navigate-rerun-20261107.log)：真实 navigate 运行摘要；
- [`REWRITE-ITERATION-20261107-05.md`](./REWRITE-ITERATION-20261107-05.md)：真实 navigate 短程记录；
- [`config/mct-mvp/new-runtime-short-collect.json`](../../config/mct-mvp/new-runtime-short-collect.json)：真实 collect 短程配置；
- [`run/evidence/new-runtime-collect-20261107.log`](../../run/evidence/new-runtime-collect-20261107.log)：真实 collect 证据；
- [`config/mct-mvp/new-runtime-short-place.json`](../../config/mct-mvp/new-runtime-short-place.json)：真实 place 短程配置；
- [`run/evidence/new-runtime-place-20261107.log`](../../run/evidence/new-runtime-place-20261107.log)：真实 place 证据；
- [`REWRITE-ITERATION-20261107-06.md`](./REWRITE-ITERATION-20261107-06.md)：真实 collect/place 记录；
- [`config/mct-mvp/new-runtime-short-craft.json`](../../config/mct-mvp/new-runtime-short-craft.json)：真实 craft 短程配置；
- [`run/evidence/new-runtime-craft-20261107.log`](../../run/evidence/new-runtime-craft-20261107.log)：真实 craft 证据；
- [`REWRITE-ITERATION-20261107-07.md`](./REWRITE-ITERATION-20261107-07.md)：真实 craft 记录；
- [`config/mct-mvp/new-runtime-short-fight.json`](../../config/mct-mvp/new-runtime-short-fight.json)：真实 fight 短程配置；
- [`run/evidence/new-runtime-fight-20261107.log`](../../run/evidence/new-runtime-fight-20261107.log)：真实 fight 证据；
- [`config/mct-mvp/new-runtime-short-sleep.json`](../../config/mct-mvp/new-runtime-short-sleep.json)：真实 sleep 短程配置；
- [`run/evidence/new-runtime-sleep-final-20261107.log`](../../run/evidence/new-runtime-sleep-final-20261107.log)：真实 sleep 证据；
- [`REWRITE-ITERATION-20261107-08.md`](./REWRITE-ITERATION-20261107-08.md)：真实 fight/sleep 记录；
- [`tools/mct-rewrite/legacy-boundary-audit.mjs`](../../tools/mct-rewrite/legacy-boundary-audit.mjs)：新 Runtime/旧入口静态审计；
- [`run/evidence/legacy-boundary-audit-20261107.json`](../../run/evidence/legacy-boundary-audit-20261107.json)：审计证据；
- [`REWRITE-ITERATION-20261107-09.md`](./REWRITE-ITERATION-20261107-09.md)：Capability 完成与旧入口边界记录；
- [`src/mct/adapters/model/openai-compatible-provider.js`](../../src/mct/adapters/model/openai-compatible-provider.js)：OpenAI-compatible structured Decision HTTP provider；
- [`tools/mct-rewrite/openai-compatible-provider-smoke.mjs`](../../tools/mct-rewrite/openai-compatible-provider-smoke.mjs)：HTTP/JSON/usage/schema smoke；
- [`REWRITE-ITERATION-20261107-10.md`](./REWRITE-ITERATION-20261107-10.md)：ModelGateway provider 记录；
- [`src/mct/transport/socketio-host.js`](../../src/mct/transport/socketio-host.js)：Socket.IO/Express 网络 Transport host；
- [`tools/mct-rewrite/socketio-transport-smoke.mjs`](../../tools/mct-rewrite/socketio-transport-smoke.mjs)：session/message/RPC/snapshot/health smoke；
- [`REWRITE-ITERATION-20261107-11.md`](./REWRITE-ITERATION-20261107-11.md)：Transport host 记录；
- [`src/mct/runtime/production-host.js`](../../src/mct/runtime/production-host.js)：AgentRuntime launcher + Socket Transport 一体化 host；
- [`tools/mct-rewrite/production-host-smoke.mjs`](../../tools/mct-rewrite/production-host-smoke.mjs)：session/message/runtime event/stop smoke；
- [`REWRITE-ITERATION-20261107-12.md`](./REWRITE-ITERATION-20261107-12.md)：ProductionHost 记录；
- [`tools/mct-rewrite/production-host-rpc-verification-smoke.mjs`](../../tools/mct-rewrite/production-host-rpc-verification-smoke.mjs)：多 Agent Task/Lease/Action/Evidence/Verification RPC smoke；
- [`REWRITE-ITERATION-20261107-13.md`](./REWRITE-ITERATION-20261107-13.md)：多 Agent Transport/RPC 闭环记录；
- [`tools/mct-rewrite/model-production-host-smoke.mjs`](../../tools/mct-rewrite/model-production-host-smoke.mjs)：ModelGateway→Intent→Action→Transport event 集成 smoke；
- [`REWRITE-ITERATION-20261107-14.md`](./REWRITE-ITERATION-20261107-14.md)：Model Decision 集成记录；
- [`main-mct.js`](../../main-mct.js)：候选新生产入口；
- [`src/mct/runtime/production-entry.js`](../../src/mct/runtime/production-entry.js)：新入口配置/host 组合；
- [`tools/mct-rewrite/production-entry-smoke.mjs`](../../tools/mct-rewrite/production-entry-smoke.mjs)：候选入口 smoke；
- [`docs/mct-mvp/LEGACY-CUTOVER-BATCH.md`](./LEGACY-CUTOVER-BATCH.md)：旧入口替换与删除批次；
- [`REWRITE-ITERATION-20261107-15.md`](./REWRITE-ITERATION-20261107-15.md)：候选新生产入口记录；
- [`tools/mct-rewrite/real-model-production-host-probe.mjs`](../../tools/mct-rewrite/real-model-production-host-probe.mjs)：实际 model.local provider→ProductionHost probe；
- [`run/evidence/real-model-production-20261107.json`](../../run/evidence/real-model-production-20261107.json)：实际 endpoint 结构化证据；
- [`REWRITE-ITERATION-20261107-16.md`](./REWRITE-ITERATION-20261107-16.md)：实际 ModelGateway 记录；
- [`config/mct-mvp/new-runtime-production.json`](../../config/mct-mvp/new-runtime-production.json)：默认新生产配置；
- [`REWRITE-ITERATION-20261107-17.md`](./REWRITE-ITERATION-20261107-17.md)：生产入口切换记录；
- [`REWRITE-ITERATION-20261107-18.md`](./REWRITE-ITERATION-20261107-18.md)：Batch 1 旧 Agent 核心删除记录；
- [`REWRITE-ITERATION-20261107-19.md`](./REWRITE-ITERATION-20261107-19.md)：Batch 2 PlanBook/Coordination 删除记录；
- [`REWRITE-ITERATION-20261107-20.md`](./REWRITE-ITERATION-20261107-20.md)：Batch 3 旧 main/MindServer 删除与最终收口记录；
- [`REWRITE-ITERATION-20261107-21.md`](./REWRITE-ITERATION-20261107-21.md)：Fabric Observatory 统一 EventSnapshot 适配记录；
- [`client/observatory/README.md`](../../client/observatory/README.md)：统一 `/snapshot` 地址、事件分类和只读边界。
- [`tools/mct-rewrite/core-contracts-smoke.mjs`](../../tools/mct-rewrite/core-contracts-smoke.mjs)；
- [`src/mct/verification/evidence-store.js`](../../src/mct/verification/evidence-store.js)：reported/observed 强制入口与 task scope 查询；
- [`tools/mct-rewrite/mineflayer-world-evidence-adapter-smoke.mjs`](../../tools/mct-rewrite/mineflayer-world-evidence-adapter-smoke.mjs)；
- [`tools/mct-rewrite/collaboration-verification-smoke.mjs`](../../tools/mct-rewrite/collaboration-verification-smoke.mjs)；
- [`tools/mct-rewrite/action-evidence-verification-smoke.mjs`](../../tools/mct-rewrite/action-evidence-verification-smoke.mjs)；
- [`REWRITE-ITERATION-20261107-02.md`](./REWRITE-ITERATION-20261107-02.md)：World Evidence 到 Task verified 闭环记录。
- [`tools/mct-rewrite/collaboration-smoke.mjs`](../../tools/mct-rewrite/collaboration-smoke.mjs)；
- [`tools/mct-rewrite/real-capability-drivers-smoke.mjs`](../../tools/mct-rewrite/real-capability-drivers-smoke.mjs)；
- [`tools/mct-rewrite/production-launcher-smoke.mjs`](../../tools/mct-rewrite/production-launcher-smoke.mjs)。
- [`REWRITE-ITERATION-20261107-01.md`](./REWRITE-ITERATION-20261107-01.md)：本轮 goal 迭代记录和下一轮切片。

MCT 激进统一重写已完成：真实 Minecraft capability、实际 ModelGateway Decision、ProductionHost、Socket Transport、Task/Lease/Evidence/Verification RPC、多 Agent 闭环均已验证；package start 已切换至 `main-mct.js`，Batch 1/2/3 旧 Agent、Conversation/SelfPrompter/Modes/ActionManager、PlanBook/Coordination、main.js/MindServer bootstrap 已删除；最终只保留 Observation→Belief→Decision→Intent→Plan/Task→Action→Evidence→Verification 控制链。
