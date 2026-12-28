# wuyu-game-server

wurenjimoni 无人机模拟器联机服务器：房间列表 / 创建房间（房间信息）/ 聊天 / 状态同步 / 延迟测试。

## 本地运行
```bash
npm install
ALLOWED_ORIGINS=https://wuyu2006.github.io,http://127.0.0.1:8090 npm start
# http://localhost:3000/health
```

## 接入限制（仅官方游戏可连）
1. **Origin 白名单**：HTTP API 与 WebSocket 升级只接受 `ALLOWED_ORIGINS`（默认 `https://wuyu2006.github.io`）发起的请求，其他网站/域名拿到代码也会被 403 拒绝。
2. **挑战握手**：连接后服务器先发 `{type:"challenge", nonce}`，客户端须在 30 秒内回 `{type:"auth", proof:"hex(HMAC-SHA256(APP_KEY, nonce+"|"+origin))"}`，校验通过才发 `welcome` 并接受房间指令。
3. 连接频率限制（每 IP 每分钟 40 次）、消息频率限制（每连接 40 条/秒）、单条消息 16KB 上限、state 负载 2KB 上限。

> 说明：网页端密钥无法做到绝对保密，Origin 白名单是主要防线（浏览器无法伪造 Origin），HMAC 握手用于阻止直接复用地址的脚本。如需更换密钥，同时更新 `server.js` 的 `APP_KEY`/环境变量与游戏里的密钥。

## 协议（JSON）
- 握手：`challenge` → 客户端 `auth` → `welcome {id,name,players}`
- 列表：`{type:"list"}` → `{type:"rooms", rooms:[{room,title,desc,max,realism,count,owner,createdAt}], players}`；房间变化时也会主动推送
- 加入/创建：`{type:"join", room, name, info?:{title,desc,max,realism}}` → `{type:"room", room,title,desc,max,realism,owner,members,memberList,you}`；`realism` 为布尔值，仅在创建房间时生效，加入已有房间时沿用房间设定；房间满返回 `{type:"error", code:"room_full", message}`
- 离开：`{type:"leave"}` → `{type:"left"}`
- 聊天：`{type:"chat", text}` → 广播 `{type:"chat", id, name, text, t}`
- 状态：`{type:"state", data}` → 转发给同房间其他人 `{type:"state", id, name, data}`
- 心跳：`{type:"ping", t}` → `{type:"pong", t}`
- HTTP：`/health`；`/api/rooms`（仅白名单 Origin）

房间和玩家状态都在内存里，重启即清空。
