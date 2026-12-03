# MCT 统一重写迭代记录

## 本轮目标

把第一片真实宿主组合从孤立 adapter 推进到可验证的统一执行边界：

```text
Mineflayer bot
  → MctProductionLauncher
    → MineflayerWorldAdapter
    → RealCapabilityDrivers
    → CapabilityDriverBridge
    → ActionExecutorPort
    → ProductionBootstrap
    → AgentRuntime
```

模型侧通过 `configured-provider.js` 进入 `ModelGateway`，不进入 Runtime/domain。

## 本轮落盘

- `src/mct/runtime/production-launcher.js`
  - 统一创建 bot、WorldAdapter、capability drivers、Bridge、ModelGateway、Bootstrap；
  - 等待 spawn；
  - 统一 start/stop/dispose；
  - world subscription 支持函数、`unsubscribe()`、`dispose()` 三种返回形态；
  - 终止顺序为 Runtime stop → Bootstrap dispose → World close → bot quit/end；
  - 启动器是 terminal stop，禁止假重启。
- `src/mct/adapters/model/configured-provider.js`
  - 将注入 provider、配置 profile 或外部 model loader 转换为 ModelGateway provider；
  - 旧 `sendRequest()` 仅在外层 adapter 被转换为结构化 JSON 输出；
  - Runtime/domain 不加载模型 SDK。
- `src/mct/adapters/minecraft/real-capability-drivers.js`
  - 注入式 `navigate/collect/craft/smelt/place/fight/wait/observe/stop`；
  - `AbortSignal`、取消透传、wait/observe fallback；
  - 没有旧 Agent/settings/Mineflayer SDK依赖。
- `src/mct/runtime/execution-contract.js`
  - `CancellationToken`、`CapabilityContext`、`ExecutionPort`；
  - 统一 generation/revision、signal、heartbeat、isCurrent。
- `src/mct/runtime/action-executor-port.js`
  - 将 ActionExecutor 接入 ExecutionPort；
  - 每次 action 同步 epoch，避免后续合法 action 被旧 revision 判 stale。
- `src/mct/runtime/runtime-reducer.js`
  - Runtime lifecycle event 经 `RuntimeStateMachine` guard；
  - 非法生命周期序列直接抛错，不再只覆盖 status 字段。
- `src/mct/runtime/agent-runtime.js`
  - 修复 action result 分支；
  - `ok=false`、`status!=succeeded`、stale/cancelled/timed_out 不再被标成 completed；
  - intent 的 choice/action/capability 映射到真实 action capability。
- `src/mct/adapters/minecraft/index.js`、`src/mct/runtime/index.js`、`src/mct/adapters/model/index.js`
  - 补齐统一出口，生产组合不再绕过 Bridge。

## 验证

通过：

```text
node --check src/mct/**/*.js                 # 38 个新源文件
node tools/mct-rewrite/runtime-lifecycle-smoke.mjs
node tools/mct-rewrite/execution-contract-smoke.mjs
node tools/mct-rewrite/runtime-shell-smoke.mjs
node tools/mct-rewrite/mct-agent-runtime-integration-smoke.mjs
node tools/mct-rewrite/capability-drivers-smoke.mjs
node tools/mct-rewrite/real-capability-drivers-smoke.mjs
node tools/mct-rewrite/production-bootstrap-smoke.mjs
node tools/mct-rewrite/production-launcher-smoke.mjs
git diff --check
```

关键结果：

```json
{"ok":true,"status":"stopped"}
{"ok":true,"cancelledStatus":"cancelled","cancelCalls":1}
{"ok":true,"finalStatus":"stopped","staleResults":2}
{"ok":true,"observations":1,"beliefs":1,"reported":"unverified","verified":"verified"}
{"ok":true,"capabilities":9,"calls":9}
{"ok":true,"status":"succeeded","events":6}
{"ok":true,"state":"stopped","action":"succeeded"}
```

## 尚未切换

- 当前旧 `main.js` 仍启动旧 `Mindcraft.init/createAgent`；
- 真实 capability driver 仍是 Mineflayer-like facade 边界，尚未把旧 `skills.js` 的导航、采集、制作、放置、战斗、睡眠行为逐项迁入；
- 没有真实 Minecraft 短程运行证据；
- world evidence adapter 尚未将动作结果重新读取为 `world_state` evidence；
- 旧 Agent/Conversation/SelfPrompter/Modes/ActionManager/PlanBook 仍存在生产引用；
- Socket/Express transport 尚未替换旧 MindServer host。

## 下一轮固定切片

1. 实现 `WorldEvidenceAdapter`：从 MineflayerWorldAdapter 读取 bounded position/inventory/block/entity/worldTick；
2. 将 `ActionResult` 自动变成 `reported` evidence，将世界重新读取变成 `observed` evidence；
3. 接入 `VerificationPolicy`，验证 `Action success != Task verified`；
4. 写一个完整 fake 链 smoke：`intent → task lease → action → action evidence → world evidence → verification`；
5. 只在该链通过后，创建旧入口切换前的最小真实短程 launcher 配置。

旧实现继续保持未修改、未双写；下一轮完成 world evidence 后再处理真正的旧入口切换。
