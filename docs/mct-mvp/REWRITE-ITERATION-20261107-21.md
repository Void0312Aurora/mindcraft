# MCT 统一重写迭代记录 · Observatory 统一接口适配

## 适配内容

Fabric Observatory 客户端已接入新 `main-mct` Transport snapshot：

```text
GET http://127.0.0.1:30887/snapshot
```

可通过 JVM 参数覆盖：

```text
-Dmct.observatory.url=http://HOST:PORT/snapshot
```

首次轮询不再发送空 `run_id`；收到首个快照后按 `run_id/sequence` 增量读取。

## 统一事件解包

[`ObservatoryState`](../../client/observatory/src/main/java/void0312aurora/mct/observatory/ObservatoryState.java) 现在解包嵌套 Transport envelope：

```text
EventSnapshot event
→ ProductionHost payload.agentId
→ bootstrap/runtime payload.event
→ unified event type/payload
```

支持只读投影：

```text
observation.recorded
belief.updated
decision.made
intent.created / intent.admitted
task.* / task_lease.*
action.started / completed / failed
evidence.recorded / received
verification.completed
```

Observation 的 `self_state`/`position` value 会投影到既有轨迹/HUD；统一 Task/Lease/Evidence/Verification 状态同时进入 Trace。

## HUD/事件面板

HUD 新增：

```text
Intent
Task / Lease
Evidence
Verification
```

事件过滤器新增统一链分类和中文 labels。观察端仍然只读，不执行 RPC、不写 Task、不提交 Evidence。

## Host envelope

[`production-host.js`](../../src/mct/runtime/production-host.js) 的 EventSnapshot 投影现在携带：

```json
{
  "payload": {
    "agentId": "MCT_Production",
    "event": {},
    "state": {}
  }
}
```

这样多 Agent 观察端可以在统一事件层稳定区分角色。

## 验证

JS schema/host smoke：

```json
{"ok":true,"runId":"run:observatory-adapter","events":4,"endpoint":"/snapshot","readOnly":true}
{"ok":true,"message":"delivered","runtimeEvent":"runtime.action.completed","stopped":true}
```

Fabric Java 回归：

```text
gradle 9.3.1 stateSmoke
BUILD SUCCESSFUL
Observatory state smoke: PASS
```

## 当前边界

已完成统一 EventSnapshot 接口适配和 Java state regression；客户端仍使用有界 HTTP polling，不使用 Socket.IO 实时推送。实时推送可作为后续优化，不影响当前只读接口契约。
