'use strict';
// wurenjimoni multiplayer game server
// - Only the official game (https://wuyu2006.github.io) may connect:
//   1) Origin allowlist on HTTP API and WebSocket upgrade
//   2) Per-connection HMAC challenge/response (APP_KEY) before any room command
// - Rooms with metadata + live room list, chat, state relay, ping/pong.
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const APP_KEY = process.env.APP_KEY || 'wurenjimoni:neo2:v1:9f3a7c1e5b8d2a6f4c0e9d7b3a1f6c8e';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://wuyu2006.github.io')
  .split(',').map(s => s.trim()).filter(Boolean);

const MAX_ROOMS = 200;
const MAX_PLAYERS_PER_ROOM = 16;
const DEFAULT_ROOM_MAX = 8;
const AUTH_TIMEOUT_MS = 30000;
const MAX_MSG_BYTES = 16 * 1024;
const RATE_MSG_PER_SEC = 40;
const RATE_CONN_PER_MIN = 40;
const GAME_URL = 'https://wuyu2006.github.io/wurenjimoni/';

const startedAt = Date.now();
const rooms = new Map(); // room -> { room, title, desc, max, owner, createdAt, clients:Set<ws> }
let nextId = 1;
let authedClients = 0;

function isAllowedOrigin(origin) {
  return typeof origin === 'string' && ALLOWED_ORIGINS.includes(origin);
}
function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim().slice(0, max);
}
function cleanRoom(value) {
  return cleanText(value, 32).replace(/\s+/g, ' ').trim() || '大厅';
}
function cleanName(value, fallback) {
  return cleanText(value, 24) || fallback;
}
function uniqueName(room, name, self) {
  const used = new Set([...room.clients].filter(c => c !== self).map(c => c.playerName));
  if (!used.has(name)) return name;
  for (let i = 2; i < 100; i++) {
    const candidate = name.slice(0, 24 - String(i).length - 1) + '·' + i;
    if (!used.has(candidate)) return candidate;
  }
  return name;
}
function hmac(nonce, origin) {
  return crypto.createHmac('sha256', APP_KEY).update(nonce + '|' + origin).digest('hex');
}
function membersOf(room) {
  return [...room.clients].map(c => c.playerName);
}
function memberListOf(room) {
  return [...room.clients].map(c => ({ id: c.playerId, name: c.playerName }));
}
function roomsSnapshot() {
  return [...rooms.values()]
    .map(r => ({
      room: r.room,
      title: r.title,
      desc: r.desc,
      max: r.max,
      realism: !!r.realism,
      count: r.clients.size,
      owner: r.owner,
      createdAt: r.createdAt,
    }))
    .sort((a, b) => b.count - a.count || b.createdAt - a.createdAt);
}
function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}
function broadcast(room, obj, except) {
  for (const client of room.clients) if (client !== except) send(client, obj);
}
function sendRooms(ws) {
  if (!ws.authed) return;
  send(ws, { type: 'rooms', rooms: roomsSnapshot(), players: authedClients });
}
function broadcastRooms() {
  const payload = { type: 'rooms', rooms: roomsSnapshot(), players: authedClients };
  for (const client of wss.clients) {
    if (client.authed && !client.room) send(client, payload);
  }
}
function leaveRoom(ws, opts = {}) {
  const room = ws.room ? rooms.get(ws.room) : null;
  ws.room = null;
  if (!room) return;
  room.clients.delete(ws);
  if (room.clients.size === 0) {
    rooms.delete(room.room);
  } else {
    const msg = { type: 'leave', id: ws.playerId, name: ws.playerName };
    if (opts.includeMembers !== false) {
      msg.members = membersOf(room);
      msg.memberList = memberListOf(room);
    }
    broadcast(room, msg);
  }
  broadcastRooms();
}

// --- connection rate limit per IP ---
const ipHits = new Map();
function allowConnection(ip) {
  const now = Date.now();
  let list = ipHits.get(ip);
  if (!list) { list = []; ipHits.set(ip, list); }
  while (list.length && now - list[0] > 60000) list.shift();
  if (list.length >= RATE_CONN_PER_MIN) return false;
  list.push(now);
  if (ipHits.size > 5000) {
    for (const [k, v] of ipHits) if (!v.length || now - v[v.length - 1] > 120000) ipHits.delete(k);
  }
  return true;
}
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

const INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>wurenjimoni 联机服务器</title>
<style>body{font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;background:#101b27;color:#dbe9f4;max-width:600px;margin:12vh auto;padding:0 20px;line-height:1.7}a{color:#2de790}h1{font-size:1.35em}</style></head>
<body><h1>wurenjimoni 联机服务器运行中</h1>
<p>此服务器仅供官方游戏页面接入：<a href="${GAME_URL}">${GAME_URL}</a></p>
<p>房间与玩家状态保存在内存中，服务重启后自动清空。</p>
<p>健康检查：<code>/health</code></p></body></html>`;

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '';
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      ok: true, uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      players: authedClients, rooms: rooms.size, clients: wss.clients.size
    }));
    return;
  }
  if (req.url === '/api/rooms') {
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
      return;
    }
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, OPTIONS' });
      res.end();
      return;
    }
    res.writeHead(200, cors);
    res.end(JSON.stringify({ ok: true, rooms: roomsSnapshot(), players: authedClients }));
    return;
  }
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(INDEX_HTML);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG_BYTES });

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin || '';
  if (!isAllowedOrigin(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!allowConnection(clientIp(req))) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => {
    ws.origin = origin;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws.playerId = nextId++;
  ws.playerName = 'player' + ws.playerId;
  ws.room = null;
  ws.authed = false;
  ws.legacy = false;
  ws.nonce = crypto.randomBytes(16).toString('hex');
  ws.tokens = RATE_MSG_PER_SEC;
  ws.lastTokenAt = Date.now();
  ws.authTimer = setTimeout(() => {
    if (!ws.authed) {
      try { ws.close(4003, 'auth timeout'); } catch {}
    }
  }, AUTH_TIMEOUT_MS);

  send(ws, { type: 'challenge', nonce: ws.nonce, v: 1 });

  ws.on('message', (raw) => {
    const now = Date.now();
    ws.tokens = Math.min(RATE_MSG_PER_SEC, ws.tokens + (now - ws.lastTokenAt) / 1000 * RATE_MSG_PER_SEC);
    ws.lastTokenAt = now;
    if (ws.tokens < 1) return; // flood protection: drop excess messages
    ws.tokens -= 1;

    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (!ws.authed) {
      if (msg.type === 'auth' && typeof msg.proof === 'string') {
        const expected = hmac(ws.nonce, ws.origin);
        const a = Buffer.from(msg.proof, 'utf8');
        const b = Buffer.from(expected, 'utf8');
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          ws.authed = true;
          authedClients++;
          clearTimeout(ws.authTimer);
          send(ws, { type: 'welcome', id: ws.playerId, name: ws.playerName, players: authedClients });
          sendRooms(ws);
          broadcastRooms();
        } else {
          try { ws.close(4003, 'auth failed'); } catch {}
        }
      }
      return;
    }

    if (msg.type === 'ping') {
      send(ws, { type: 'pong', t: msg.t });
      return;
    }
    if (msg.type === 'list') {
      if (!ws.room) sendRooms(ws);
      return;
    }
    if (msg.type === 'leave') {
      leaveRoom(ws);
      send(ws, { type: 'left' });
      sendRooms(ws);
      return;
    }
    if (msg.type === 'join') {
      const roomName = cleanRoom(msg.room);
      const wantName = cleanName(msg.name, ws.playerName);
      const existing = rooms.get(roomName);

      if (existing && !existing.clients.has(ws) && existing.clients.size >= existing.max) {
        send(ws, { type: 'error', code: 'room_full', message: `房间已满（${existing.clients.size}/${existing.max} 人）`, room: roomName });
        return;
      }
      if (ws.room === roomName && existing && existing.clients.has(ws)) {
        ws.playerName = uniqueName(existing, wantName, ws);
        send(ws, {
          type: 'room', room: roomName, title: existing.title, desc: existing.desc,
          max: existing.max, owner: existing.owner, createdAt: existing.createdAt, realism: !!existing.realism,
          members: membersOf(existing), memberList: memberListOf(existing),
          you: { id: ws.playerId, name: ws.playerName }
        });
        return;
      }
      if (!existing && rooms.size >= MAX_ROOMS) {
        send(ws, { type: 'error', code: 'too_many_rooms', message: '房间数量已达上限，请稍后再试' });
        return;
      }
      if (ws.room) leaveRoom(ws, { includeMembers: false });

      let room = existing;
      if (!room) {
        const info = (msg.info && typeof msg.info === 'object') ? msg.info : {};
        const maxRaw = parseInt(info.max, 10);
        const max = Math.min(MAX_PLAYERS_PER_ROOM, Math.max(2, Number.isFinite(maxRaw) ? maxRaw : DEFAULT_ROOM_MAX));
        room = {
          room: roomName,
          title: cleanText(info.title, 32) || roomName,
          desc: cleanText(info.desc, 120),
          max,
          realism: info.realism === true,
          owner: wantName,
          createdAt: Date.now(),
          clients: new Set(),
        };
        rooms.set(roomName, room);
      }
      ws.playerName = uniqueName(room, wantName, ws);
      ws.room = roomName;
      room.clients.add(ws);
      send(ws, {
        type: 'room', room: roomName, title: room.title, desc: room.desc,
        max: room.max, owner: room.owner, createdAt: room.createdAt, realism: !!room.realism,
        members: membersOf(room), memberList: memberListOf(room),
        you: { id: ws.playerId, name: ws.playerName }
      });
      broadcast(room, {
        type: 'join', id: ws.playerId, name: ws.playerName,
        members: membersOf(room), memberList: memberListOf(room)
      }, ws);
      broadcastRooms();
      return;
    }
    if (!ws.room) return;
    const room = rooms.get(ws.room);
    if (!room) { ws.room = null; return; }

    if (msg.type === 'chat') {
      const text = cleanText(msg.text, 500);
      if (!text) return;
      broadcast(room, { type: 'chat', id: ws.playerId, name: ws.playerName, text, t: Date.now() });
    } else if (msg.type === 'state') {
      if (!msg.data || typeof msg.data !== 'object') return;
      let data = msg.data;
      if (Buffer.byteLength(JSON.stringify(data)) > 2048) return;
      broadcast(room, { type: 'state', id: ws.playerId, name: ws.playerName, data }, ws);
    }
  });

  ws.on('close', () => {
    clearTimeout(ws.authTimer);
    if (ws.authed) authedClients = Math.max(0, authedClients - 1);
    if (ws.room) {
      leaveRoom(ws);
    } else if (ws.authed) {
      broadcastRooms();
    }
  });
  ws.on('error', () => {});
});

server.listen(PORT, '0.0.0.0', () => console.log('game server listening on', PORT));
