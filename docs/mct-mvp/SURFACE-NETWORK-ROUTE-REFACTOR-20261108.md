# SurfaceNetwork + LLM waypoint/route.preview 重构记录

## 架构变化

旧主链：

```text
程序 extrema/corridor
→ candidateId
→ 程序 waypoint
```

已替换为：

```text
LLM terrain.query(bbox,resolution)
→ 程序读取请求区域表层网络
→ LLM route_plan(绝对坐标粗 waypoint)
→ 程序 route.preview
→ LLM route_edit(insert/replace/remove)
→ 执行下一个 waypoint
→ Observation/preview 反馈
```

## 表层网络

[`surface-network.js`](../../src/mct/adapters/minecraft/surface-network.js) 返回：

```text
revision
bbox
resolution
cells
edges
stats
```

每个 cell 保留：

```text
x/z/y
minY/maxY
ground
passable/headClear
hazard
loaded/unknown
```

每条 edge 保留：

```text
from/to
distance
dy-derived slope
passable
reason
```

查询是隔离的：每次 `querySurface` 新建 SurfaceNetwork，不把之前 bbox 的缓存混入当前结果。

`ridgeLines/valleyLines/saddles` 不再是主地图表达；它们不参与新 planner 的路线决策。

## LLM route contract

[`surface-route-decision.js`](../../src/mct/planning/surface-route-decision.js) 允许：

```json
{
  "kind": "route_plan",
  "revision": 4,
  "waypoints": [
    { "x": -48, "z": 64, "y": null, "tolerance": 16 },
    { "x": -96, "z": 64, "y": null, "tolerance": 16 }
  ]
}
```

以及：

```json
{
  "kind": "route_edit",
  "baseRevision": 4,
  "operations": [
    { "op": "replace", "index": 1, "waypoint": { "x": -104, "z": 80, "tolerance": 20 } },
    { "op": "insert", "after": 1, "waypoint": { "x": -136, "z": 88, "tolerance": 16 } },
    { "op": "remove", "index": 3 }
  ]
}
```

绝对坐标允许。校验只负责：

```text
revision
waypoint schema
step tolerance
最大 waypoint 数量
terrain query bbox/area
```

## route.preview

[`surface-route-preview.js`](../../src/mct/planning/surface-route-preview.js) 对每个 LLM waypoint 返回：

```text
requested
resolved surface point
preview path/polyline
status
cost
failurePoint
reason
```

它不会偷偷替换成另一个程序 corridor。

## 静态回归

```text
surface-network-smoke: PASS
surface-route-preview-smoke: PASS
surface-route-controller-smoke: PASS
terrain-scan-smoke: PASS
production-launcher-smoke: PASS
production-bootstrap-smoke: PASS
production-host-smoke: PASS
production-host-rpc-verification-smoke: PASS
observation-performance-regression: PASS
segmented-runner-contract-smoke: PASS
```

## 真实 Minecraft probe

证据：[`mct-surface-network-probe-20261108.json`](../../run/evidence/mct-surface-network-probe-20261108.json)

```text
runId: run:mct-surface-network-probe
cells: 425
edges: 808
unknown: 144
loadedRatio: 0.661176
resolution: 8
```

LLM-like 粗 waypoint：

```text
(-48,64)
(-96,64)
(-144,64)
```

真实 preview：

```text
status: blocked
segments returned: 1
reason: no_connected_surface_path
failurePoint: (0,32,y=110,ground=spruce_leaves,hazard=covered)
```

这个结果说明新链路已经能够把真实问题反馈给规划层：当前请求区域存在大量未加载 cell，起点表层还被 `covered` 标记为不可通过；它没有把未知区域伪装成可达，也没有生成假的成功路径。

Observatory 截图：[`observatory-surface-network-20261108.png`](../../.mct/screenshots/observatory-surface-network-20261108.png)

## Runner

[`real-800-segmented.mjs`](../../tools/mct-rewrite/real-800-segmented.mjs) 新增：

```text
previewRoute
replanRoute
MCT_WAYPOINTS
MCT_REPLAN_WAYPOINTS
MCT_ROUTE_PREVIEW=1
```

每个 Intent 前：

```text
waypoint
→ route.preview
→ 通过才 admitIntent
```

Action failure 或 preview failure 时，只调用显式 `replanRoute`；不会自动切换隐藏 candidate corridor。
