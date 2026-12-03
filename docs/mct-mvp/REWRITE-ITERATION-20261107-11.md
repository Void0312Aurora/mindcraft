# MCT 统一重写迭代记录 · Socket.IO Transport host

## 新增网络 Transport 边界

新增 [`socketio-host.js`](../../src/mct/transport/socketio-host.js)：

```text
HTTP/Express
├─ /health
├─ /snapshot
├─ /lifecycle/:action
├─ /rpc
├─ /message
└─ /evidence

Socket.IO
├─ transport.connected
├─ message
├─ rpc
├─ evidence
├─ snapshot
└─ disconnect
```

网络 host 只负责：

- 序列化请求/响应；
- Socket session 建立；
- run-scoped identity；
- message/RPC/evidence 转发；
- HTTP health/snapshot；
- 生命周期关闭。

所有状态仍由 [`MctTransportHost`](../../src/mct/transport/mct-transport-host.js) 持有，Coordinator 和 EventSnapshotHost 未复制。

## Smoke

新增 [`socketio-transport-smoke.mjs`](../../tools/mct-rewrite/socketio-transport-smoke.mjs)：

- 启动本地随机端口 Socket.IO host；
- 连接 Agent A/B；
- 验证 session identity；
- A→B message delivered；
- snapshot run/event schema；
- HTTP health；
- close/stop。

结果：

```json
{"ok":true,"port":34415,"message":"delivered"}
```

## 当前阶段

已完成：

```text
真实 Minecraft capability
→ WorldEvidence/Verification
→ HTTP ModelGateway provider boundary
→ Socket.IO/Express Transport boundary
```

仍待完成：

- launcher 与 Socket Transport/Coordinator 的一体化 host；
- 实际模型 endpoint 现场 Decision；
- 多 Agent 真实 Transport run；
- main.js 生产入口切换；
- 旧生产入口删除。
