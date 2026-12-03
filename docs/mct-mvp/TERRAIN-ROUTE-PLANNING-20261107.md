# MCT 地形感知路线规划实现与真实探针报告

## 已实现

- `src/mct/adapters/minecraft/terrain-atlas.js`
  - 有界列采样缓存；
  - elevation min/max/mean/p10/p90；
  - surfaceTypes/hazards/unknown；
  - ridgeLines/valleyLines；
  - 多 corridor offset 候选；
  - profile 全走廊累计 ascent/descent/maxSlope；
  - 程序生成 waypoint，不让模型直接生成坐标。
- `src/mct/adapters/minecraft/terrain-scan-adapter.js`
  - 从 world facade 扫描 bbox/center/radius；
  - 兼容 Mineflayer `blockAt(Vec3)`；
  - 识别 soil/mineral/leaf/log、水/岩浆/火/covered 等类别；
  - 生成 Terrain Atlas 输入。
- `src/mct/adapters/minecraft/mineflayer-world-adapter.js`
  - 暴露 `terrainQuery`；
  - 暴露 `planTerrainRoute`；
  - `scope: 'terrain'` 生成 `terrain_local` Observation。
- `src/mct/planning/terrain-route-graph.js`
  - 候选走廊代价；
  - slope/ascent/descent/hazard/unknown 综合评分；
  - candidate ID 选择；
  - waypoint 距离和高差校验。
- `src/mct/planning/route-decision.js`
  - route_select/route_replan/terrain_query；
  - 禁止 LLM 直接返回 x/y/z/target/waypoints；
  - 只允许已知 candidateId/corridorId；
  - 拒绝 stale revision 和过大 terrain query。

## 静态回归

```text
terrain-scan-smoke: PASS
terrain-atlas-smoke: PASS
route-decision-smoke: PASS
production-launcher-smoke: PASS
production-bootstrap-smoke: PASS
production-host-smoke: PASS
production-host-rpc-verification-smoke: PASS
observation-performance-regression: PASS
```

合成山脊测试证明：

```text
起点和终点高度相同
中间存在 40 格山脊
端点 heightDelta 不能掩盖中间地形
Terrain Atlas 能识别 heightRange/ridge profile
```

## 真实 Minecraft 探针

```text
runId: run:mct-terrain-probe
agent: MCT_TERRAIN
world: ordinary-survival-1.20.1
scan center: (0,32)
scan radius: 64
columns: 197
unknown: 0
```

真实扫描得到：

```text
elevation min=77 max=125 mean=100.95 p10=92 p90=111.4
soil=96
spruce_leaves=55
oak_leaves=34
birch_leaves=9
mineral=2
oak_log=1
ridgeLines=8
valleyLines=8
saddles=0
```

程序生成 5 个 corridor 候选，选择：

```text
corridor:-32
waypoints: 13
distance: 160
maxSlope: 1
cumulativeAscent: 30
cumulativeDescent: 39
unknownRatio: 0.190476
heightRange: 97..116
```

真实证据：

- [`mct-terrain-probe-20261107.json`](../../run/evidence/mct-terrain-probe-20261107.json)
- [`observatory-terrain-atlas-v2.png`](../../.mct/screenshots/observatory-terrain-atlas-v2.png)

## 真实 terrain-aware 分段执行

真实运行：

```text
run:mct-terrain-aware-short6
agent: MCT_TERRA6
target: (-40,101,32)
selected corridor: corridor:0
candidateCount: 5
```

程序根据 Terrain Atlas 生成并执行：

```text
(-15.5,100,32.5)
→ (-23.5,96,32.5)
→ (-39.5,103,32.5)
```

结果：

```text
3 segments completed
24 observations
RCON reached: true
Verification: passed
WorldEvidence: recorded
runner: succeeded
```

Verification 会在协调器内自动清除 task lease；runner 的显式清理现在对 `LEASE_NOT_FOUND` 做幂等处理，并记录：

```text
task_lease.released: { alreadyReleased: true, by: 'verification' }
```

真实运行日志追加在 [`mct-800-segmented-20261107.jsonl`](../../run/evidence/mct-800-segmented-20261107.jsonl)，观察端画面为 [`observatory-terrain-aware-short6.png`](../../.mct/screenshots/observatory-terrain-aware-short6.png)。


新增 [`route-decision-controller.js`](../../src/mct/planning/route-decision-controller.js)：

```text
TerrainAtlas/RouteGraph candidates
→ bootstrap.decide({ candidates, routeGraph, failureHistory })
→ validateRouteDecision
→ selectRoute(candidateId)
→ 程序生成 waypoints
```

LLM 决策只允许：

```text
route_select
route_replan
terrain_query
```

验证器拒绝：

```text
x/y/z
target
waypoint/waypoints
unknown candidateId
stale revision
过大 terrain query
```

回归：

- [`route-decision-controller-smoke.mjs`](../../tools/mct-rewrite/route-decision-controller-smoke.mjs)
- candidate ID selection: PASS
- program waypoint generation: PASS
- raw coordinate rejection: PASS

当前尚未把该 controller 接到真实 800 runner 的完整 LLM loop；真实 probe 已完成程序侧 terrain scan/候选 corridor，下一步可让 ModelGateway 仅选择 `corridor:-32` 等已知候选。

这轮已经实现并验证了：

```text
Terrain Scan
→ Terrain Atlas
→ Geometry/Semantic Summary
→ Candidate Corridors
→ Program-generated Waypoints
→ terrain_local Observation
```

尚未接入完整 LLM route_select loop：

```text
terrain candidates
→ bootstrap.decide
→ route-decision validator
→ selected candidate
→ segmented runner
```

当前真实探针是程序侧地形规划验证，不是完整 LLM Agent-in-the-loop 800 格长程验收。下一步应把 candidate context 传给 ModelGateway，仅允许 LLM 选择 candidate ID 或请求受限 terrain query。
