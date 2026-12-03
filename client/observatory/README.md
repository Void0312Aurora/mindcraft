# MCT Observatory Client

RFC #2 Phase 1 的 Fabric 1.20.1 观察客户端，不依赖 Tellus。

## 显示与操作

- 实际轨迹：同时绘制所有已知 Agent 当前生命的专属颜色连续宽实线与采样节点。死亡后清除该角色上一生命的实际轨迹、计划路径和旧目标，其他角色不受影响；复活后重新积累轨迹。原始 JSONL 和事件检查器仍保留死亡记录。
- 计划路径：白色半透明连续线与方向箭头，表示当前 Pathfinder 路径；抵达、中断、失败或换目标后清除旧计划。
- 角色浮标：名字、动作状态、生命和饥饿值。目标以空间圆环和文字标出行进、抵达、中断、失败或被替换状态。
- 左上角：当前 run_id、连接状态、唯一选中角色、目标、图例和缓存缺口数量。
- 水平 `area` 目标显示 x/z、范围与 `any Y`，不虚构三维点圆环；路线仍使用路径本身的高度。目标关联继续按 goal_id 校验。
- `U`：选择准星所指角色，否则轮换已知角色；HUD 显示选中角色，世界中同时绘制所有已知角色的轨迹。
- `I`：打开游戏内事件检查器。复用 **owo-ui 0.11.2+1.20** 的布局、按钮、滚动区和文字换行；支持角色与类别筛选、详情、来源、上游与后续事件跳转。
- `B`：切换简化播出视图，隐藏轨迹和空间标记，只保留紧凑状态。
- `O`：隐藏或显示观察叠加。
- 轨迹按客户端渲染距离的区块范围裁剪；同时只绘制服务端已发送、客户端已加载的区块，跨越未加载区域时会断开。

事件列表是只读快照，点击“更新列表”刷新；**打开面板不会暂停世界或 Agent**。面板显示数据来源，脚本指令不标为模型推理。

## 统一 MCT EventSnapshot 适配

- 数据源为统一 MCT Transport 的 `GET /snapshot`，默认 `http://127.0.0.1:30887/snapshot`；可通过 `-Dmct.observatory.url=...` 覆盖。
- 客户端使用有界 HTTP 增量轮询，保持只读，不执行 Socket/Coordinator 写操作。
- 事件检查器显示 `observation.recorded`、`belief.updated`、`decision.made`、`intent.*`、`task.*`、`action.*`、`evidence.*`、`verification.completed`。
- HUD 显示 Intent、Task/Lease、Evidence、Verification 的当前只读状态。
- 兼容观察的 `value` / `payload` 与 `food` / `hunger` 字段；新鲜位置构成实际轨迹，重复静止点仅更新事实、不重复生成几何。
- `autonomy.started/context/preview/tool_result/finished` 投影目标、真实 Pathfinder 预览与最终状态，按 goalId 拒绝旧目标/终结后的迟到路径。水平 any-Y 目标保留范围语义，不虚构三维目标点。
- 采用明确字段投影；最多 512 个计划路径点，超出时保留原始点数和裁剪标记。验收状态不再由通用递归深度或 16 项数组窗口截断。
- 最后一次动作失败与用户目标最终验收分别显示。动作可能产生部分位移后返回失败；`Task verified / Goal arrived` 仍须来自独立世界验收。
## 数据隔离与限制

客户端的只读轮询地址由 JVM 参数 `-Dmct.observatory.url=...` 决定，默认是 `http://127.0.0.1:30887/snapshot`。MCT 管理的实例可在 `instance.json` 的 `env.JAVA_TOOL_OPTIONS` 中保存该参数，修改后必须重启客户端。

轮询自动附加 `?after=<sequence>`，已有 run 时再附加 `&run_id=<run>`。run_id 改变或进入另一世界时自动清空旧角色、轨迹、目标、事件与选择，旧请求结果不会写入新世界。连接失败时显示“disconnected (cached view)”，缓存留供观察。

状态快照读取 `gameplay.position/health/hunger/worldTick/timeOfDay` 和 `action.current`；`world_tick`、`timeOfDay`、`observed_at`、`monotonic_time` 保持不同语义。跨维度、大于 32 方块的不连续跳变会断开轨迹段；死亡直接清空该角色旧生命的可视几何，并在新导航目标出现前拒绝旧路径更新，计划路径仍只来自 Pathfinder 的 route。每角色最多 512 个实际与计划采样点、8 个目标；事件缓存 256 条，面板列出筛选后最近 80 条。超过窗口的关联明确显示不在缓存，完整记录在运行目录的 JSONL。断线超过服务端缓存窗口后无法补全的事件会计数，当前没有历史回放。

路径使用无深度遮挡的观察叠加，`overworld` 与 `minecraft:overworld` 归一化。实际带半宽 0.28 方块、计划带半宽 0.10 方块；连续段组织与累计距离箭头适配自 [Fabric Trail Mod](https://github.com/Suleiman700/Fabric-Trail-Mod)，来源和许可证见 THIRD_PARTY_NOTICES.md。owo 库随客户端包内嵌。

当前范围不含通信弧线、完整暂停/恢复、三 Agent 协作控制、客户端直接 LLM 调用或过夜生存验收；模型 Decision 仅作为统一只读事件显示。

## 单 Agent 演示

普通 MC 服务端启动后，运行：

```powershell
npm run mct:single-agent-observer-check
```

只连接一个真实 Mineflayer/Pathfinder 角色 `MCT_A`，无 LLM 调用。依次在准备、抵达、脚本中断、改令后再次抵达处等待 Enter，便于检查界面。等待仅控制脚本阶段，世界继续运行，不能当作测试暂停。`--empty` 启动空运行，用于客户端保持在线时验证自动清空。

构建：Gradle `build stateSmoke`（Java 21 运行 Gradle，输出 Java 17 客户端）。
