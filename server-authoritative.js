// Arena Clash — SERVER-AUTHORITATIVE WebSocket game server
// Based on Leung's own snippet (Node `ws`, port 8080, rooms Map, join -> seat 0-3,
// input updates position, 20 Hz state broadcast, close cleans the room), extended with:
//   * the full game simulated ON THE SERVER (movement/physics/attacks/HP/skills/AI-fill)
//     — clients only send inputs, they can never set position or HP (anti-cheat by design)
//   * input validation (fields coerced to 0/1, per-player rate limit, size/JSON guards)
//   * lobby phase: seat 0 (host) starts; needs >=2 real humans unless aiFill is requested
//   * room_full error, roster broadcasts, host migration, disconnect = that player is out;
//     match ends when <2 humans remain (no silent AI substitution)
//   * seat held 20 s on disconnect during a match for reconnection (same room + seat claim)
// Zero dependencies (built-in http/crypto only) so it runs anywhere with plain `node`.
// Run:  node server-authoritative.js [port]     (default 8080)
// Serves index.html over HTTP on the same port and the game over ws:// on the same port.
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || process.argv[2] || "8080", 10); // Render/cloud inject PORT via env
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const TICK = 1000 / 60;          // simulate at 60 Hz
const BROADCAST_EVERY = 3;       // broadcast state every 3 ticks = 20 Hz (as in Leung's 50 ms interval)
const SEAT_HOLD_MS = 20000;      // reconnection seat hold (his architecture note)

// ================= game core (same rules as the client: HP-based, ZERO knockback) =================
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

// ================= rooms (Leung's Map structure, extended) =================
const rooms = new Map(); // roomId -> { players: Map<playerId,{id,seat,ws,input,heldUntil}>, phase, game, aiFill, tickCount }
function getOrCreateRoom(roomId) { if (!rooms.has(roomId)) rooms.set(roomId, { players: new Map(), spectators: new Set(), phase: "lobby", game: null, aiFill: false, tickCount: 0 }); return rooms.get(roomId); }
function humanPlayers(room) { return [...room.players.values()].filter(p => p.ws); }
function broadcast(room, payload) { for (const p of room.players.values()) if (p.ws) p.ws.send(payload); for (const c of room.spectators) c.send(payload); } // member.ws is our client wrapper; spectators are raw clients
function roster(room) { return [...room.players.values()].filter(p => p.ws).map(p => ({ id: p.id, seat: p.seat })).sort((a, b) => a.seat - b.seat); }
function broadcastRoster(room) { broadcast(room, { type: "roster", phase: room.phase, players: roster(room) }); }
function hostSeat(room) { const hs = humanPlayers(room).map(p => p.seat); return hs.length ? Math.min(...hs) : -1; }

function startMatch(room, aiFill) {
  const humans = humanPlayers(room);
  if (humans.length < 2 && !aiFill) return false;
  const parts = humans.map(p => ({ seat: p.seat, kind: "human" }));
  if (aiFill) for (let s = 0; s < 4; s++) if (!parts.find(x => x.seat === s)) parts.push({ seat: s, kind: "ai" });
  parts.sort((a, b) => a.seat - b.seat);
  room.game = createGame(parts); room.phase = "fight"; room.aiFill = !!aiFill;
  broadcast(room, { type: "started", players: parts });
  return true;
}
function statePayload(room) {
  const g = room.game;
  return { type: "state", roomPhase: room.phase, timer: g ? g.timer : 99 * 60, winner: g ? g.winner : -1, over: g ? g.over : false,
    projs: g ? g.projs.map(p => ({ x: Math.round(p.x), y: Math.round(p.y) })) : [],
    players: g ? g.players.map(p => ({ seat: p.i, ch: p.char, kd: p.kind, x: Math.round(p.x), y: Math.round(p.y), f: p.face, hp: Math.ceil(p.hp), maxhp: p.maxhp, mp: Math.round(p.mp), al: p.alive, at: p.atkT > 0 ? 1 : 0, bl: p.block > 0 ? 1 : 0, dg: p.dodge > 0 ? 1 : 0, cb: p.combo, sq: p.lastSeq || 0 })) : [] };
}
setInterval(() => {
  for (const [roomId, room] of rooms.entries()) {
    if (room.phase !== "fight" || !room.game) continue;
    const g = room.game;
    stepGame(g, (p) => {
      if (p.kind === "ai") return aiInput(g, p);
      const member = [...room.players.values()].find(m => m.seat === p.i);
      if (member) p.lastSeq = member.seq || 0; // client prediction reconcile: inputs with seq <= lastSeq are already applied here
      return member && member.input ? member.input : blankIn();
    });
    if (g.over && room.phase === "fight") { room.phase = "over"; broadcast(room, statePayload(room)); broadcastRoster(room); }
    if (++room.tickCount % BROADCAST_EVERY === 0) broadcast(room, statePayload(room));
    if (room.phase === "over" && humanPlayers(room).length === 0) rooms.delete(roomId);
  }
}, TICK);

// ================= transport (zero-dep WebSocket, same framing as our other servers) =================
function acceptKey(key) { return crypto.createHash("sha1").update(key + GUID).digest("base64"); }
function encodeFrame(str) { const payload = Buffer.from(str, "utf8"); const len = payload.length; let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x81; return Buffer.concat([header, payload]); }
function encodePong(payload) { const h = Buffer.alloc(2); h[0] = 0x8a; h[1] = payload.length; return Buffer.concat([h, payload]); }

function validInput(raw) { // anti-cheat: only the six known fields, each coerced to 0/1 — position/HP from clients are ignored entirely
  const o = blankIn(); if (!raw || typeof raw !== "object") return o;
  for (const k of ["l", "r", "j", "a", "s", "b"]) o[k] = raw[k] ? 1 : 0; return o;
}
function makeClient(socket) {
  const client = { socket, roomId: null, playerId: null, buf: Buffer.alloc(0), frags: [], rateWin: Date.now(), rateCount: 0 };
  client.send = (obj) => { try { socket.write(encodeFrame(JSON.stringify(obj))); } catch (e) {} };
  socket.on("data", (chunk) => {
    if (chunk.length > 65536) { socket.destroy(); return; } // size guard
    client.buf = Buffer.concat([client.buf, chunk]);
    while (true) {
      const b = client.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > 16384) { socket.destroy(); return; } // per-message guard
      const maskOff = off; if (masked) off += 4;
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (masked) { const m = b.slice(maskOff, maskOff + 4); payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4])); }
      client.buf = b.slice(off + len);
      if (op === 0x8) { socket.end(); return; }
      if (op === 0x9) { try { socket.write(encodePong(payload)); } catch (e) {} continue; }
      if (op === 0x0 || op === 0x1 || op === 0x2) { client.frags.push(payload); if (fin) { const full = Buffer.concat(client.frags).toString("utf8"); client.frags = []; onMessage(client, full); } }
    }
  });
  socket.on("close", () => leaveRoom(client, false));
  socket.on("error", () => leaveRoom(client, false));
  return client;
}
function leaveRoom(client, intentional) {
  if (client.spectator && client.roomId) { const r = rooms.get(client.roomId); if (r) r.spectators.delete(client); client.roomId = null; client.spectator = false; return; }
  if (!client.roomId) return;
  const room = rooms.get(client.roomId); const pid = client.playerId;
  client.roomId = null; client.playerId = null;
  if (!room || !pid) return;
  const member = room.players.get(pid); if (!member) return;
  member.ws = null; member.input = blankIn();
  if (room.phase === "fight" && room.game) {
    // hold the seat briefly for reconnection (his spec); the character stands still meanwhile
    member.heldUntil = Date.now() + SEAT_HOLD_MS;
    setTimeout(() => {
      if (rooms.get(roomIdOf(room)) !== room) return;
      if (member.ws) return; // reconnected in time
      room.players.delete(pid);
      const gp = room.game && room.game.players.find(x => x.i === member.seat);
      if (gp && gp.alive) { gp.alive = false; checkEnd(room.game); if (room.game.over) room.phase = "over"; }
      if (humanPlayers(room).length < 2 && !room.aiFill && room.phase === "fight") { room.game.over = true; room.game.winner = -1; room.phase = "over"; }
      broadcast(room, statePayload(room)); broadcastRoster(room);
      if (humanPlayers(room).length === 0) rooms.delete(roomIdOf(room));
    }, SEAT_HOLD_MS + 50);
  } else {
    room.players.delete(pid);
  }
  broadcast(room, { type: "left", playerId: pid, seat: member.seat });
  broadcastRoster(room);
  if (humanPlayers(room).length === 0 && room.phase !== "fight") rooms.delete(clientRoomId(room));
  function roomIdOf(r) { for (const [id, rr] of rooms.entries()) if (rr === r) return id; return null; }
  function clientRoomId(r) { return roomIdOf(r); }
}
function onMessage(client, text) {
  // rate limit: max 120 messages / second per connection
  const now = Date.now();
  if (now - client.rateWin > 1000) { client.rateWin = now; client.rateCount = 0; }
  if (++client.rateCount > 120) return;
  let msg; try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === "join") {
    const roomId = String(msg.roomId || "default").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "default";
    leaveRoom(client, true);
    const room = getOrCreateRoom(roomId);
    if (msg.watch) { // spectator: no seat, never counted in the 4 players, inputs ignored
      room.spectators.add(client); client.roomId = roomId; client.spectator = true;
      client.send({ type: "joined", spectator: true, roomId, phase: room.phase, hostSeat: hostSeat(room) });
      client.send({ type: "roster", phase: room.phase, players: roster(room) });
      if (room.game) client.send(statePayload(room));
      console.log(`[room ${roomId}] spectator joined (${room.spectators.size} watching)`);
      return;
    }
    // reconnection: reclaim a held seat
    let seat = -1, pid = null;
    if (msg.playerId) { const held = room.players.get(String(msg.playerId)); if (held && !held.ws && held.heldUntil && held.heldUntil > Date.now()) { seat = held.seat; pid = held.id; held.ws = client; held.heldUntil = 0; } }
    if (seat === -1) {
      if (humanPlayers(room).length >= 4) { client.send({ type: "error", reason: "room_full" }); return; }
      const used = new Set([...room.players.values()].filter(p => p.ws || (p.heldUntil && p.heldUntil > Date.now())).map(p => p.seat));
      seat = [0, 1, 2, 3].find(s => !used.has(s));
      pid = crypto.randomUUID();
      room.players.set(pid, { id: pid, seat, ws: client, input: blankIn(), heldUntil: 0 });
    }
    client.roomId = roomId; client.playerId = pid;
    client.send({ type: "joined", playerId: pid, seat, roomId, phase: room.phase, hostSeat: hostSeat(room) });
    broadcastRoster(room);
    if (room.phase === "fight" || room.phase === "over") client.send(statePayload(room));
    console.log(`[room ${roomId}] seat ${seat} joined (${humanPlayers(room).length}/4)`);
    return;
  }
  if (!client.roomId) return;
  const room = rooms.get(client.roomId); if (!room) return;
  const member = room.players.get(client.playerId); if (!member || member.ws !== client) return;

  if (msg.type === "input") { member.input = validInput(msg.inp || msg.input); if (Number.isFinite(msg.seq)) member.seq = Math.max(member.seq || 0, Math.floor(msg.seq)); return; }
  if (msg.type === "ping") { client.send({ type: "pong", t: msg.t }); return; }
  if (msg.type === "start") {
    if (member.seat !== hostSeat(room)) { client.send({ type: "error", reason: "not_host" }); return; }
    if (room.phase === "fight") return;
    const ok = startMatch(room, !!msg.aiFill);
    if (!ok) client.send({ type: "error", reason: "need_2_humans" });
    return;
  }
}
const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/" || url === "/index.html") {
    fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
      if (err) { res.writeHead(500); res.end("index.html missing"); return; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(data);
    });
  } else if (url === "/status") { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }); res.end("Arena Clash authoritative server running. Rooms open: " + rooms.size + "\n"); }
  else { res.writeHead(404); res.end("not found"); }
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acceptKey(key) + "\r\n\r\n");
  makeClient(socket);
});
server.listen(PORT, () => console.log("Arena Clash authoritative server: http://localhost:" + PORT + " (ws on same port, 20 Hz state)"));
