# MCT 统一重写迭代记录 · 真实 navigate 短程

## 真实运行

使用新 host 在 ordinary-survival-1.20.1（127.0.0.1:25587）执行：

```text
node tools/mct-rewrite/run-production.mjs --config config/mct-mvp/new-runtime-short-navigate.json
```

配置：

- Agent：`MCT_NavBot`；
- run：`run:new-runtime-navigate`；
- offline auth；
- Minecraft 1.20.1；
- static structured Decision；
- Pathfinder `navigate` 到附近目标；
- Task：`plan:navigate/task:navigate`；
- world_state position acceptance；
- one-shot stop。

首次尝试使用了超过 Minecraft 16 字符限制的 username `MCT_NewRuntimeNav`，被服务器以协议字符串长度拒绝；随后改为 `MCT_NavBot` 并重新运行。

## 真实结果

最终运行摘要：

```json
{
  "event": "mct.production.started",
  "state": "running",
  "agentId": "MCT_NavBot",
  "runId": "run:new-runtime-navigate",
  "capabilityFacade": {"available": true},
  "worldEvidence": {"available": true},
  "oneShot": {
    "task": {
      "planId": "plan:navigate",
      "taskId": "task:navigate",
      "leaseId": "task-lease-1"
    },
    "observed": {
      "count": 2,
      "kinds": ["self_state", "nearby"],
      "position": {"x": -0.5, "y": 110, "z": 41.5},
      "worldTick": 171157
    },
    "executed": {
      "status": "succeeded",
      "actionCapability": "navigate",
      "resultStatus": "succeeded",
      "ok": true,
      "evidenceTrust": "reported",
      "evidenceIndependent": false
    },
    "worldEvidence": {
      "count": 1,
      "complete": true,
      "missingScopes": [],
      "trust": "observed",
      "independent": true,
      "worldTick": 171271
    },
    "verification": {
      "status": "verified",
      "verified": true,
      "taskStatus": "verified",
      "leaseReleased": true
    }
  }
}
```

服务器已在运行完成后 graceful stop。

## 当前真实覆盖

已现场验证：

```text
observe
wait
navigate
ActionResult reported evidence
WorldEvidence observed evidence
VerificationPolicy
Task verified
TaskLease release
launcher lifecycle
```

仍待现场验证：

```text
collect
place
craft
fight
sleep
真实模型 provider
多 Agent transport/coordinator
旧生产入口切换
```
