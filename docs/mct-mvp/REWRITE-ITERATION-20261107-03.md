# MCT 统一重写迭代记录 · 真实 Mineflayer Facade

## 本轮目标

把真实 Mineflayer bot 从“只读 WorldAdapter + 注入高层假方法”推进到统一 capability facade：

```text
real bot
→ MineflayerCapabilityFacade
→ RealCapabilityDrivers
→ CapabilityDriverBridge
→ ActionExecutorPort
→ AgentRuntime
```

同时移除新 launcher 对旧 mutable settings singleton 的隐式依赖。

## 本轮落盘

### MineflayerCapabilityFacade

新增 [`mineflayer-capability-facade.js`](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js)：

- 直接消费注入的 bot；
- pathfinder/GoalNear 导航；
- wait；
- bounded observe；
- blockAt 读取；
- stop/cancel；
- collect/place/dig primitive 入口；
- AbortSignal；
- timeout；
- pathfinder listener cleanup；
- 结构化 status/ok/actionId/capability/result/error/timing；
- 不导入旧 `src/agent`、settings 或 Mineflayer SDK。

RealCapabilityDrivers 现在可以包裹 facade，而不要求真实 bot 自带 `navigate()` 等高层方法。

### ProductionLauncher 接入

[`production-launcher.js`](../../src/mct/runtime/production-launcher.js) 新增：

- `capabilityFacadeFactory`；
- `capabilityFacadeOptions`；
- raw bot 与 facade 分离传递；
- facade 生命周期 snapshot；
- stop/dispose 时释放 facade；
- `createMctProductionLauncherFromConfig()`。

### Immutable ProductionConfig

新增 [`production-config.js`](../../src/mct/runtime/production-config.js)：

- immutable agent/run identity；
- Minecraft host/port/auth/version/username/plugins；
- model profile/provider metadata；
- spawn timeout；
- auto observation；
- required capabilities；
- `configToLauncherOptions()`；
- 不依赖旧 `settings.js` singleton。

新增独立 host 命令：

- [`run-production.mjs`](../../tools/mct-rewrite/run-production.mjs)

调用方式：

```text
npm run mct:rewrite:run -- --config CONFIG_PATH
```

或：

```text
MCT_RUNTIME_CONFIG=CONFIG_PATH npm run mct:rewrite:run
```

该命令只启动新 `MctProductionLauncher`，不调用旧 `main.js`。

## 验证

通过：

```text
node --check src/mct/runtime/production-config.js
node --check src/mct/runtime/production-launcher.js
node --check src/mct/adapters/minecraft/mineflayer-capability-facade.js
node tools/mct-rewrite/production-config-smoke.mjs
node tools/mct-rewrite/mineflayer-capability-facade-smoke.mjs
node tools/mct-rewrite/production-launcher-smoke.mjs
```

结果：

```json
{"ok":true,"agentId":"A","host":"mc.local","required":["navigate","observe"]}
{"ok":true,"navigate":"succeeded","wait":"succeeded","observe":"succeeded","cancel":"cancelled"}
{"ok":true,"state":"stopped","observations":1,"action":"succeeded","calls":3}
```

## 当前边界

- facade 已具备真实 bot primitive 入口；
- 仍未连接实际 Minecraft 服务端运行；
- collect/place/dig/craft/fight/sleep 的完整旧 skills 行为仍需逐项迁移；
- 真实 model profile 和 provider 尚未现场调用；
- 旧生产入口仍未切换。

## 下一轮

1. 使用实际 Minecraft 服务配置运行新 launcher；
2. 先验证 navigate/wait/observe 的单 Agent 短程任务；
3. 读取真实 world evidence；
4. 验证 ActionResult → world_state → Task verified；
5. 再迁移 collect/place 等真实动作，最后处理旧入口删除。
