# 修正后 800 格真实重跑结果

运行：`run:mct-pathfinder-800-rerun`

## Preview 规则

```text
LLM 粗 waypoint
→ SurfaceNetwork 解析 y=null
→ bot.pathfinder.getPathFromTo(getMovements)
→ path polyline
→ endpoint distance check
→ 通过才执行 Action
```

SurfaceNetwork 的粗图不再直接决定 reachable。

## 真实结果

```text
leg 0 (-40,64): Pathfinder success, Action completed
leg 1 (-80,64): Pathfinder success, Action completed
leg 2 (-120,64): Pathfinder success, Action completed
leg 3 (-160,64): Pathfinder success, Action completed
```

第五段：

```text
requested: (-200,64)
resolved: (-199.5,115,64.5)
SurfaceNetwork: no_connected_surface_path
Pathfinder: timeout after 5000ms
last preview point: (-195.5,100,61.5)
endpoint distance: 15.81
Action submitted: false
```

Runner 在第五段 preview 阶段停止，没有执行不可行 Action，并释放 Task lease。

完整证据：[`mct-pathfinder-800-rerun-20261108.json`](../../run/evidence/mct-pathfinder-800-rerun-20261108.json)

Observatory：[`observatory-pathfinder-800-rerun.png`](../../.mct/screenshots/observatory-pathfinder-800-rerun.png)

最终 800 格目标仍未到达，但这次阻断来自真实 Pathfinder timeout，而不是粗 SurfaceNetwork 图的伪 reachable。
