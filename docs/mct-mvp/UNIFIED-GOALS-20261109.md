# 统一目标运行时：架构、协议、生命周期与迁移

日期：2026-11-09（Asia/Shanghai）。本文记录当前源码与已读取证据，不把源码实现、离线夹具、真实无模型执行和付费模型自主验收混为一个结论。

## 1. 结论与验证边界

最初提出的三项结构问题，当前均已完成源码实现：

| 问题 | 当前实现 |
| --- | --- |
| A：默认入口只接导航自治，资源目标另走一套循环 | 默认 [main-mct.js](../../main-mct.js) → 通用 ProductionEntry / Host → 每参与者一个 `UnifiedGoalController`；导航、采集、合成、放置共享同一决策工具链。 |
| B：启动时自动创建一个 delivery Task，程序代替模型做任务树 | Root 只声明用户终态；模型显式创建/修订 Plan 与 Task DAG、依赖、分工、承诺、领取、重试和验收。Host 不生成 delivery Task、材料链、路线、配方或生产顺序。 |
| C：Runtime 与 RPC 分别维护协调状态 | 生产组合为一个 run 创建一个 `CoordinationAuthorityService`；本地 Port、网络 RPC、Runtime、证据与 Root 验收均指向该实例。Transport 只处理身份、连接、序列化和只读事件投影。 |

这三项是**架构完成状态**，不等于任意自然语言资源目标已完成真实模型自主验收。

### 1.1 已有真实证据

已读取的[最终真实执行摘要](../../run/evidence/run_unified-exec-2026-11-09T07-43-03-815Z-4753abaf/summary.json)记录：

- `realMinecraft: true`，`realLlmInvoked: false`，`modelRequests: 0`。
- `fixtureKind: deterministic_program_selected_integration_fixture`。
- `autonomousLlmProof: false`。
- 三个场景均 `passed: true`：
  1. 真实 wait / navigate / craft、Root 与独立服务器验收；
  2. 当前物资损失使 Root 失败，但不抹除历史 Task 完成记录；
  3. 真实 SDK 取消与排空，释放后的旧 lease 再次发起身体动作被挡。
- 该轮 2026-11-09 15:43:03–15:43:09（北京时间）结束，摘要 `checkpoint: finished`；该复验使用最终 reader UUID、事实编码与 Host 实现。

这份证据验证真实执行与验收链。其任务、输入和测试场景由夹具选定，因此不作为 LLM 自主拆解/恢复的证明。

### 1.2 最终验收证据与明确边界

| 验收项 | 实测结果 | 证据 |
| --- | --- | --- |
| 单 Agent 资源生产、导航与模型 DAG | **通过**。空库存开始，模型创建四任务依赖图，自主查资源、采集、补拾取、制作、修订错误 holds、重新认领/补采/子任务复验，再携带 8 sticks 到指定点；Root 与独立服务器 SNBT 均通过。48 个有效决策、49 次模型请求、9 次动作尝试、975196 tokens。 | [单 Agent 成功摘要](../../run/evidence/run_unified-single-2026-11-09T07-01-27-041Z/summary.json) |
| 双 Agent 协作、消息与导航 | **通过独立 rendezvous 场景**。两角色自主提案并选择共享计划、双方承诺、消息实际消费、各自持有 lease 后真实移动；至少一个 typed 子任务已验收，排空后 Root 再验收与两角色独立服务器位置/生命/维度一致。17 个有效决策、19 次模型请求、2 次真实导航。 | [双 Agent 协作成功摘要](../../run/evidence/run_unified-multi-rendezvous-2026-11-09T07-40-36-038Z/summary.json) |
| 双 Agent 同时找材料并各制作 sticks | **未通过，保留负例**。非思考模式重复空查询导致预算停止；用户原 high-thinking 配置在资源搜寻和部分采集后触发输出上限。它们没有被导航协作场景改判为资源成功。 | [非思考预算负例](../../run/evidence/run_unified-multi-2026-11-09T07-08-41-928Z/summary.json)、[思考输出限额负例](../../run/evidence/run_unified-multi-2026-11-09T07-16-28-428Z/summary.json) |
| 最终完整离线 runner | **75 个烟测脚本全部 exit 0**；覆盖唯一权威、协议、typed Root/Task、历史/holds、取消、消息、组预算、跨进程 reader ID、事实完整性和会话状态。 | [最终回归汇总](../../run/evidence/stone-set-regression-2026-11-09T07-47-50-275Z/regression-summary.json) |
| Host 最终验收取消/快照 | **独立 5/5 通过**：组总截止、final toolTimeout、ignored reader 晚返回零授信写入、Root 唯一性、final IO 暂停后重新 fresh proof。 | [最终验收专项测试](../../tools/mct-rewrite/production-finalization-smoke.mjs) |
| 本轮环境清理 | **完成**：指定服务器与观察客户端已正常停止，三个专用端口无监听；世界、日志、全部正负证据保留，原有 Gradle Java 进程保持。 | [清理记录](../../run/evidence/full-unification-audit-20261109/cleanup.json) |

单 Agent 源码没有收到 DAG、配方 ID、材料坐标或生产顺序。双 Agent rendezvous 只定义用户终态和需行使的协作协议，不提供 Task 树、路线或 waypoint。该场景不要求资源交付，也没有把它写成资源成功。根成功取决于当前世界，不要求所有模型草案 Task 都完成；未采用的提案和被取消的未完成 Task 如实保留。

### 1.3 付费调用与预算结算

| 独立轮次 | 请求数 | 返回的 token usage | 终态 |
| --- | ---: | ---: | --- |
| 单 Agent 首轮，output cap 4096 | 12 | 127773 | `MODEL_OUTPUT_LIMIT`，0 动作/0 Plan，截断文本未执行 |
| 单 Agent 第二轮，700000 总额度 | 40 | 647121 | `token_reservation_exhausted`；真实采集及显式拾取恢复已发生，但剩余 prompt 预留不足，Root 未完成 |
| 单 Agent 完整成功轮，1200000 总额度 | 49 | 975196 | `succeeded`，Root + 独立服务器通过 |
| 多 Agent 资源、thinking disabled | 68 | 1433882 | `token_reservation_exhausted`，0 动作 |
| 多 Agent 资源、原 high thinking | 52 | 1009071 | `MODEL_OUTPUT_LIMIT`，3 次动作尝试，Root 未完成 |
| 多 Agent rendezvous，800000 总额度 | 19 | **已返回 214367；存在取消请求 usage 未返回** | Root/独立服务器成功；候选成功取消另一角色的在途模型请求后，预算标记 `provider_token_usage_missing` 并冻结继续调用 |

合计 **240 次模型预算请求、已返回 usage 4407410 tokens**。这不是精确账单：最后一轮取消响应没有返回 usage，未知量不按零记账；以该轮原 800000 硬总额度作保守上界，六轮合计 token liability 上界为 **4993043**。全部预留已退出、所有测试 Host 已停止。根世界成功与计费完整性分别报告；预算不确定不会改写已观察世界，也不会放行下一次付费调用。

证据与总量由[只读证据汇总工具](../../tools/mct-rewrite/summarize-unified-evidence.mjs)重算，输出[机器汇总](../../run/evidence/full-unification-audit-20261109/completion-summary.json)。它只聚合已有 artifact，不是 Runtime 的授信或验收入口。

### 1.4 测试适用范围

真实测试使用本轮新建的独立 Minecraft 1.20.1 和平生存世界；各轮复用该自然世界、各角色初始库存重新独立确认清空。未修改原有世界。这里证明的是统一架构及上述具体验收场景，不外推为任意种子、所有维度、长期生存或 Tellus 全场景能力。团队材料搜寻/生产的模型效率仍是明确负例；保留这些记录而非靠脚本策略或放宽 Root 转绿。

## 2. 生产组合与唯一权威

核心源文件：

- 配置：[production-config.js](../../src/mct/runtime/production-config.js)。
- 组合入口：[production-entry.js](../../src/mct/runtime/production-entry.js)。
- 多角色生命周期：[production-host.js](../../src/mct/runtime/production-host.js)。
- 统一模型控制器：[unified-goal-controller.js](../../src/mct/runtime/unified-goal-controller.js)。
- 工具与上下文：[goal-tools.js](../../src/mct/runtime/goal-tools.js)、[goal-context.js](../../src/mct/runtime/goal-context.js)。
- 协调权威：[authority-service.js](../../src/mct/coordination/authority-service.js)。
- 同协议本地/远程 Port：[port.js](../../src/mct/coordination/port.js)。
- Root 领域：[contract.js](../../src/mct/goals/contract.js)、[predicates.js](../../src/mct/goals/predicates.js)、[root-goal-registry.js](../../src/mct/goals/root-goal-registry.js)。
- 传输：[coordinator-rpc-boundary.js](../../src/mct/transport/coordinator-rpc-boundary.js)、[socketio-host.js](../../src/mct/transport/socketio-host.js)。

```text
main-mct / ProductionEntry
  ├─ shared CoordinationAuthorityService
  │    ├─ CollaborationRuntime：Plan / Task / lease / fencing
  │    ├─ EvidenceStore：reported / 内部授信 observed
  │    ├─ RootGoalRegistry：冻结 Root + 当前世界验收
  │    └─ action admission / physical body slots / SDK drain / receipts / inbox
  ├─ shared SocketHost → RPC → same Authority
  └─ launchers[agentId]
       └─ ProductionBootstrap → Runtime → LocalCoordinationPort → same Authority
            ├─ registered world reader / execution endpoint
            └─ UnifiedGoalController（每 Root participant 一个）
                 ├─ ModelGateway / provider
                 └─ 真实查询、Pathfinder preview、显式 TaskRef 身体操作
```

`host.launcher`、`entry.launcher` 和启动结果的 `launcher` 是首 Agent 的观测 alias。真实启动/暂停/停止遍历 `launchers[]`，alias 不拥有独立任务状态或第二执行路径。

无 Root 时启动只是连接/观察；`autonomy` 缺省或 `autonomy.goal: null` 不触发模型循环，不生成 Plan、Task 或自动身体动作。

## 3. Root 契约：用户终态与模型子计划分离

### 3.1 完整示例

```json
{
  "id": "goal:team-stone",
  "objective": "自主分工并共同持有四块圆石",
  "participants": ["MCT_A", "MCT_B"],
  "acceptance": [
    {
      "id": "stone",
      "type": "inventory",
      "subject": "aggregate",
      "item": "cobblestone",
      "min": 4,
      "dimension": "overworld"
    }
  ],
  "constraints": [
    { "id": "health", "type": "health", "subject": "each", "min": 1, "dimension": "overworld" }
  ],
  "maxAgeMs": 5000
}
```

Root 每条 predicate 的 `subject` 与 `dimension` 均显式提供。类型由注册表校验：

| type | 主要字段 | 语义 |
| --- | --- | --- |
| `inventory` | `item`, `min?`, `max?`, `maxDamage?` | 指定物品当前数量/损耗条件。 |
| `position` | `target: {x,y,z}`, `radius` | 身体实际位置与完整三维距离；不是只看 x/z 进度。 |
| `health` | `min?`, `max?` | 当前生命值。 |
| `food` | `min?`, `max?` | 当前饥饿值。 |
| `block` | `position: {x,y,z}`, `block` | 指定整数方块坐标的当前方块类型。 |

`subject` 为参与者 ID、`each`、`any`；只有 inventory 支持 `aggregate`。Root criteria 的 ID 在 acceptance 与 constraints 间全局唯一。`position.target.y` 是具体数值；未知高度先查询世界，再决定目标，不把 `null` 当作冻结 Root 的合法坐标。

空 acceptance、boolean 成功断言、任意 code predicate、未知键、缺少 dimension、错误 subject 等由契约校验挡住。

### 3.2 Host-only 创建，模型只请求验收

```js
const rootRecord = authority.openGoal(rootContract); // 同步 host composition，非 wire 命令
// rootRecord: { contract, createdAt, verificationCount, lastVerification }

const queried = await port.query({
  type: 'goal.get',
  ref: { runId, goalId: rootContract.id }
});

const checked = await port.command({
  commandId: 'request:root-check',
  type: 'goal.verify',
  ref: { runId, goalId: rootContract.id },
  payload: {}
});
// checked.value 是直接 verdict，非 { result: verdict }。
```

- 模型工具使用 `verify_goal`、`input: {}`，只表达“请验收当前 Root”。
- 没有模型可调用的 `goal.create`、`root.revise` 或 goal lifecycle RPC。
- `goal.verify` 的 caller 不提交 `verified`、`criteria`、`acceptance`、`evidenceIds` 或替代 constraints。
- Root 一旦 host 打开，Plan 修订不改变 Root 契约。同一个 Root ID 不作为覆写接口。
- GoalRef 仅为 `{runId, goalId}`；混入 Plan/Task 地址会报错。
- Plan 的 `goalId` 是不可变关联，members 是 Root participants 的子集。
- Task 的 canonical key 始终是 `(runId, planId, taskId)`；附带的 `goalId` 用来校验范围，不形成第二套 Task key。

## 4. 模型负责什么，程序负责什么

### 4.1 全部策略都由模型明确决定

模型看到 Root、观察、可分页 Plan/Task、已拥有 lease、工具反馈、自己的 notes/history/route 与 inbox，随后选择：

1. 还需要哪些信息、查询区域和真实 preview；
2. Plan/Task 的目标、依赖、DAG、assignee、typed acceptance / preconditions / holds；
3. 承诺/领取/续约/释放、block/fail/retry/cancel；
4. recipeId、工艺次数、工作台、资源方块、工具、路径与 waypoint；
5. 出错后补查、修订或结束，而非程序自动补料/重试/重分派；
6. 什么时候验收子 Task，什么时候请求 Root 验收。

`stop` 与 `report_blocked` 结束决策会话，但不把 Root 宣称为成功。查询不授予执行权；模型消息内容也不是 Host 指令。

### 4.2 程序提供事实、协议和门禁

- 类型/版本/范围校验、身份绑定、稳定 commandId 与并发幂等；
- 局部 Pathfinder 搜索、真实 preview 与身体执行；
- lease/fence/代次、dependency eligibility 与单身体互斥；
- 有界观察、world reader 注册与 private observed 授信；
- 当前世界验收、IO 前后 guard、硬预算、取消与 drain；
- 记录、可观测投影及独立服务器验收。

这些不是模型策略树。离线或无模型真实夹具会显式指定任务和步骤以测试执行链；其结果始终标记为夹具，而非自主模型证据。

## 5. Task 历史、持续持有与 Root 当前真值

默认 `verificationMode: historical` 记录某个过去验收成功的事件。例如已合成木棍，然后消耗木棍制作工具，不会倒写历史 Task 为失败。

当后继动作要求物品/生命/位置仍成立时，模型用：

- 当前 Task 的 `preconditions`；
- 已验证 Task 的 `holds`；
- 或 `verificationMode: hold`，使其 acceptance 也作为持续条件。

这些使用与 Root 相同的 typed registry。后续身体动作在 SDK 开始前读取必要 subject/scope 的当前事实；不满足条件会返回 `PRECONDITION_FAILED` 反馈，模型决定下一步。程序不因为库存耗尽就自动创建补料任务。

Root 的成功始终是当前世界所有 acceptance 与 constraints 的独立验收。所有 child Task 都 verified，不等价于 Root 当前已满足；较弱的模型子 Task 验收通过，也不削弱 Root。

## 6. 异步证据完整性与身体执行门禁

### 6.1 世界读取与提交

- Host 注册 reader 与 verifier 的明确 subject scope；wire 输入的 producer/角色/信任文本不产生观察权。
- reported ActionResult、消息或模型自己提交的 evidence 不因 `independent: true` 等字段升级为可信世界证据。
- Root/typed Task 按注册表计算必要 world scope；方块条件请求相应方块事实与同来源 dimension。
- 正常观测包含 `observedAt`、confidence、snapshot、complete；缺范围、冲突、过期或别的 run/subject 不作为当前事实授信。
- 证据批次先完整准备/校验再原子插入；中途错误不留半批次。
- 世界 IO 不占住整个串行队列；返回后再次核对 task revision、spec revision、plan revision、lease/fence、body epoch 与相关 guard。
- `bodyEpoch` 在每次 actual physical start 递增，专门覆盖“Task 已 running，下一身体动作开始/结束但 Task revision 没变”的窗口。
- guard 失败先报 stale，再拒绝旧读取写入 trusted store；不是先授信后返回失败。

正常使用经组合根注册的真实 [WorldEvidenceAdapter](../../src/mct/adapters/minecraft/world-evidence-adapter.js)。默认 evidence ID 使用每 reader 实例的独立 `world-reader` ID 加 sequence：不同 Agent、同 Agent 重建 reader 的首读均不共用 ID；record 仍显式保存 run/agent/Task 或 Goal scope，且 ID 满足内核稳定 identifier 约束。

### 6.2 admission 与 physical start 是不同事件

`action.admit` 只记录可排队执行申请并校验 context，允许同 Agent 多个 pending，硬上限 32；admitted 不等于 SDK 已调用，也不占身体槽。

`action.started` 紧靠实际 SDK 调用之前：重新检查 lease、fence、runtime generation、spec/plan、必要当前 preconditions/holds、身体槽及之前 attempt 的真实 SDK drain。只有该门禁成功，Runtime 才越过真实身体调用边界。

定向取消 queued action 不触碰同 Agent 其它 Task 或其它 Agent 的运行身体。迟到的 predecessor result/cancel 只清自己的槽，不释放 successor 的槽。取消 Runtime shell 不代表 SDK 已结束；旧 endpoint 的 drain probe 保留到对应物理操作排空，重注册 endpoint 也不覆盖旧事实。

### 6.3 导航坐标与实际身体距离

[createPhysicalNearGoal](../../src/mct/adapters/minecraft/navigation-goal.js) 将 Pathfinder 的整数脚部 cell 与身体靠近 cell 中心的半格偏移明确区分：对 x/z 使用 cell center，局部搜索停在请求物理半径内侧，再由真实身体位置距离确认到达。该处理没有放宽用户 Root 的 radius 来掩盖取整误差。

预览只证明当前局部路径查询结果；路径返回 success、移动完成、身体进入范围、Task verified 与 Root verified 是不同记录。

## 7. 多 Agent 生命周期与共享预算

### 7.1 Host API

```js
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';

const entry = await createProductionEntry({
  config,
  // 离线集成可在这里注入每 Agent 的 bot/model/world adapter；生产无需提供。
  agentOverrides: {},
  hostOptions: {}
});
const started = await entry.host.start();
// started: { network, launchers, launcher: launchers[0], transport }

const initialSession = entry.host.startGoal(rootContract);
await entry.host.pause('checkpoint');
await entry.host.resume();
// initialSession 可已以 paused 结束；resume 创建新的 session Promise。
const result = await entry.host.goalCompletion;
await entry.host.stop('finished');
```

返回组结果包含 `status`、`goalId`、`agentResults`、最终 `verification` 和 aggregate `budget`。

- 每 participant 一个 Controller，引用同一个 Root 与 Authority。
- pause 同时暂停 controller 与 Runtime，保留原对象、notes/history/route、已有 Plan；释放 owned lease，并等实际 SDK drain 后才返回可暂停的 checkpoint。
- resume 恢复所有 Runtime 和原 controller session；没有自动 claim/retry/新建 Plan。
- 任一参与者断线，停止全组，等待 controller/Runtime 清理并关闭本 Host 的 launcher/socket/订阅。
- Root 候选成功后先取消其它 controller，再等身体 SDK 真排空，最后独立 fresh Root 复验；若物资此时丢失，结果不是 success。
- Host 只管理自己拥有的 bots、socket 与订阅，不停止外部 Minecraft server。

### 7.2 GroupBudget

[GroupBudget](../../src/mct/runtime/group-budget.js) 的限制为整个组共享，而非每 Agent 各自拿完整额度：

- `maxDecisions`：所有参与者模型调用计数；
- `maxTotalTokens`：实际总用量，成功和已知用量的失败响应都计入；
- `maxActions`：身体动作准入次数；
- `maxDurationMs`：组活动会话总时长，pause 后 resume 不重置已用活动时长；
- `maxOutputTokens`：每请求输出 cap，传入真实 provider 的 generation / API 参数。

模型请求以组级 semaphore 串行预留，避免多个 Agent 同时拿同一剩余额度。Prompt 使用保守字节上界预留，响应按实际 usage 结算；wrapper 与 Controller 共享 requestId 去重。缺失 usage 冻结之后的模型调用，不估算一个伪造账单。

Provider 违背输出约束或回报超过预留时，真实已发生用量仍被记录并停止继续调用；不会把账单截成预算以内。有限预算是发起调用/行动的门禁，不是对外部 provider 账单的事后改写。

## 8. 消息：received 与完整模型可见 consumed

Authority 为每个接收者保存独立 ACK，重连后保留；`consumed` 不被迟到 `received` 倒退。连接成功不等于消息 delivery，更不等于模型理解、同意或执行。

Controller 的真实顺序：

1. 拉 inbox，给未确认消息写 `received`；
2. 将消息加入本次决策 context；
3. ModelGateway 裁剪并真正发送 provider；
4. provider 结果通过结构化 decision 验证；
5. 只对 `response.context.inbox` 中实际发送且正文完整一致的原消息写 `consumed`。

Provider 报错、无有效结构化响应、超出本次 item cap 的消息、正文/深度被裁剪的消息，仍保留可重试状态。消耗 ACK 是“完整内容进入该次有效请求”的事实，不是语义理解证明。

Mailbox 的分页游标与 bounded pending projection 避免已 consumed 历史永久挡住后续消息；它不是第二个权威 inbox，权威存储与 ACK 仍在唯一 service。

## 9. 配置与启动

默认 [new-runtime-production.json](../../config/mct-mvp/new-runtime-production.json) 没有 autonomy goal，启动保持惯性。

可直接选取的 typed 示例：

- [new-runtime-autonomous.example.json](../../config/mct-mvp/new-runtime-autonomous.example.json)：单 Agent position Root，仍走同一通用 controller。
- [new-runtime-unified.example.json](../../config/mct-mvp/new-runtime-unified.example.json)：双 Agent aggregate inventory Root。

使用前修改 server/model/participant/目标事实；例子是配置模板，不代表对应任务已有成功 run。

```powershell
npm install
$env:MCT_RUNTIME_CONFIG = 'config/mct-mvp/new-runtime-unified.example.json'
npm start
```

配置支持共享 base `minecraft` / `model` / `runtime`，以及：

```json
{
  "agents": [
    { "agentId": "MCT_A" },
    { "agentId": "MCT_B", "minecraft": { "username": "MCT_B" } }
  ]
}
```

每个 Agent ID 与 Minecraft username 唯一。单 Agent 旧 base 配置仍可解析为一个 Agent；这不包括旧导航 goal shape 的隐式翻译。Root participants 必须全部在 Host 注册的 agents 中。

`startProductionEntry` 自动启动配置中显式提供的 typed Root，返回 `goalCompletion` 和 JSONL `autonomyRecordPath`。调用 `createProductionEntry` 则只组合，之后由调用者决定何时 `host.start()` / `host.startGoal()`。

## 10. 破坏性迁移清单

| 旧用法 | 当前用法 |
| --- | --- |
| 导航专用 Loop / 资源专用 Loop | 唯一 `UnifiedGoalController`。 |
| `normalizeNavigationGoal`、`goal.target/radius` | 明确 typed GoalContract，目标位置位于 `acceptance` 的 position predicate。 |
| `startNavigationGoal` / `stopNavigationGoal` | `startGoal` / `stopGoal`。 |
| `navigationCompletion` | `goalCompletion`；resume 后重新读取 `host.goalCompletion`。 |
| 程序自动 delivery Task | 模型显式 Plan/Task DAG、commit、claim、选择 body TaskRef。 |
| 默认 `InMemoryCoordinator`、位置参数/`coordination-*` 旧 RPC | 显式注入唯一 Authority，canonical Promise command/query。 |
| request 中 `owner` / verdict / producer flags 决定执行身份或可信度 | host-bound session/service/capability 身份与独立 reader。 |
| Socket connected 即 delivered | Authority inbox + per-recipient received/consumed。 |
| ActionResult 成功即 Task/Root 成功 | Action reported；Task/Root 各自经过独立世界验收。 |

旧入口和旧 Loop 不保留为另一条生产执行路径。旧无 goalId 的 P0 单元夹具仍用于基础 kernel/协议回归，但生产目标配置走 Root 关联与 typed registry；不会因此隐式补建 Root。

## 11. 可复现的离线检查

```powershell
node tools/mct-rewrite/production-config-smoke.mjs
node tools/mct-rewrite/production-entry-smoke.mjs
node tools/mct-rewrite/production-autonomy-smoke.mjs
node tools/mct-rewrite/multiagent-goal-host-smoke.mjs
node tools/mct-rewrite/goal-rpc-unification-smoke.mjs
node tools/mct-rewrite/multiagent-inbox-smoke.mjs
node tools/mct-rewrite/authority-unification-smoke.mjs
```

这些运行本机 fixture，不自动连接真实 MC 或付费模型。真实模型 harness 的 `--execute` 是显式付费/世界变更运行，不放入常规离线 smoke。

已逐项跑过的重点覆盖包括：

- Local/RPC 同 Root/Plan/Task、same commandId 并发 receipt、跨计划同名 task、跨 Root 范围、GoalRef 冲突；
- Root 不变、typed boolean/code 负例、较弱 child Task 成功但 Root 仍失败；
- 多 Agent 模型脚本 DAG、消息、组暂停/恢复、断线停止、SDK 未排空时暂停等待、最终复验前世界回退；
- 证据批次原子性、旧 spec/body epoch 世界读取 CAS、private observed、迟到取消/结果不清 successor body slot；
- provider 失败重试、实际 Gateway 40 条裁剪仅发 32 条、长正文裁剪保留 received；
- aggregate token reservation、requestId 用量去重、未知 usage、行动硬限与总 duration。

本文作者在 task13 收口时跑通 16 个相关脚本；新增 Host 集成文件最后单独复验为 15/15 场景。该信息是局部历史记录；最终完整 runner 为 1.2 节的 75 个脚本。

## 12. 只读架构复核与最终验收补强

文档复核发现并通知 Lead 的两处边界已由 Lead 修复：

1. `_drive` 开始时清除旧 `goalResult`，resume 或新的 Root 会话的 snapshot 不再显示前一个 paused/terminal 摘要。
2. Host 最后独立验收用 `min(剩余组时长, toolTimeoutMs)` 设限，内部 AbortSignal 通过 Authority 的第三参传到 RootRegistry。该 signal 不进入 wire payload 或 command fingerprint。Host 自身以 race 结束等待；即使 reader 忽略取消，RootRegistry 在 IO 返回与最终串行授信提交前仍检查 signal，阻止迟到证据写入或 lastVerification 覆写。

[独立最终验收测试](../../tools/mct-rewrite/production-finalization-smoke.mjs)运行真实 Entry、Host、Authority、RootRegistry 与 host-registered reader，不伪造 verdict，五个场景全部通过：

- pause → resume 与第二 Root 的运行态 snapshot 正确；
- 最后 reader 挂起时，组总截止返回 `budget_exhausted`；在 reader 返回前 `Host.stop()` 已关闭 bot/socket；迟到返回不改 EvidenceStore 或 Root 最后记录；
- 独立 final toolTimeout 返回 `failed / FINAL_VERIFICATION_TIMEOUT`，不把 provisional success 当作最终 success；
- 并发 `startGoal` 不插入孤儿 Root；相同 ID 的不同契约、未知 ID、未配置 participant 均保留原 Root 唯一性，且没有隐式 Plan/Task；
- final IO 中 pause 保留原 controller；旧 read 晚返回不授信，resume 后 controller 与 Host 都重新读取世界，不重放 SDK。

最终真实单/多角色证据、75 个完整烟测结果及未通过的材料场景均已写入 1.2–1.4 节；源码实现、离线夹具、无模型真实执行和真实模型自主成功继续分别陈列。

## 9. 真实迭代带回的接口与事实补强

- 工具预算直接按真实工具宣告：导航 `previewTimeoutMs.maximum = min(外层 toolTimeoutMs, NavigationTools 原生最大值)`，不把外层 20000ms 错宣告为底层允许值；默认值、单位和最小值保留。资源查询明确 8192 读预算及 inclusive-square 公式；采集/挖掘要求模型显式选 `tool` 或 `toolSlot`。这些是接口事实，不是材料、路线或恢复策略。
- `holds` 明确为后续动作前仍应成立的持续不变量，不是“曾经做过”的记忆。历史中间物资可以在 acceptance 被验收后消耗。模型在真实成功单角色轮中自行修正了错误 holds，程序没有替它删条件或补策略。
- reader ID 在每个实例以 `randomUUID()` 建立 namespace，而不是使用进程内全局计数器冒充跨进程唯一。证据序号只在该 namespace 下递增，内核 ID 字符与长度契约仍成立。[独立进程与重建测试](../../tools/mct-rewrite/world-evidence-reader-identity-smoke.mjs) 3/3。
- 对显式请求观察复用机械 `payloadAlias: value` 去除完全相等的副本，不删不同 payload/未知/null/深字段。默认 Gateway 深度仍为 6；`observations`、`requestedObservations`、`self` 的选中事实改为精确保留，每字段硬限 262144 字符、嵌套 64，超界明确报错且不调用额外 provider/SDK。普通 metadata 继续默认裁剪，显式顶层 `maxItems` 不变。整体 context cap 装不下事实时不静默移除；同时修复 tiny-cap 下一个 ellipsis 长度不再缩短的终止问题。[事实编码回归](../../tools/mct-rewrite/goal-observation-encoding-smoke.mjs) 18/18，64-block 样本由 34013 降至 22876 bytes、逐字段逆向恢复仍为 34013 bytes。
- Host 将 `participantSessions` 作为真实只读运行事实投到下次模型请求，字段仅 `agentId/status/reason/decisions/observedAt`；bot 在线与模型会话已终止分别表达，不泄露 peer 私有 notes/lease/fence。一个模型输出上限停止后，其他模型据此自己决定停止还是继续，不自动重试、重分派或补消息。[真实 Host/Gateway 的状态投影测试](../../tools/mct-rewrite/participant-session-context-smoke.mjs) 3/3；5 次请求按 requestId 精确结算 45 tokens，SDK/隐式 Task 均为零。

[最终语法与修改范围审计](../../run/evidence/full-unification-audit-20261109/syntax-and-scope.json)相对本阶段开始时的副本比较，而非把原先已有的脏工作树归为本次修改。没有 reset/clean/commit/push；专用世界及正负证据保留。
