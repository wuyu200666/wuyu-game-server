'use strict';
// Lake game v1. No shared client secret. Room and resume identifiers are server issued.
const {randomBytes} = require('node:crypto');
const {WebSocketServer} = require('ws');
const ORIGIN = 'https://wuyu2006.github.io';
const ROOT = '/lake/v1/';
const rooms = new Map(), tickets = new Map(), limits = new Map(), sessions = new Map(), signals = new Map();
const wss = new WebSocketServer({noServer:true,maxPayload:24576,perMessageDeflate:false});
const token = (size=24)=>randomBytes(size).toString('hex');
function client(req) {
  return String(req.headers['x-real-ip']||req.socket.remoteAddress).trim();
}
function allow(ip) {
  let b=limits.get(ip), now=Date.now();
  if(!b||b.until<now){
    if(limits.size>=4000)return false;
    limits.set(ip,b={count:0,until:now+60000});
  }
  return ++b.count<=160;
}
function request(req,res){
  const json=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Origin'});res.end(JSON.stringify(data));};
  if(req.url===ROOT+'health'&&req.method==='GET')return json(200,{ok:true,game:'lake-v1'});
  if(req.headers.origin!==ORIGIN)return json(403,{});
  res.setHeader('Access-Control-Allow-Origin',ORIGIN);
  const ip=client(req);
  if(!allow(ip))return json(429,{});
  if(req.url===ROOT+'list'&&req.method==='GET'){
    return json(200,{version:1,rooms:[...rooms.values()].filter(r=>r.people.get(0)?.ws).map(r=>({
      room:r.key,owner:r.owner,area:r.area,minutes:r.minutes,count:r.people.size,state:r.active?'playing':r.people.size>=6?'full':'waiting'
    }))});
  }
  if(req.url===ROOT+'ticket'&&req.method==='POST'){
    if(tickets.size>=1500)return json(503,{});
    const ticket=token();
    // Mobile networks can switch addresses between HTTPS and WebSocket.
    tickets.set(ticket,{agent:req.headers['user-agent'],until:Date.now()+20000});
    return json(200,{ticket});
  }
  json(404,{});
}
function upgrade(req,socket,head){
  const ip=client(req), key=req.headers['sec-websocket-protocol'], ticket=tickets.get(key);
  if(req.headers.origin!==ORIGIN||![ROOT+'play',ROOT+'lan'].includes(req.url)||!ticket||ticket.agent!==req.headers['user-agent']||
      ticket.until<Date.now()||wss.clients.size>=300||!allow(ip)){
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');return;
  }
  tickets.delete(key);
  wss.handleUpgrade(req,socket,head,ws=>attach(ws,ip,req.url===ROOT+'lan'));
}
function send(ws,msg){
  if(ws?.readyState!==1)return;
  if(ws.bufferedAmount>262144)return ws.terminate();
  ws.send(JSON.stringify(msg));
}
function remove(p){
  const r=p.room;
  if(!r.people.has(p.id))return;
  clearTimeout(p.timer);sessions.delete(p.token);r.people.delete(p.id);
  if(p.id===0){
    rooms.delete(r.key);
    for(const peer of r.people.values()){
      clearTimeout(peer.timer);sessions.delete(peer.token);
      send(peer.ws,{t:'closed'});peer.ws?.close();
    }
    r.people.clear();
  }else send(r.people.get(0)?.ws,{t:'left',id:p.id});
}
function metadata(r,d){
  r.owner=String(d.owner||'钓客').slice(0,10);
  r.area=[0,1,2,3].includes(d.area)?d.area:0;
  r.minutes=[10,20,0].includes(d.minutes)?d.minutes:10;
}
function enter(ws,d){
  if(d.t!=='connect'||d.version!==1)return send(ws,{t:'version'});
  let p;
  if(d.resume){
    p=sessions.get(d.resume);
    if(!p||p.room.key!==d.room||p.ws)return send(ws,{t:'missing'});
    clearTimeout(p.timer);
  }else{
    let r=rooms.get(d.room);
    if(!d.room){
      if(rooms.size>=100)return send(ws,{t:'busy'});
      r={key:token(8),next:0,people:new Map(),active:false};metadata(r,d);rooms.set(r.key,r);
    }else if(!r||!r.people.get(0)?.ws)return send(ws,{t:'missing'});
    if(r.active||r.people.size>=6)return send(ws,{t:r.active?'playing':'full'});
    p={id:r.next++,room:r,token:token()};
    sessions.set(p.token,p);r.people.set(p.id,p);
  }
  ws.player=p;p.ws=ws;
  send(ws,{t:'hello',id:p.id,room:p.room.key,resume:p.token});
  if(d.resume){
    if(p.id)send(p.room.people.get(0)?.ws,{t:'back',id:p.id});
    else for(const q of p.room.people.values())if(q.id)send(ws,{t:q.ws?'back':'away',id:q.id});
  }
}
function route(ws,d){
  const p=ws.player;
  if(!p)return enter(ws,d);
  const r=p.room;
  if(!sessions.has(p.token))return;
  if(d.t==='exit'){remove(p);return ws.close();}
  if(p.id){
    if(d.t==='input'){
      if(!r.active||!Array.isArray(d.a)||d.a.length!==13||!d.a.every(Number.isFinite))return;
      d={t:'input',a:d.a};
    }else{
      if(!['join','choose'].includes(d.t)||r.active||typeof d.p?.name!=='string'||!Array.isArray(d.p.kit)||d.p.kit.length!==3||!d.p.kit.every(Number.isInteger))return;
      d={t:d.t,p:{name:d.p.name.slice(0,10),kit:d.p.kit,role:d.p.role==='guard'?'guard':'fish',ready:!!d.p.ready,simple:d.p.simple!==false}};
    }
    send(r.people.get(0)?.ws,{from:p.id,d});return;
  }
  if(d.t==='lobby'&&Array.isArray(d.list)&&d.list.length<=6){
    metadata(r,d);if(d.idle===true)r.active=false;
    for(const q of r.people.values())if(q.id)send(q.ws,{from:0,d});
  }else if(d.t==='deny'){
    send(r.people.get(d.id)?.ws,{from:0,d});
  }else if((d.t==='start'||d.t==='state')&&d.to&&r.people.has(d.to)){
    if(d.t==='start'&&d.g?.players)r.active=true;
    if(r.active&&((Array.isArray(d.g?.players)&&d.g.players.length<=6&&Number.isFinite(d.g.t)&&Number.isInteger(d.g.rid)&&Array.isArray(d.g.bots))||(Array.isArray(d.w)&&d.w.length===4&&d.w.slice(0,3).every(Number.isFinite))))send(r.people.get(d.to).ws,{from:0,d});
  }
}
// Discovery is scoped to a shared egress IP. Gameplay uses direct WebRTC only.
function signal(ws,d){
  if(!/^[a-z0-9]{3,32}$/.test(d.from)||typeof d.from!=='string')return;
  if(!ws.key){
    if(signals.has(d.from))return;
    signals.set(d.from,ws);ws.key=d.from;
  }
  if(ws.key!==d.from)return;
  if(['find','open','bye'].includes(d.op)){
    for(const peer of signals.values())if(peer!==ws&&peer.ip===ws.ip)send(peer,d);
  }else if(['knock','sdp','ice','busy'].includes(d.op)){
    let peer=signals.get(d.to);if(peer?.ip===ws.ip)send(peer,d);
  }
}
function attach(ws,ip,lan){
  ws.ip=ip;ws.alive=true;
  let until=0,n=0,bytes=0;
  const deadline=setTimeout(()=>{if(!ws.player&&!ws.key)ws.terminate()},10000);
  ws.on('pong',()=>ws.alive=true);
  ws.on('error',()=>{});
  ws.on('message',(buf,binary)=>{
    if(Date.now()>until){until=Date.now()+1000;n=bytes=0}
    bytes+=buf.length;
    if(binary||++n>(lan?45:220)||bytes>196608)return ws.close(1008);
    try{
      const d=JSON.parse(buf);
      if(!d||typeof d!=='object')return;
      if(lan){
        if(['find','open','bye'].includes(d.op)&&buf.length>512)return;
        signal(ws,d);
      }else if(ws.player?.id&&buf.length>1024)ws.close(1008);
      else route(ws,d);
    }catch{ws.close(1008)}
  });
  ws.on('close',()=>{
    clearTimeout(deadline);
    if(ws.key){signal(ws,{op:'bye',from:ws.key});signals.delete(ws.key)}
    const p=ws.player;
    if(!p||!sessions.has(p.token))return;
    p.ws=null;p.timer=setTimeout(()=>remove(p),16000);
  });
}
setInterval(()=>{
  for(const map of [tickets,limits])for(const [k,v]of map)if(v.until<Date.now())map.delete(k);
  for(const ws of wss.clients){if(!ws.alive)ws.terminate();else{ws.alive=false;ws.ping()}}
},12000).unref();
module.exports={request,upgrade};
