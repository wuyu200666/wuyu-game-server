// Minimal multiplayer game server template.
// - HTTP: serves the test page in public/ and a /health endpoint.
// - WebSocket: rooms + broadcast. Clients send JSON messages:
//     { "type": "join", "room": "lobby", "name": "player1" }
//     { "type": "chat", "text": "hello" }            -> broadcast to room
//     { "type": "state", "data": { ... } }           -> broadcast to room (game state sync)
//     { "type": "ping", "t": 1234567890 }            -> server replies { "type": "pong", "t": ... }
//   Server also sends { "type": "welcome" }, { "type": "room", "members": [...] }
//   and { "type": "join"/"leave", "name": ... } events.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>联机服务器测试</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 560px; margin: 24px auto; padding: 0 16px; }
  #log { border: 1px solid #ccc; border-radius: 8px; height: 300px; overflow-y: auto; padding: 8px; font-size: 14px; }
  .row { display: flex; gap: 8px; margin: 8px 0; }
  input { flex: 1; padding: 8px; }
  button { padding: 8px 16px; }
  #status { font-weight: bold; }
</style>
</head>
<body>
<h2>🎮 联机服务器测试</h2>
<p>状态：<span id="status">连接中…</span>　延迟：<span id="rtt">-</span> ms　房间成员：<span id="members">-</span></p>
<div class="row">
  <input id="name" placeholder="你的名字" value="">
  <input id="room" placeholder="房间名" value="lobby">
  <button id="join">加入房间</button>
</div>
<div id="log"></div>
<div class="row">
  <input id="text" placeholder="发条消息试试，另一个人同房间能看到">
  <button id="send">发送</button>
</div>
<script>
const logEl = document.getElementById('log');
function log(s) { const d = document.createElement('div'); d.textContent = s; logEl.appendChild(d); logEl.scrollTop = logEl.scrollHeight; }
const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(proto + '//' + location.host);
ws.onopen = () => { document.getElementById('status').textContent = '已连接 ✅'; log('已连接到服务器'); join(); setInterval(() => ws.send(JSON.stringify({type:'ping', t: Date.now()})), 2000); };
ws.onclose = () => { document.getElementById('status').textContent = '已断开 ❌'; };
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === 'pong') document.getElementById('rtt').textContent = Date.now() - m.t;
  else if (m.type === 'welcome') { log('服务器分配名字：' + m.name + '，当前在线 ' + m.players + ' 人'); if (!document.getElementById('name').value) document.getElementById('name').value = m.name; }
  else if (m.type === 'room') { document.getElementById('members').textContent = m.members.join(', '); log('已加入房间 ' + m.room); }
  else if (m.type === 'join') { document.getElementById('members').textContent = m.members.join(', '); log(m.name + ' 加入了房间'); }
  else if (m.type === 'leave') { if (m.members) document.getElementById('members').textContent = m.members.join(', '); log(m.name + ' 离开了房间'); }
  else if (m.type === 'chat') log(m.name + '：' + m.text);
};
function join() { ws.send(JSON.stringify({type:'join', room: document.getElementById('room').value || 'lobby', name: document.getElementById('name').value})); }
document.getElementById('join').onclick = join;
function sendChat() { const t = document.getElementById('text'); if (!t.value) return; ws.send(JSON.stringify({type:'chat', text: t.value})); log('我：' + t.value); t.value = ''; }
document.getElementById('send').onclick = sendChat;
document.getElementById('text').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
</script>
</body>
</html>
`;
const startedAt = Date.now();

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uptimeSec: Math.floor((Date.now() - startedAt) / 1000), players: wss.clients.size }));
    return;
  }
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
    return;
  }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server });
const rooms = new Map(); // roomName -> Set<ws>
let nextId = 1;

function send(ws, obj) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); }

function broadcast(room, obj, except) {
  const set = rooms.get(room);
  if (!set) return;
  for (const client of set) if (client !== except) send(client, obj);
}

function memberNames(room) {
  const set = rooms.get(room);
  return set ? [...set].map(c => c.playerName) : [];
}

wss.on('connection', (ws) => {
  ws.playerId = nextId++;
  ws.playerName = 'player' + ws.playerId;
  ws.room = null;
  send(ws, { type: 'welcome', id: ws.playerId, name: ws.playerName, players: wss.clients.size });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'ping') { send(ws, { type: 'pong', t: msg.t }); return; }
    if (msg.type === 'join') {
      if (ws.room && rooms.has(ws.room)) {
        rooms.get(ws.room).delete(ws);
        broadcast(ws.room, { type: 'leave', name: ws.playerName });
      }
      ws.room = String(msg.room || 'lobby').slice(0, 32);
      if (msg.name) ws.playerName = String(msg.name).slice(0, 24);
      if (!rooms.has(ws.room)) rooms.set(ws.room, new Set());
      rooms.get(ws.room).add(ws);
      send(ws, { type: 'room', room: ws.room, members: memberNames(ws.room) });
      broadcast(ws.room, { type: 'join', name: ws.playerName, members: memberNames(ws.room) }, ws);
      return;
    }
    if (!ws.room) return;
    if (msg.type === 'chat') {
      broadcast(ws.room, { type: 'chat', name: ws.playerName, text: String(msg.text || '').slice(0, 500) });
    } else if (msg.type === 'state') {
      broadcast(ws.room, { type: 'state', name: ws.playerName, data: msg.data }, ws);
    }
  });

  ws.on('close', () => {
    if (ws.room && rooms.has(ws.room)) {
      rooms.get(ws.room).delete(ws);
      broadcast(ws.room, { type: 'leave', name: ws.playerName, members: memberNames(ws.room) });
    }
  });
});

server.listen(PORT, '0.0.0.0', () => console.log('game server listening on', PORT));
