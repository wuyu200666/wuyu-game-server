# wuyu-game-server

最小 WebSocket 联机游戏服务器模板：房间 + 消息广播 + 延迟测试页。
部署在 Render 免费档（新加坡节点）。

## 本地运行
```bash
npm install
npm start   # http://localhost:3000
```

## 协议（JSON）
- 客户端 → `{type:"join", room:"lobby", name:"player1"}` 加入房间
- 客户端 → `{type:"chat", text:"hi"}` 房间内广播
- 客户端 → `{type:"state", data:{...}}` 游戏状态同步（广播给房间内其他人）
- 客户端 → `{type:"ping", t:Date.now()}`，服务器回 `{type:"pong", t}` 测延迟
- 服务器 → `welcome` / `room` / `join` / `leave` 事件

## 注意
- Render 免费档 15 分钟无访问会休眠，首次访问约 1 分钟唤醒。
- 房间和玩家状态都在内存里，重启即清空；需要持久化时再接数据库。
