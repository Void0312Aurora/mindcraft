# Pathfinder route.preview 修正

## 旧问题

旧 preview 只做：

```text
SurfaceNetwork cells/edges
→ 粗图 A*
→ reachable
```

它没有调用真实 Mineflayer Pathfinder，因此会出现 preview reachable 但真实 Action failed。

## 新实现

新增 [`path-preview.js`](../../src/mct/adapters/minecraft/path-preview.js)：

```text
resolved surface target
→ bot.pathfinder.getPathFromTo()
→ 当前 bot.pathfinder.movements
→ timeout/tickTimeout
→ path polyline
→ endpoint distance check
```

`SurfaceNetwork` 只负责：

```text
解析 y=null 粗 waypoint
找附近 surface point
```

最终可行性来自：

```text
真实 Pathfinder dry-run
```

预览不调用 `setGoal`，不写控制状态，不移动 Agent。

只有 Pathfinder dry-run 返回 `reachable` 且 path endpoint 落入 GoalNear range，runner 才会 `admitIntent`。

## Runner

[`real-800-segmented.mjs`](../../tools/mct-rewrite/real-800-segmented.mjs) 现在：

```text
每个 waypoint leg
→ SurfaceNetwork resolve
→ Pathfinder dry-run
→ 返回真实 path polyline
→ 通过后 navigate
```

预览状态不再由 SurfaceNetwork A* 决定。

## 静态测试

```text
path-preview-smoke: PASS
surface-route-preview-smoke: PASS
segmented-runner-contract-smoke: PASS
```

## 真实测试

运行：`run:mct-pathfinder-preview-short3`

```text
leg 1:
  Pathfinder: success
  preview: reachable
  path points: 34
  Action: completed

leg 2:
  Pathfinder: success
  preview: reachable
  path points: 38
  Action: completed
```

真实结果摘要：[`mct-pathfinder-preview-short-20261108.json`](../../run/evidence/mct-pathfinder-preview-short-20261108.json)

这次验证证明 preview 返回的是实际 Pathfinder 生成的 path，而不是表层网络图的直连/伪可达结果。
