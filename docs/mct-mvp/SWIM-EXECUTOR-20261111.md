# 专用游泳执行器：实现与真实验收（2026-11-11）

已新增并接入独立 `swim` capability。最终真实 Fabric 1.20.1 水池验收 6/6 通过，全程零死亡、零模型调用；最终离线回归 82/82 个 smoke 文件通过。

## 控制边界

LLM 选择何时游泳、模式和目标坐标。执行器只完成有限的水中控制，不搜索岸边、不生成路线、不挖掘/放置、不自动重试。它与 `navigate` 共用身体互斥、TaskRef/lease、取消和生命阶段校验。

- `surface`：原地上浮；所填 target 是调用参考，不承诺抵达它的水平坐标。
- `target`：向模型选择的脚部目标坐标做水面游泳。
- `exit`：向选定岸边移动，只有到达范围内、离水且落地才成功。
- 上浮与目标到达都要求眼部连续 500ms 已露出水面。水体识别覆盖水、流动水、水草、海带、气泡柱和 waterlogged；未知方块/氧气保留 unknown。
- 氧气或生命值触发门槛后停止水平前进，尝试原地上浮，随后返回失败事实，不把恢复动作标作原目标成功。封顶、急流、深水等仍可能阻止上浮；执行器不承诺任何地形下零死亡。
- 成功后或已恢复呼吸的风险失败后，可以交接短时 `jump` 浮水支持：默认 30 秒、上限 60 秒。它只维持原地上浮，不转向或水平选路；`self.locomotionSupport` 显示状态、风险和到期时间。
- 新身体动作接管浮水；取消、死亡、重生、断线、Host 暂停、停止和最终验收会清理支持。Authority 将浮水与未返回的 SDK 身体调用分开计量，以便下一条显式动作接管；最终验收先停止支持。

本次实现的是普通上浮与水面游泳。下潜巡航、船只、海豚加速、特殊药水、水下通道搜索和自然急流恢复未验收。

## 实际接线

`UnifiedGoalController → TaskRef/lease/ActionExecutor → RealCapabilityDrivers.swim → MineflayerCapabilityFacade.swim → SwimExecutor → Mineflayer controls/physics`。

生产默认的 RealCapabilityDrivers 已注册 swim。Controller 中的模型工具契约也已注册并公开限额；动作失败不会因 Promise 正常返回被误包装成成功。Observer 投影保留嵌套结果中的入水/出水、上浮、最低氧气/生命值、失败原因、最终事实和浮水预算。

主要源码：

- [swim-executor.js](../../src/mct/adapters/minecraft/swim-executor.js)
- [mineflayer-capability-facade.js](../../src/mct/adapters/minecraft/mineflayer-capability-facade.js)
- [real-capability-drivers.js](../../src/mct/adapters/minecraft/real-capability-drivers.js)
- [goal-tools.js](../../src/mct/runtime/goal-tools.js)
- [goal-context.js](../../src/mct/runtime/goal-context.js)
- [observability-projection.js](../../src/mct/transport/observability-projection.js)

## 最终真实 Minecraft 结果

证据：[最终摘要](../../run/evidence/run_swim-diagnostic-2026-11-11T08-23-40-444Z/summary.json)、[逐 tick 事实与控制记录](../../run/evidence/run_swim-diagnostic-2026-11-11T08-23-40-444Z/events.jsonl)、[服务器日志](../../run/evidence/run_swim-diagnostic-2026-11-11T08-23-40-444Z/server-test.log)、[可拖动轨迹/氧气/生命回放](../../run/evidence/run_swim-diagnostic-2026-11-11T08-23-40-444Z/replay.html)。回放包含 844 个实际 physics-tick 样本。

| 检查 | 结果 |
| --- | --- |
| 生产 driver 入口从水底垂直上浮 | 通过；生命值保持 20 |
| 完成后等待下一轮模型的原地浮水 | 持续 32.017 秒；最低生命 20、最低氧气 20；独立服务器 Health=20、Air=300 |
| 明确目标的水面横渡 | 从 x=124.5 向 x=137.5 游动，5.359 秒完成 |
| 指定岸边出水落地 | 2.655 秒完成；独立服务器位置 x=141.2300、y=155；Health=20、Air=300 |
| 取消后两个物理 tick | forward/back/left/right/jump/sprint/sneak 均为 false；没有重新开启浮水 |
| 死亡、模型和隐藏恢复 | 死亡 0；模型请求 0；没有死亡后复活重试 |

水池四条 fill 命令均已核验成功，并在构建前等待 teleport 应用及周边区块加载。角色在设置水池和两段独立场景复位时使用了明确的 fixture teleport；上浮、横渡和上岸动作区间没有 teleport。该证据证明执行技能，不证明 LLM 自主选路。

早期失败和中间测试证据保留：登录名超长、夹具错误读取 facade wrapper、以及未等待区块的中间版本均未被删除。最后采用上述已验证构建命令的六项通过运行作为结论依据。

## 离线验证

最终 [82 个 smoke 的回归摘要](../../run/evidence/stone-set-regression-2026-11-11T08-32-47-085Z/regression-summary.json) 全部通过。

- [游泳边界硬化测试](../../tools/mct-rewrite/swim-hardening-smoke.mjs)：15 个场景通过，含真实眼高、水草/海带/含水方块、液面未知、空氧气和 -1 sentinel、连续呼吸窗口、水下目标未完成、低氧恢复途中取消、死亡/重生/断线、浮水 TTL、移动互斥和生产 driver 失败传播。
- [Controller 回归](../../tools/mct-rewrite/unified-goal-controller-smoke.mjs)：23 个场景通过；新增无 lease 的 swim 被挡住、显式计划/认领后派发 swim、动作之后独立 Root 验收。这里的 provider 是离线夹具。
- 原有资源、合成、导航、生命周期、观测投影和多 Agent 协作回归保持通过。

## 修正之前的归因

安装的 mineflayer-pathfinder 本来就会在执行路径时检查 `isInWater` 并按 `jump` 上浮。先前把它描述成“没有上浮逻辑”不准确。路径结束后 `fullStop()` 会清除控制状态，上轮死亡发生在最后一次动作结束约 40 秒之后；这说明动作结束后的水中等待需要关注，但仅凭这些记录还不足以完整还原原河道中的每一 tick。

本轮在真实水池中验证了有界浮水交接可以跨过一次 32 秒等待并维持呼吸。原 200 格负例仍为负例；本轮没有把它改成成功，也没有重新启动付费旅行。

## 后续门槛

工具已经可供模型显式选择，但 `navigate` 尚未自动切换为 `swim`。下一轮应先用有界真实 LLM 河流任务检验模型能否看到新工具、选择目标/岸边、在到期前接管浮水并处理动作失败，再考虑双 Agent 200 格复测。800 格尚未进入。

本轮专用服务器已停止，测试 Mineflayer 客户端随 Host 关闭；世界和所有证据保留。没有创建 commit，也没有清理既有脏工作树。
