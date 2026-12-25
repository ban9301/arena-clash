// Arena Clash — Socket.IO authoritative server (v4)
// Same game rules + room state machine as server-authoritative.js (raw ws), transported over Socket.IO:
// built-in rooms (io.to(room).emit), acknowledgements (ping), and connection state recovery
// (brief disconnects restore the session + missed packets; our 20 s seat hold + playerId reclaim covers longer drops).
// Run: npm install && node server-socketio.js [port]   (PORT env wins — Render/cloud)
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");
const PORT = parseInt(process.env.PORT || process.argv[2] || "8080", 10);

const W = 1800, GRAV = 0.7, FLOOR = 470;
const CHARS = [
  { name: "騎士", speed: 4.6, dmg: 8,  hp: 110, jumps: 2, range: 52 },
  { name: "刺客", speed: 5.7, dmg: 6,  hp: 90,  jumps: 3, range: 46 },
  { name: "法師", speed: 4.3, dmg: 7,  hp: 95,  jumps: 2, range: 52 },
  { name: "蛮獸", speed: 3.8, dmg: 12, hp: 140, jumps: 2, range: 56, armor: 0.3 },
];
const PLATS = [ {x:0,y:FLOOR,w:W,h:70}, {x:260,y:350,w:300,h:16}, {x:760,y:270,w:280,h:16}, {x:1240,y:350,w:300,h:16}, {x:560,y:150,w:220,h:16}, {x:1020,y:150,w:220,h:16} ];
const SPAWN = [200, 650, 1150, 1600];
const blankIn = () => ({ l:0, r:0, j:0, a:0, s:0, b:0 });

function mkPlayer(seat, kind) {
  const c = CHARS[seat];
  return { i: seat, char: seat, kind, x: SPAWN[seat], y: FLOOR - 46, w: 34, h: 46, vx: 0, vy: 0,
    face: seat < 2 ? 1 : -1, hp: c.hp, maxhp: c.hp, mp: 0, alive: true, onGround: false, jumps: c.jumps,
    stun: 0, atkCd: 0, atkT: 0, combo: 0, comboT: 0, block: 0, dodge: 0, hitFlash: 0, prevIn: blankIn() };
}
function clampX(p) { p.x = Math.max(0, Math.min(W - p.w, p.x)); }
function createGame(participants) {
  return { players: participants.map(pt => mkPlayer(pt.seat, pt.kind)), projs: [], timer: 99 * 60, hitstop: 0, winner: -1, over: false };
}
function hurt(g, att, def, dmg, opts) {
  opts = opts || {}; if (!def.alive || def.dodge > 0) return;
  let d = dmg;
  if (def.block > 0 && !opts.unblock) { d = Math.round(d * 0.2); def.mp = Math.min(100, def.mp + 4); }
  if (CHARS[def.char].armor) d = Math.round(d * (1 - CHARS[def.char].armor));
  def.hp -= d; def.hitFlash = 6; if (!opts.noStun) def.stun = Math.max(def.stun, opts.stun || 10);
  // *** NO KNOCKBACK — hits never move the victim (the game's core rule) ***
  att.mp = Math.min(100, att.mp + (opts.mpGain || 8)); att.combo++; att.comboT = 50;
  g.hitstop = Math.max(g.hitstop, opts.hitstop || 4);
  if (def.hp <= 0) { def.hp = 0; def.alive = false; checkEnd(g); }
}
function melee(g, p) {
  const c = CHARS[p.char];
  for (const q of g.players) { if (q === p || !q.alive) continue;
    const inX = p.face > 0 ? (q.x + q.w > p.x + p.w - 6 && q.x < p.x + p.w + c.range) : (q.x < p.x + 6 && q.x + q.w > p.x - c.range);
    const inY = Math.abs((q.y + q.h / 2) - (p.y + p.h / 2)) < 56;
    if (inX && inY) hurt(g, p, q, c.dmg);
  }
}
function special(g, p) {
  const c = CHARS[p.char], ult = p.mp >= 100;
  if (p.mp < 30) return; p.mp -= ult ? 100 : 30; const D = ult ? 2 : 1;
  if (p.char === 0) { p.vy = -11; melee(g, p); for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 70 && q.y < p.y + 40) hurt(g, p, q, Math.round(10 * D), { stun: 16 }); }
  else if (p.char === 1) { const from = p.x; p.x += p.face * (ult ? 300 : 190); clampX(p); for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) hurt(g, p, q, Math.round(11 * D), { stun: 14 }); }
  else if (p.char === 2) { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < (ult ? 170 : 120)) hurt(g, p, q, Math.round(12 * D), { stun: 15 }); }
  else { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < (ult ? 260 : 170) && Math.abs(q.y - p.y) < 70) hurt(g, p, q, Math.round(13 * D), { stun: 18 }); }
}
function checkEnd(g) {
  const alive = g.players.filter(p => p.alive);
  if (alive.length <= 1 && !g.over) { g.over = true; g.winner = alive.length ? alive[0].i : -1; }
}
function aiInput(g, p) {
  const inp = blankIn(); if (!p.alive) return inp;
  let best = null, bd = 1e9;
  for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x) + Math.abs(q.y - p.y) * 0.6; if (d < bd) { bd = d; best = q; } }
  if (!best) return inp;
  const dx = best.x - p.x, range = CHARS[p.char].range;
  if (Math.abs(dx) > range * 0.8) { if (dx < 0) inp.l = 1; else inp.r = 1; }
  else { if (Math.random() < 0.55) inp.a = 1; if (p.mp >= 30 && Math.random() < 0.06) inp.s = 1; if (Math.random() < 0.03) inp.b = 1; }
  if (best.y < p.y - 60 && Math.random() < 0.25) inp.j = 1;
  if (p.y > FLOOR - 40 && best.y < p.y - 80) inp.j = 1;
  return inp;
}
function edge(p, inp, k) { const was = p.prevIn[k] ? 1 : 0; return inp[k] && !was; }
function stepGame(g, inputFor) {
  if (g.hitstop > 0) { g.hitstop--; return; }
  if (!g.over) { g.timer--; if (g.timer <= 0) { g.over = true; let bh = -1; g.winner = -1; for (const p of g.players) if (p.alive && p.hp > bh) { bh = p.hp; g.winner = p.i; } } }
  for (const p of g.players) {
    if (!p.alive) continue;
    const inp = inputFor(p), c = CHARS[p.char];
    if (p.atkCd > 0) p.atkCd--; if (p.stun > 0) p.stun--; if (p.dodge > 0) p.dodge--; if (p.hitFlash > 0) p.hitFlash--; if (p.comboT > 0) { p.comboT--; if (!p.comboT) p.combo = 0; }
    p.block = (inp.b && p.onGround && p.stun <= 0) ? 6 : Math.max(0, p.block - 1);
    if (p.stun <= 0) {
      const sp = c.speed * (p.block > 0 ? 0.35 : 1);
      if (inp.l) { p.vx = -sp; p.face = -1; } else if (inp.r) { p.vx = sp; p.face = 1; } else p.vx *= 0.6;
      if (edge(p, inp, "j") && p.jumps > 0) { p.vy = -12.5; p.jumps--; }
      if (edge(p, inp, "b") && !p.onGround) p.dodge = 12;
      if (edge(p, inp, "a") && p.atkCd <= 0) {
        p.atkCd = p.char === 1 ? 14 : 20; p.atkT = 8;
        if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: c.dmg, life: 60 });
        else melee(g, p);
      }
      if (edge(p, inp, "s")) special(g, p);
    } else p.vx *= 0.5;
    p.prevIn = Object.assign({}, inp);
    p.vy += GRAV; if (p.vy > 16) p.vy = 16;
    p.x += p.vx; clampX(p);
    p.onGround = false; p.y += p.vy;
    for (const pl of PLATS) if (p.vy >= 0 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4) { const feet = p.y + p.h; if (feet >= pl.y && feet - p.vy <= pl.y + 14) { p.y = pl.y - p.h; p.vy = 0; p.onGround = true; p.jumps = c.jumps; } }
    if (p.y > FLOOR + 200) p.y = FLOOR - p.h;
  }
  for (const pr of g.projs) { pr.x += pr.vx; pr.life--;
    for (const q of g.players) if (q.alive && q.i !== pr.owner && Math.abs(q.x + q.w / 2 - pr.x) < 24 && Math.abs(q.y + q.h / 2 - pr.y) < 30) { hurt(g, g.players.find(x => x.i === pr.owner), q, pr.dmg); pr.life = 0; }
    if (pr.x < 0 || pr.x > W) pr.life = 0;
  }
  g.projs = g.projs.filter(p => p.life > 0);
}


function validInput(raw) { // anti-cheat: only the six known fields, each coerced to 0/1 — position/HP from clients are ignored entirely
  const o = blankIn(); if (!raw || typeof raw !== "object") return o;
  for (const k of ["l", "r", "j", "a", "s", "b"]) o[k] = raw[k] ? 1 : 0; return o;
}

// ================= rooms (same state machine as the raw-ws server) =================
const rooms = new Map(); // roomId -> room (Leung's Map structure)
const SEAT_HOLD_MS = 20000;
function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) rooms.set(roomId, { id: roomId, players: new Map(), spectators: new Set(), phase: "lobby", game: null, aiFill: false, tickCount: 0 });
  return rooms.get(roomId);
}
function connectedHumans(room) { let n = 0; for (const m of room.players.values()) if (m.sock) n++; return n; }
function hostSeat(room) { let best = -1; for (const m of room.players.values()) if (m.sock && (best < 0 || m.seat < best)) best = m.seat; return best; }
function roster(room) { return [...room.players.values()].sort((a, b) => a.seat - b.seat).map(m => ({ seat: m.seat, connected: !!m.sock, held: !!m.holdTimer })); }
function roomChannel(room) { return "room:" + room.id; }
function broadcast(room, m) { io.to(roomChannel(room)).emit(m.type, m); } // Socket.IO room broadcast (players + spectators)
function sendMember(member, m) { if (member.sock) member.sock.emit(m.type, m); }
function broadcastRoster(room) { broadcast(room, { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) }); }
function statePayload(room) {
  const g = room.game;
  return { type: "state", roomPhase: room.phase, timer: g ? g.timer : 0, winner: g ? g.winner : -1, over: room.phase === "over",
    projs: g ? g.projs.map(o => ({ x: Math.round(o.x), y: Math.round(o.y) })) : [],
    players: g ? g.players.map(p => ({ seat: p.i, ch: p.char, kd: p.kind, x: Math.round(p.x), y: Math.round(p.y), f: p.face, hp: Math.ceil(p.hp), maxhp: p.maxhp, mp: Math.floor(p.mp), al: p.alive, at: p.atkT > 0 ? 1 : 0, bl: p.block > 0 ? 1 : 0, dg: p.dodge > 0 ? 1 : 0, cb: p.combo, sq: p.lastSeq || 0 })) : [] };
}
function startMatch(room, aiFill) {
  const seats = [...room.players.values()].sort((x, y) => x.seat - y.seat);
  const parts = seats.map(m => ({ seat: m.seat, kind: "human" }));
  if (aiFill) for (let sIdx = 0; sIdx < 4; sIdx++) if (!parts.find(x => x.seat === sIdx)) parts.push({ seat: sIdx, kind: "ai" });
  parts.sort((x, y) => x.seat - y.seat);
  room.game = createGame(parts); room.phase = "fight"; room.aiFill = !!aiFill; room.tickCount = 0;
  broadcast(room, { type: "started", players: parts });
  console.log(`[room ${room.id}] match started: ${seats.length} humans${aiFill ? " + AI fill" : ""}`);
  return true;
}
function endCheck(room) {
  const g = room.game; if (!g || room.phase !== "fight") return;
  const alive = g.players.filter(p => p.alive);
  const humansAlive = alive.some(p => p.kind === "human");
  if ((g.winner >= 0) || alive.length <= 1 || !humansAlive || connectedHumans(room) === 0) {
    room.phase = "over";
    broadcast(room, statePayload(room));
    broadcastRoster(room);
    console.log(`[room ${room.id}] match over, winner=${g.winner}`);
  }
}
function removeMember(room, member) {
  if (member.holdTimer) { clearTimeout(member.holdTimer); member.holdTimer = null; }
  room.players.delete(member.playerId);
  if (room.game) { const gp = room.game.players.find(p => p.i === member.seat); if (gp) { gp.alive = false; gp.hp = 0; } }
}
function leaveRoom(socket, intentional) {
  const d = socket.data;
  if (d.spectator && d.roomId) { const r = rooms.get(d.roomId); if (r) r.spectators.delete(socket); d.spectator = false; return; } // keep d.roomId: recovery restores socket.data verbatim
  if (!d.roomId || !d.playerId) return;
  const room = rooms.get(d.roomId); if (!room) { d.roomId = null; return; }
  const member = room.players.get(d.playerId); if (!member || member.sock !== socket) return;
  member.sock = null;
  const roomId = d.roomId; // keep d.roomId/d.playerId intact — connection state recovery restores socket.data and the rebind needs them
  if (!intentional && room.phase !== "over") {
    // hold the seat for SEAT_HOLD_MS (Socket.IO recovery covers short drops; this covers longer ones)
    member.holdTimer = setTimeout(() => {
      member.holdTimer = null;
      if (!member.sock) { removeMember(room, member); broadcast(room, { type: "peer-left", seat: member.seat }); broadcastRoster(room); endCheck(room); cleanupRoom(roomId); }
    }, SEAT_HOLD_MS);
    console.log(`[room ${roomId}] seat ${member.seat} held ${SEAT_HOLD_MS / 1000}s for reconnect`);
  } else {
    removeMember(room, member);
    broadcast(room, { type: "peer-left", seat: member.seat });
  }
  broadcastRoster(room);
  if (room.phase === "fight") endCheck(room);
  cleanupRoom(roomId);
}
function cleanupRoom(roomId) {
  const room = rooms.get(roomId); if (!room) return;
  if (room.players.size === 0 && room.spectators.size === 0) { rooms.delete(roomId); console.log(`[room ${roomId}] empty, deleted`); }
}
function handleJoin(socket, msg) {
  const roomId = String(msg.roomId || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  if (!roomId) { socket.emit("error", { type: "error", reason: "bad_room" }); return; }
  leaveRoom(socket, true);
  const room = getOrCreateRoom(roomId);
  socket.join(roomChannel(room));
  if (msg.watch) { // spectator: no seat, inputs ignored
    room.spectators.add(socket); socket.data.roomId = roomId; socket.data.spectator = true;
    socket.emit("joined", { type: "joined", spectator: true, roomId, phase: room.phase, hostSeat: hostSeat(room) });
    socket.emit("roster", { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) });
    if (room.game) socket.emit("state", statePayload(room));
    console.log(`[room ${roomId}] spectator joined (${room.spectators.size} watching)`);
    return;
  }
  // reconnection: reclaim a held seat
  if (msg.playerId) {
    const held = room.players.get(msg.playerId);
    if (held && !held.sock) {
      if (held.holdTimer) { clearTimeout(held.holdTimer); held.holdTimer = null; }
      held.sock = socket; socket.data.roomId = roomId; socket.data.playerId = held.playerId;
      socket.emit("joined", { type: "joined", roomId, seat: held.seat, playerId: held.playerId, phase: room.phase, hostSeat: hostSeat(room), reclaimed: true });
      socket.emit("roster", { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) });
      if (room.game) socket.emit("state", statePayload(room));
      broadcastRoster(room);
      console.log(`[room ${roomId}] seat ${held.seat} reclaimed by reconnect`);
      return;
    }
  }
  const used = new Set([...room.players.values()].map(m => m.seat));
  let seat = -1; for (let i = 0; i < 4; i++) if (!used.has(i)) { seat = i; break; }
  if (seat < 0) { socket.emit("error", { type: "error", reason: "room_full" }); return; }
  const playerId = "p" + Math.random().toString(36).slice(2, 10);
  const member = { seat, playerId, sock: socket, input: null, seq: 0, holdTimer: null };
  room.players.set(playerId, member);
  socket.data.roomId = roomId; socket.data.playerId = playerId; socket.data.seat = seat;
  socket.emit("joined", { type: "joined", roomId, seat, playerId, phase: room.phase, hostSeat: hostSeat(room) });
  broadcastRoster(room);
  if (room.game) socket.emit("state", statePayload(room));
  console.log(`[room ${roomId}] seat ${seat} joined (${room.players.size}/4)`);
}
// 60 Hz simulation, 20 Hz broadcast (same cadence as the raw-ws server: TICK 1000/60, broadcast every 3rd tick)
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase !== "fight" || !room.game) continue;
    const g = room.game;
    stepGame(g, (p) => {
      if (p.kind === "ai") return aiInput(g, p);
      const member = [...room.players.values()].find(m => m.seat === p.i);
      if (member) p.lastSeq = member.seq || 0;
      return member && member.input ? member.input : blankIn();
    });
    if (g.over && room.phase === "fight") { room.phase = "over"; broadcast(room, statePayload(room)); broadcastRoster(room); console.log(`[room ${room.id}] match over, winner=${g.winner}`); }
    if (++room.tickCount % 3 === 0) broadcast(room, statePayload(room));
  }
}, 1000 / 60);

// ================= HTTP + Socket.IO transport =================
const httpServer = http.createServer((req, res) => {
  if (req.url === "/status") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, rooms: rooms.size, engine: "socket.io" })); return; }
  fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
    if (err) { res.writeHead(500); res.end("index.html missing"); return; }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(data);
  });
});
const io = new Server(httpServer, {
  connectionStateRecovery: { maxDisconnectionDuration: SEAT_HOLD_MS, skipMiddlewares: true }, // restore session + missed packets on brief drops
  maxHttpBufferSize: 16384, // drop oversized payloads (anti-abuse), inputs are tiny
  transports: ["websocket", "polling"],
});
io.on("connection", (socket) => {
  socket.data.rateWin = Date.now(); socket.data.rateCount = 0;
  const rateOk = () => { const now = Date.now(); if (now - socket.data.rateWin > 1000) { socket.data.rateWin = now; socket.data.rateCount = 0; } return ++socket.data.rateCount <= 120; };
  // connection state recovery: session restored — rebind our member to the new socket
  if (socket.recovered && socket.data.playerId) {
    let room = socket.data.roomId ? rooms.get(socket.data.roomId) : null;
    if (!room) for (const r of rooms.values()) if (r.players.has(socket.data.playerId)) { room = r; socket.data.roomId = r.id; break; }
    const member = room && room.players.get(socket.data.playerId);
    if (member && !member.sock) {
      if (member.holdTimer) { clearTimeout(member.holdTimer); member.holdTimer = null; }
      member.sock = socket;
      socket.emit("joined", { type: "joined", roomId: room.id, seat: member.seat, playerId: member.playerId, phase: room.phase, hostSeat: hostSeat(room), recovered: true });
      socket.emit("roster", { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) });
      if (room.game) socket.emit("state", statePayload(room));
      broadcastRoster(room);
      console.log(`[room ${room.id}] seat ${member.seat} recovered via connection state recovery`);
    }
  }
  socket.on("join", (msg) => { if (rateOk() && msg && typeof msg === "object") handleJoin(socket, msg); });
  socket.on("start", (msg) => {
    if (!rateOk()) return;
    const room = rooms.get(socket.data.roomId || ""); if (!room || socket.data.spectator) return;
    const member = room.players.get(socket.data.playerId || ""); if (!member || member.sock !== socket) return;
    if (room.phase === "fight") return;
    if (member.seat !== hostSeat(room)) { socket.emit("error", { type: "error", reason: "not_host" }); return; }
    const humans = connectedHumans(room);
    const aiFill = !!(msg && msg.aiFill);
    if (humans < 2 && !aiFill) { socket.emit("error", { type: "error", reason: "need_2_humans" }); return; }
    startMatch(room, aiFill);
  });
  socket.on("input", (msg) => {
    if (!rateOk()) return;
    const room = rooms.get(socket.data.roomId || ""); if (!room || socket.data.spectator) return;
    const member = room.players.get(socket.data.playerId || ""); if (!member || member.sock !== socket) return;
    member.input = validInput(msg && (msg.inp || msg.input));
    if (msg && Number.isFinite(msg.seq)) member.seq = Math.max(member.seq || 0, Math.floor(msg.seq));
  });
  socket.on("ping", (t, cb) => { if (typeof cb === "function") cb(t); }); // acknowledgement: client measures RTT from the ack
  socket.on("leave", () => leaveRoom(socket, true));
  socket.on("disconnect", () => { leaveRoom(socket, false); });
});
httpServer.listen(PORT, () => console.log(`Arena Clash Socket.IO authoritative server: http://localhost:${PORT} (20 Hz state, connection state recovery ${SEAT_HOLD_MS / 1000}s)`));
