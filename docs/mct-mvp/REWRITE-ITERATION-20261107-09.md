# MCT 统一重写迭代记录 · Capability 完成与旧入口边界审计

## Capability 现场覆盖完成

新 Runtime 已在 ordinary-survival-1.20.1 完成真实单 Agent one-shot：

```text
observe
wait
navigate
collect
place
craft
fight
sleep
```

每项都经过：

```text
ActionResult / reported
→ WorldEvidence / observed
→ VerificationPolicy
→ Task verified
→ TaskLease release
```

对应证据和配置记录在迭代 04–08 文档及 `run/evidence/` 下。

## 旧入口静态审计

新增 [`legacy-boundary-audit.mjs`](../../tools/mct-rewrite/legacy-boundary-audit.mjs)。

结果：

```json
{
  "ok": true,
  "newRuntimeSourceFiles": 41,
  "newRuntimeLegacyImports": [],
  "productionEntry": {
    "path": "main.js",
    "usesLegacyMindcraft": true
  },
  "cutover": {
    "status": "not_switched"
  }
}
```

审计确认：

- 新 `src/mct` 实际 import 不含旧 `src/agent`；
- 新 `src/mct` 实际 import 不含旧 `src/mindcraft`；
- 新 Runtime 不依赖旧 `main.js`；
- 旧 `main.js` 仍指向 `src/mindcraft/mindcraft.js`；
- 旧 Agent/ActionManager/Conversation/SelfPrompter/Modes/PlanBook/Coordination 文件仍存在；
- 当前生产入口尚未切换。

证据：[`legacy-boundary-audit-20261107.json`](../../run/evidence/legacy-boundary-audit-20261107.json)

## 下一阶段边界

能力层的真实短程验证已完成，下一阶段不再继续堆 capability 兼容层，而是：

1. 接入真实 ModelGateway provider；
2. 接入新 Transport/Coordinator host；
3. 构造新 `main` 等价 host；
4. 运行新 host 的真实多 Agent smoke；
5. 切换生产入口；
6. 删除旧 Agent/Conversation/SelfPrompter/Modes/ActionManager/PlanBook/Coordination 入口；
7. 运行全量回归和文档收口。
