# MCT 统一重写迭代记录 · 新生产入口候选

## 新入口

新增 [`main-mct.js`](../../main-mct.js)，只导入：

```text
src/mct/runtime/production-entry.js
```

`production-entry.js` 负责：

- 读取 `MCT_RUNTIME_CONFIG`；
- 创建 immutable `ProductionConfig`；
- 创建 `MctProductionLauncher`；
- 创建 `MctSocketIoHost`；
- 组合 `MctProductionHost`；
- 处理 SIGINT/SIGTERM；
- 统一 stop/dispose。

候选入口不导入：

```text
src/mindcraft
src/agent
settings.js
旧 main.js
```

## 候选入口 smoke

新增 [`production-entry-smoke.mjs`](../../tools/mct-rewrite/production-entry-smoke.mjs)。

结果：

```json
{
  "ok": true,
  "entry": "new-mct-production",
  "action": "completed",
  "stopped": true
}
```

## 旧入口审计更新

[`legacy-boundary-audit.mjs`](../../tools/mct-rewrite/legacy-boundary-audit.mjs) 现在同时报告：

```json
{
  "productionEntry": {
    "path": "main.js",
    "usesLegacyMindcraft": true
  },
  "candidateProductionEntry": {
    "path": "main-mct.js",
    "usesLegacyMindcraft": false
  }
}
```

当前尚未替换 `main.js`，因此旧实现仍可回滚；新入口自身已完成静态和组合 smoke。

## 下一阶段

- 通过实际模型 endpoint 执行一次短程 Decision；
- 将 start script 指向 `main-mct.js`；
- 运行一次真实新入口；
- 删除旧 Agent/PlanBook/Conversation/SelfPrompter/Modes/ActionManager/Coordination 生产文件；
- 运行删除后的全量回归。
