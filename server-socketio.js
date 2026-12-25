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

const W = 2400, GRAV = 0.7, FLOOR = 470;
const CHARS = [
  { name: "騎士", speed: 4.6, dmg: 8,  hp: 110, jumps: 2, range: 52 },
  { name: "刺客", speed: 5.7, dmg: 6,  hp: 90,  jumps: 3, range: 46 },
  { name: "法師", speed: 4.3, dmg: 7,  hp: 95,  jumps: 2, range: 52 },
  { name: "蛮獸", speed: 3.8, dmg: 12, hp: 140, jumps: 2, range: 56, armor: 0.3 },
];
const PLATS = [ {x:0,y:FLOOR,w:W,h:70}, {x:180,y:368,w:368,h:16}, {x:976,y:368,w:448,h:16}, {x:1852,y:368,w:368,h:16}, {x:470,y:292,w:360,h:16}, {x:1570,y:292,w:360,h:16}, {x:760,y:232,w:200,h:16}, {x:1440,y:232,w:200,h:16}, {x:990,y:232,w:420,h:16} ];
const SPAWN = [250, 800, 1550, 2100];
const CRUMBLE_IDX = 4; // the mid-left tier-2 platform gives way late in the round
const blankIn = () => ({ l:0, r:0, j:0, a:0, s:0, b:0, h:0, d:0, t:0, g:0, v:0 });

function mkPlayer(seat, kind, char) {
  const ci = (char === undefined ? seat : char), c = CHARS[ci];
  return { i: seat, char: ci, kind, x: SPAWN[seat], y: FLOOR - 46, w: 34, h: 46, vx: 0, vy: 0,
    face: seat < 2 ? 1 : -1, hp: c.hp, maxhp: c.hp, mp: 0, alive: true, onGround: false, jumps: c.jumps,
    stun: 0, atkCd: 0, atkT: 0, combo: 0, comboT: 0, block: 0, dodge: 0, hitFlash: 0, buffAtk: 0, shield: 0, hist: [], cancelWin: 0, techCd: 0, skillCd: 0, slowT: 0, dragonT: 0, armT: 0, haste: 0, atkBox: null, stunGrace: 0, dodgeDir: 1, dropT: 0, chargeT: 0, charging: 0, tapL: -99, tapR: -99, dHold: 0, prevIn: blankIn() };
}
function clampX(p) { p.x = Math.max(0, Math.min(W - p.w, p.x)); }
function createGame(participants) {
  return { players: participants.map(pt => mkPlayer(pt.seat, pt.kind, pt.char)), projs: [], items: [], itemT: 240, timer: process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60, hitstop: 0, winner: -1, over: false, round: 1, wins: {}, shrunk: false, tick: 0, roundTicks: process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60, roundEndT: 0, roundWinner: -1, roundReason: "", pendingEnd: null, shakeT: 0, platGone: -1, platWarn: -1 };
}
const TEST_ITEMS = process.env.AC_TEST_ITEMS === "1"; // test hook: deterministic item spawns (never set in production)
function hurt(g, att, def, dmg, opts) {
  opts = opts || {}; if (!def.alive || def.dodge > 0) return;
  if (def.shield > 0) { def.shield = 0; def.hitFlash = 6; g.hitstop = Math.max(g.hitstop, 3); return; } // shield eats one hit entirely
  let d = (att && att.buffAtk > 0) ? Math.round(dmg * 1.35) : dmg; // burst mode: +35% damage
  if (att && att.combo >= 3) d = Math.round(d * 1.15); // combo bonus: 3+ chain hits hurt more (Street-Fighter feel)
  if (def.block > 0 && !opts.unblock) { d = Math.round(d * 0.2); def.mp = Math.min(100, def.mp + 4); }
  if (CHARS[def.char].armor) d = Math.round(d * (1 - CHARS[def.char].armor));
  if (def.armT > 0) d = Math.round(d * 0.5); // super-armour window (brute charges): half damage, no interrupt
  def.hp -= d; def.hitFlash = 6; def.atkBox = null; def.atkT = 0; def.cancelWin = 0; def.charging = 0; def.chargeT = 0; // 硬直 hitstun: getting hit interrupts your own attack outright
  if (!opts.noStun && (def.stunGrace <= 0 || opts.unblock)) def.stun = Math.max(def.stun, opts.stun || 12);
  if (opts.launch && def.alive && !(def.block > 0 && !opts.unblock)) { def.vy = -11.5; def.onGround = false; } // 星龍拳 launch: straight UP into a juggle — vertical only, x never moves (zero-knockback rule kept); a blocked fist does not launch
  // *** NO KNOCKBACK — hits never move the victim (the game's core rule) ***
  att.mp = Math.min(100, att.mp + (opts.mpGain || 8)); att.combo++; att.comboT = 50; att.cancelWin = 40; // cancel window: a connected hit can chain straight into the next move
  g.hitstop = Math.max(g.hitstop, opts.hitstop || 4);
  if (def.hp <= 0) { def.hp = 0; def.alive = false; checkEnd(g); }
}
function melee(g, p) {
  const c = CHARS[p.char];
  for (const q of g.players) { if (q === p || !q.alive) continue;
    const inX = p.face > 0 ? (q.x + q.w > p.x + p.w - 6 && q.x < p.x + p.w + c.range + 10) : (q.x < p.x + 6 && q.x + q.w > p.x - c.range - 10);
    const inY = Math.abs((q.y + q.h / 2) - (p.y + p.h / 2)) < 62;
    if (inX && inY) hurt(g, p, q, c.dmg);
  }
}
function stepBox(g, p) { // an attack's hitbox lives for a few ticks (active frames) — moving opponents walk into it, like a real fighter
  const b = p.atkBox; if (!b) return; b.t--;
  if (b.t < 0) { p.atkBox = null; return; }
  const c = CHARS[p.char];
  for (const q of g.players) { if (q === p || !q.alive || b.hit.has(q.i)) continue;
    const inX = b.face > 0 ? (q.x + q.w > p.x + p.w - 6 && q.x < p.x + p.w + c.range + 16) : (q.x < p.x + 6 && q.x + q.w > p.x - c.range - 16);
    const dyC = (q.y + q.h / 2) - (p.y + p.h / 2);
    const inY = b.yMode === 1 ? (dyC < 40 && dyC > -115) : b.yMode === 2 ? (dyC > -40 && dyC < 115) : Math.abs(dyC) < 62;
    if (inX && inY) { b.hit.add(q.i); hurt(g, p, q, b.dmg, { stun: b.stun, hitstop: b.hs, unblock: b.unb, launch: b.launch }); }
  }
}
function faceNearest(g, p) { let best = null, bd = 1e9; for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x); if (d < bd) { bd = d; best = q; } } if (best) p.face = best.x > p.x ? 1 : -1; }
function special(g, p) { // 特殊技: every character fires a DIFFERENT projectile (Leung: 波動/飛鏢/飛劍/石頭)
  const c = CHARS[p.char], ult = p.mp >= 100;
  if (p.mp < 17) return; faceNearest(g, p); p.mp -= ult ? 100 : 17; const D = ult ? 2 : 1; p.atkT = 8;
  const ox = p.x + p.w / 2 + p.face * 24, oy = p.y + 16;
  if (p.char === 0) { // knight: flying sword(s)
    g.projs.push({ x: ox, y: oy, vx: p.face * 12, vy: 0, grav: 0, owner: p.i, dmg: Math.round(10 * D), life: 62, kind: "sword" });
    if (ult) { g.projs.push({ x: ox, y: oy - 14, vx: p.face * 12, vy: -1.1, grav: 0, owner: p.i, dmg: 14, life: 62, kind: "sword" }); g.projs.push({ x: ox, y: oy + 22, vx: p.face * 12, vy: 1.1, grav: 0, owner: p.i, dmg: 14, life: 62, kind: "sword" }); }
  } else if (p.char === 1) { // assassin: 手裏劍 shuriken — a fan of three spinning stars (small stun, made for dashing in after)
    for (const dv of [-1.6, 0, 1.6]) g.projs.push({ x: ox, y: oy, vx: p.face * 13, vy: dv, grav: 0, owner: p.i, dmg: Math.round(5 * D) + (ult ? 3 : 0), life: 46, kind: "shuriken" });
  } else if (p.char === 2) { // mage: 暗影波動 shadow wave — slow, huge, bursts on hit and slows
    g.projs.push({ x: ox, y: oy + 2, vx: p.face * 6, vy: 0, grav: 0, owner: p.i, dmg: Math.round(12 * D), life: 100, heavy: 1, kind: "shadow" });
  } else { // brute: 劍氣 ground wave — a shockwave that races along the floor
    g.projs.push({ x: ox, y: p.y + p.h - 12, vx: p.face * 8.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(13 * D), life: 70, heavy: 1, kind: "qi" });
  }
}
function checkEnd(g) { // a KO ends the ROUND, not the match (first to 2 round wins)
  const alive = g.players.filter(p => p.alive);
  if (alive.length <= 1 && !g.over && !g.pendingEnd && g.roundEndT <= 0) g.pendingEnd = { winner: alive.length ? alive[0].i : -1, reason: "ko" };
}
function resetRound(g) {
  const kinds = {}; for (const p of g.players) kinds[p.i] = { kind: p.kind, char: p.char };
  g.players = g.players.map(p => mkPlayer(p.i, kinds[p.i].kind, kinds[p.i].char));
  g.projs = []; g.items = []; g.itemT = 240; g.timer = process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60; g.round++; g.roundWinner = -1; g.roundReason = ""; g.shrunk = false; g.platGone = -1; g.platWarn = -1; g.roundTicks = process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60;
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

function motionSig(p, dir) { // down then forward (dir=1, 波動) or down then back (dir=-1, 逆波動) in recent inputs
  let sawD = false;
  for (const fr of p.hist) { if (fr.d) sawD = true; else if (sawD && (dir > 0 ? fr.f : fr.bk)) return true; }
  return false;
}
function motionDD(p) { let prev = 0, n = 0; for (const fr of p.hist) { if (fr.d && !prev) n++; prev = fr.d; } return n >= 2; } // down,down — the 超必殺 motion
function signature(g, p, D, cost) { // 招牌必殺 (down,fwd,special): stronger, character-specific
  faceNearest(g, p); p.mp -= cost;
  if (p.char === 0) { g.projs.push({ x: p.x + p.w / 2 + p.face * 24, y: p.y + 16, vx: p.face * 10, owner: p.i, dmg: Math.round(14 * D), life: 70, heavy: 1 }); }
  else if (p.char === 1) { const from = p.x; p.x += p.face * (D > 1.2 ? 380 : 300); clampX(p); for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) hurt(g, p, q, Math.round(16 * D), { stun: 16 }); }
  else if (p.char === 2) { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < (D > 1.2 ? 200 : 150)) hurt(g, p, q, Math.round(14 * D), { stun: 15, hitstop: 8 }); g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: 10, life: 60 }); }
  else { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < (D > 1 ? 260 : 200) && Math.abs(q.y - p.y) < 70) hurt(g, p, q, Math.round(14 * D), { stun: 18, hitstop: 8 }); }
  p.atkT = 10; return true;
}
function signature2(g, p, D, cost) { // 逆波動必殺 (down,back,special): the other signature
  if (p.char === 1) { // assassin: blink behind the nearest enemy and strike
    let best = null, bd = 1e9; for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x); if (d < bd) { bd = d; best = q; } }
    if (!best || bd > 430) return false;
    p.mp -= cost; p.x = Math.max(0, Math.min(W - p.w, best.x - best.face * 48)); p.face = best.x > p.x ? 1 : -1; p.atkT = 10;
    hurt(g, p, best, Math.round(14 * D), { stun: 16, hitstop: 8 }); return true;
  }
  faceNearest(g, p); p.mp -= cost; p.atkT = 10;
  if (p.char === 0) { p.vy = -11; for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 112 && q.y < p.y + 62) hurt(g, p, q, Math.round(16 * D), { stun: 20 }); } // knight rising slash (anti-air)
  else if (p.char === 2) { p.dodge = 10; for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 150) hurt(g, p, q, Math.round(12 * D), { stun: 24, hitstop: 8 }); } // mage frost ring + slip away
  else { p.shield = 1; for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 185 && Math.abs(q.y - p.y) < 70) hurt(g, p, q, Math.round(12 * D), { stun: 16, hitstop: 8 }); } // brute armour slam + shield
  return true;
}
function tierOf(mp) { if (mp >= 100) return { D: 1.9, cost: 100 }; if (mp >= 67) return { D: 1.4, cost: 67 }; if (mp >= 34) return { D: 1.0, cost: 34 }; return null; }
function tech2(g, p) { // 招式2: ONE press, no motion, no combo — every character gets a different move
  if (p.techCd > 0) return;
  const cost = p.char === 2 ? 12 : 17;
  if (p.mp < cost) return;
  p.mp -= cost; p.techCd = 45; p.atkT = 8; faceNearest(g, p);
  if (p.char === 0) { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 82 && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 10, { stun: 14 }); } // knight spin slash: hits BOTH sides
  else if (p.char === 1) { for (const dy of [8, 30]) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + dy, vx: p.face * 11, owner: p.i, dmg: 6, life: 55 }); } // assassin twin darts
  else if (p.char === 2) { p.x += p.face * 200; clampX(p); p.dodge = 8; } // mage blink: teleport forward with i-frames
  else { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 125 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 8, { stun: 22 }); p.shield = 1; } // brute roar: stun wave + shield
}
function dragonFist(g, p) { // 星龍拳 (up + attack): rising anti-air — brief i-frames on the way up, launches the victim into a juggle
  if (!p.onGround && p.jumps > 0) p.jumps--;
  p.vy = -12.5; p.onGround = false; p.dodge = Math.max(p.dodge, 9); p.dragonT = 12; p.atkCd = 30; p.atkT = 10; p.mp = Math.min(100, p.mp + 2);
  p.atkBox = { t: 9, dmg: 11, stun: 12, hs: 5, unb: false, yMode: 1, face: p.face, hit: new Set(), launch: 1 };
}
function skill3(g, p) { // 技能3 (down + move-2 key): ONE extra signature-flavoured skill per character, two inputs max, no motions
  if (p.skillCd > 0 || !p.onGround) return;
  const cost = 20;
  if (p.mp < cost) return;
  p.mp -= cost; p.skillCd = 75; p.atkT = 9; faceNearest(g, p);
  if (p.char === 0) { // knight 衝鋒斬: dashing slash — cuts everyone along the dash path, not just at the end
    const from = p.x; p.x += p.face * 150; clampX(p); p.dodge = 4;
    for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 12, { stun: 16, hitstop: 5 });
    // QA S1: no trailing atkBox — the path pass IS the hit (a fresh box used to double-hit for 24 at ~165px)
  } else if (p.char === 1) { // assassin 背刺: blink behind the nearest foe and cut
    let best = null, bd = 430;
    for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x); if (d < bd) { bd = d; best = q; } }
    if (best) { p.x = best.x - best.face * (best.w + 16); clampX(p); p.face = best.face; p.dodge = 4; p.atkBox = { t: 6, dmg: 11, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set() }; }
    else { p.x += p.face * 120; clampX(p); }
  } else if (p.char === 2) { // mage 冰環: freezing ring — light damage, long stun
    for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 135) hurt(g, p, q, 7, { stun: 30, hitstop: 5 });
    g.hitstop = Math.max(g.hitstop, 4);
  } else { // brute 怒吼衝鋒: armoured charge — halves incoming damage while he ploughs through
    const from = p.x; p.x += p.face * 180; clampX(p); p.armT = 14;
    for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 58) hurt(g, p, q, 12, { stun: 16, hitstop: 6 });
    g.hitstop = Math.max(g.hitstop, 4);
  }
}
function stepGame(g, inputFor) {
  if (g.shakeT > 0) g.shakeT--;
  if (g.hitstop > 0) { g.hitstop--; return; }
  if (!g.over) {
    if (g.pendingEnd) { const pe = g.pendingEnd; g.pendingEnd = null; g.roundWinner = pe.winner; g.roundReason = pe.reason; if (pe.winner >= 0) g.wins[pe.winner] = (g.wins[pe.winner] || 0) + 1; g.roundEndT = 170; }
    if (g.roundEndT > 0) { g.roundEndT--; if (g.roundEndT <= 0) { if ((g.wins[g.roundWinner] || 0) >= 2) { g.over = true; g.winner = g.roundWinner; } else resetRound(g); } return; }
    g.tick++; g.timer--;
    if (!g.shrunk && !g.pendingEnd && g.roundTicks >= 3600) { const tBoom = process.env.AC_TEST_SHRINK === "1" ? (99 * 60 - 11 * 60) : 25 * 60;
      if (g.timer <= tBoom) g.shrunk = true; }
    if (!g.pendingEnd && (g.roundTicks >= 3600 || process.env.AC_TEST_CRUMBLE === "1")) { // mid-round stage change: one platform cracks, then gives way
      const tWarn = process.env.AC_TEST_CRUMBLE === "1" ? g.roundTicks - 8 * 60 : 60 * 60, tGone = process.env.AC_TEST_CRUMBLE === "1" ? g.roundTicks - 11 * 60 : 55 * 60;
      if (g.platGone < 0 && g.timer <= tGone) g.platGone = CRUMBLE_IDX;
      else if (g.platWarn < 0 && g.timer <= tWarn) g.platWarn = CRUMBLE_IDX; }
    if (g.timer <= 0 && !g.pendingEnd) { let bh = -1, bw = -1; for (const p of g.players) if (p.alive && p.hp > bh) { bh = p.hp; bw = p.i; } g.pendingEnd = { winner: bw, reason: "time" }; }
  }
  for (const p of g.players) {
    if (!p.alive) continue;
    const inp = inputFor(p), c = CHARS[p.char];
    if (p.alive && p.onGround && p.stun <= 0) faceNearest(g, p); // fighters always face their opponent; forward/back are opponent-relative
    p.hist.push({ d: inp.d ? 1 : 0, f: ((inp.r && p.face > 0) || (inp.l && p.face < 0)) ? 1 : 0, bk: ((inp.l && p.face > 0) || (inp.r && p.face < 0)) ? 1 : 0 }); if (p.hist.length > 48) p.hist.shift();
    if (p.atkCd > 0) p.atkCd--; if (p.stun > 0) { p.stun--; if (!p.stun) p.stunGrace = 25; } if (p.stunGrace > 0) p.stunGrace--; if (p.dodge > 0) p.dodge--; if (p.hitFlash > 0) p.hitFlash--; if (p.buffAtk > 0) p.buffAtk--; if (p.comboT > 0) { p.comboT--; if (!p.comboT) p.combo = 0; } if (p.cancelWin > 0) p.cancelWin--; if (p.dropT > 0) p.dropT--; if (p.techCd > 0) p.techCd--; if (p.skillCd > 0) p.skillCd--; if (p.slowT > 0) p.slowT--; if (p.dragonT > 0) p.dragonT--; if (p.armT > 0) p.armT--; if (p.haste > 0) p.haste--;
    p.block = (inp.b && p.onGround && p.stun <= 0) ? 6 : Math.max(0, p.block - 1);
    if (p.stun <= 0) {
      const sp = c.speed * (p.block > 0 || p.charging ? 0.35 : 1) * (p.buffAtk > 0 ? 1.2 : 1) * (p.haste > 0 ? 1.3 : 1) * (p.slowT > 0 ? 0.55 : 1); // shadow-wave slow
      if (inp.d && p.onGround) { p.vx = 0; } // crouch: rooted, sets up sweep / 波動 motion
      else if (inp.l) { p.vx = -sp; p.face = -1; } else if (inp.r) { p.vx = sp; p.face = 1; } else p.vx *= 0.6;
      if (p.dodge > 0 && p.onGround) p.vx = (p.dodgeDir || p.face) * 7.5; // dodge roll speed
      p.dHold = (inp.d && p.onGround && !inp.a && !inp.h && !inp.s && !inp.t && !inp.g && !inp.v && !inp.b) ? p.dHold + 1 : 0; // drop-through needs a PURE down-hold (QA S5: any other input during the hold cancels it, so down-moves never drop you by accident)
      if (p.dHold === 14 && p.onGround) { const feet0 = p.y + p.h; const pl0 = PLATS.slice(1).find(pl => Math.abs(feet0 - pl.y) < 3 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4); if (pl0) { p.dropT = 10; p.y += 4; p.vy = 3; p.onGround = false; p.dHold = 0; } }
      if (edge(p, inp, "j") && inp.d && p.onGround) { const feet0 = p.y + p.h; const pl0 = PLATS.slice(1).find(pl => Math.abs(feet0 - pl.y) < 3 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4); if (pl0) { p.dropT = 10; p.y += 4; p.vy = 3; p.onGround = false; } else if (p.jumps > 0) { p.vy = -15.5; p.jumps--; } }
      else if (edge(p, inp, "j") && p.jumps > 0) { p.vy = -15.5; p.jumps--; } // higher jump: every platform is reachable from the one below
      if (edge(p, inp, "b") && !p.onGround) p.dodge = 12;
      if (edge(p, inp, "l")) { if (g.tick - p.tapL <= 18 && p.dodge <= 0 && !inp.a && !inp.h) { p.dodge = 13; p.dodgeDir = -1; p.atkCd = Math.max(p.atkCd, 5); } p.tapL = g.tick; }
      if (edge(p, inp, "r")) { if (g.tick - p.tapR <= 18 && p.dodge <= 0 && !inp.a && !inp.h) { p.dodge = 13; p.dodgeDir = 1; p.atkCd = Math.max(p.atkCd, 5); } p.tapR = g.tick; }
      if (edge(p, inp, "v") && p.dodge <= 0) { p.dodge = 13; p.dodgeDir = inp.r ? 1 : inp.l ? -1 : p.face; p.atkCd = Math.max(p.atkCd, 5); } // 閃避 dodge roll: i-frames + a quick dash
      let threw = false;
      if (edge(p, inp, "a") && inp.h && p.atkCd <= 0) { // 抓投: attack+heavy together = throw attempt (hit or whiff, it is the only move that tick)
        const tgt = g.players.find(q => q !== p && q.alive && Math.abs((q.x + q.w / 2) - (p.x + p.w / 2)) < 64 && Math.abs(q.y - p.y) < 50);
        threw = true; p.charging = 0; p.chargeT = 0;
        if (tgt) { p.atkCd = 36; p.atkT = 10; hurt(g, p, tgt, 14, { unblock: true, stun: 24, hitstop: 7, mpGain: 10 }); p.cancelWin = 0; }
        else { p.atkCd = 16; p.atkT = 6; } // whiffed throw: short recovery, punishable
      }
      if (!threw && edge(p, inp, "a") && (p.atkCd <= 0 || p.cancelWin > 0)) { if (p.atkCd > 0) p.cancelWin = 0;
        const fwdHeld = (inp.r && p.face > 0) || (inp.l && p.face < 0), backHeld = (inp.l && p.face > 0) || (inp.r && p.face < 0);
        if (inp.j && (p.onGround || p.jumps > 0)) { dragonFist(g, p); } // 星龍拳: up+attack (ground or air) — rising anti-air, launches
        else if (p.block > 0 && p.mp >= 15) { // 防禦反擊 guard counter: strike back out of block, costs 15 MP
          p.mp -= 15; p.atkCd = 26; p.atkT = 8;
          if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: Math.round(c.dmg * 1.3), life: 60 });
          else p.atkBox = { t: 6, dmg: Math.round(c.dmg * 1.3), stun: 16, hs: 6, unb: false, yMode: 0, face: p.face, hit: new Set() };
        }
        else if (fwdHeld) { // →+attack: mid-range move — a different one for every character
          if (p.char === 0) { p.x += p.face * 110; clampX(p); p.atkCd = 24; p.atkT = 8; p.atkBox = { t: 6, dmg: 10, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set() }; } // knight 突進劍
          else if (p.char === 1) { const from = p.x; p.x += p.face * 170; clampX(p); p.dodge = Math.max(p.dodge, 4); p.atkCd = 24; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 9, { stun: 12, hitstop: 5 }); } // assassin 影襲: cuts through the target
          else if (p.char === 2) { p.atkCd = 24; p.atkT = 8; g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 16, vx: p.face * 10.5, vy: 0, grav: 0, owner: p.i, dmg: 9, life: 27, heavy: 0, kind: "shadow", plain: 1 }); } // mage 影波衝: short-range shadow wave
          else { p.x += p.face * 60; clampX(p); p.armT = 10; p.atkCd = 30; p.atkT = 9; p.atkBox = { t: 7, dmg: 14, stun: 18, hs: 7, unb: false, yMode: 0, face: p.face, hit: new Set() }; } // brute 重斬衝: armoured step-in heavy
        }
        else if (backHeld) { // 特殊技 back+attack: anti-air slash (hits high)
          p.atkCd = 24; p.atkT = 8;
          if (p.char === 2) { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 100) hurt(g, p, q, c.dmg + 2, { stun: 16 }); }
          else p.atkBox = { t: 6, dmg: c.dmg + 2, stun: 16, hs: 4, unb: false, yMode: 1, face: p.face, hit: new Set() };
        }
        else if (inp.d && !p.onGround) { // 俯衝斬 dive slash: fast-fall strike that hits opponents below
          p.vy = Math.max(p.vy, 14); p.vx = p.face * 3; p.atkCd = 24; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
          p.atkBox = { t: 7, dmg: c.dmg + 2, stun: 16, hs: 5, unb: false, yMode: 2, face: p.face, hit: new Set() };
        }
        else if (inp.d) { // ↓+attack: ground move — a different one for every character
          if (p.char === 0) { p.atkCd = 24; p.atkT = 8; p.atkBox = { t: 6, dmg: 8, stun: 16, hs: 5, unb: true, yMode: 0, face: p.face, hit: new Set() }; } // knight 破地斬: unblockable slam (the sweep's heir)
          else if (p.char === 1) { const from = p.x; p.x += p.face * 95; clampX(p); p.dodge = Math.max(p.dodge, 4); p.atkCd = 22; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 7, { stun: 12, hitstop: 4 }); } // assassin 滑鏟: path-hit slide (an end-position box whiffed whenever the slide carried past the foe)
          else if (p.char === 2) { p.atkCd = 26; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 95) { hurt(g, p, q, 6, { stun: 10, hitstop: 4 }); q.slowT = Math.max(q.slowT, 60); } } // mage 影縛爆: point-blank burst + brief slow
          else { p.atkCd = 28; p.atkT = 9; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 175 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 10, { stun: 18, hitstop: 6, unblock: true }); g.hitstop = Math.max(g.hitstop, 5); } // brute 震地 (moved here from skill 3)
        } else {
          p.atkCd = p.char === 1 ? 14 : 20; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
          if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: c.dmg, life: 60 });
          else p.atkBox = { t: 6, dmg: c.dmg, stun: 14, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set() };
        }
      }
      if (p.charging) { // 蓄力重擊 charged heavy: hold U to charge (slows you down), release to fire, full charge +45%
        if (inp.h) p.chargeT = Math.min(55, p.chargeT + 1);
        else { const mult = 1 + 0.45 * (p.chargeT / 55), ct = p.chargeT; p.charging = 0; p.chargeT = 0;
          if (p.atkCd <= 0) { p.atkCd = 32; p.atkT = 10;
            if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 8, vy: 0, grav: 0, owner: p.i, dmg: Math.round(c.dmg * 1.8 * mult), life: 60, heavy: 1, kind: "shadow" });
            else { p.mp = Math.min(100, p.mp + 2); p.atkBox = { t: 7, dmg: Math.round(c.dmg * 1.8 * mult), stun: 20, hs: 6 + Math.round(ct / 12), unb: false, yMode: 0, face: p.face, hit: new Set() }; }
            if (ct >= 50) { // 儲氣斬 FULL CHARGE: release a big elemental wave + screen shake + hitstop (feel first, numbers second)
              const wx = p.x + p.w / 2 + p.face * 26;
              if (p.char === 0) g.projs.push({ x: wx, y: p.y + 14, vx: p.face * 11, vy: 0, grav: 0, owner: p.i, dmg: 15, life: 65, heavy: 1, kind: "sword" });
              else if (p.char === 1) { for (const dv of [-1.2, 0, 1.2]) g.projs.push({ x: wx, y: p.y + 16, vx: p.face * 12, vy: dv, grav: 0, owner: p.i, dmg: 9, life: 50, heavy: 1, kind: "shuriken" }); }
              else if (p.char === 3) g.projs.push({ x: wx, y: p.y + p.h - 12, vx: p.face * 9.5, vy: 0, grav: 0, owner: p.i, dmg: 15, life: 75, heavy: 1, kind: "qi" });
              g.shakeT = 3; g.hitstop = Math.max(g.hitstop, 5); } } }
      }
      if (!threw && edge(p, inp, "h") && p.atkCd <= 0 && !p.charging) { p.charging = 1; p.chargeT = 0; p.cancelWin = 0; }
      if (edge(p, inp, "t")) { if (inp.d && p.onGround) skill3(g, p); else tech2(g, p); } // move 2; holding down turns it into skill 3 (two inputs max)
      if (edge(p, inp, "g")) { const t = tierOf(p.mp); if (t) signature(g, p, t.D, t.cost); } // one-press signature at whatever tier the gauge holds
      if (edge(p, inp, "s") && (p.atkCd <= 0 || p.cancelWin > 0)) { if (p.atkCd > 0) p.cancelWin = 0; let done = false;
        const fwdH = (inp.r && p.face > 0) || (inp.l && p.face < 0), bkH = (inp.l && p.face > 0) || (inp.r && p.face < 0);
        const tS = tierOf(p.mp);
        if (tS && (inp.d || fwdH)) done = signature(g, p, tS.D, tS.cost); // ↓+K or →+K: signature at the gauge's tier (1/3, 2/3 or full)
        else if (tS && bkH) done = signature2(g, p, tS.D, tS.cost); // ←+K: reverse signature
        else if (tS && motionDD(p)) done = signature(g, p, tS.D, tS.cost); // legacy motions still work
        else if (tS && motionSig(p, 1)) done = signature(g, p, tS.D, tS.cost);
        else if (tS && motionSig(p, -1)) done = signature2(g, p, tS.D, tS.cost);
        if (!done) special(g, p);
      }
    } else p.vx *= 0.5;
    p.prevIn = Object.assign({}, inp);
    p.vy += GRAV; if (p.vy > 16) p.vy = 16;
    p.x += p.vx; clampX(p);
    p.onGround = false; p.y += p.vy;
    if (p.alive && p.y > 680) { p.hp = 0; p.alive = false; checkEnd(g); } // fell into the pit after the terrain collapsed
    for (const pl of PLATS) if (PLATS.indexOf(pl) !== g.platGone && p.dropT <= 0 && p.vy >= 0 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4 && (pl.y !== FLOOR || !g.shrunk || (p.x + p.w / 2 >= 400 && p.x + p.w / 2 <= 2000))) { const feet = p.y + p.h; if (feet >= pl.y && feet - p.vy <= pl.y + 14) { p.y = pl.y - p.h; p.vy = 0; p.onGround = true; p.jumps = c.jumps; } }
    if (p.y > FLOOR + 200) p.y = FLOOR - p.h;
  }
  for (const p of g.players) if (p.atkBox) stepBox(g, p);
  for (const pr of g.projs) { pr.life--; pr.vy = (pr.vy || 0) + (pr.grav || 0);
    for (let ss = 0; ss < 2 && pr.life > 0; ss++) { pr.x += pr.vx / 2; pr.y += (pr.vy || 0) / 2; // sub-stepped: fast projectiles cannot tunnel through a player between ticks
    if (pr.kind !== "qi" && pr.life > 0) for (let pi = 1; pi < PLATS.length; pi++) { if (pi === g.platGone) continue; const pl = PLATS[pi]; if (pr.x > pl.x - 4 && pr.x < pl.x + pl.w + 4 && pr.y > pl.y - 8 && pr.y < pl.y + pl.h + 4) { pr.life = 0; break; } } // projectiles die on platforms (QA general); the ground wave rides the floor and is exempt
    for (const q of g.players) if (q.alive && q.i !== pr.owner && Math.abs(q.x + q.w / 2 - pr.x) < 30 && Math.abs(q.y + q.h / 2 - pr.y) < 36) { const att = g.players.find(x => x.i === pr.owner);
      if (pr.kind === "shuriken") hurt(g, att, q, pr.dmg, { stun: 8, hitstop: 3 }); // small stun: the assassin dashes in behind it
      else if (pr.kind === "shadow" && pr.plain) hurt(g, att, q, pr.dmg, { stun: 12, hitstop: 4 }); // 影波衝: the short one — no burst, no slow
      else if (pr.kind === "shadow") { hurt(g, att, q, pr.dmg, { stun: 14, hitstop: 6 }); // 暗影爆發: burst + slow around the impact point
        for (const r of g.players) if (r.alive && r.i !== pr.owner && Math.hypot((r.x + r.w / 2) - pr.x, (r.y + r.h / 2) - pr.y) < 95) { if (r !== q) hurt(g, att, r, 8, { stun: 10, hitstop: 3 }); r.slowT = Math.max(r.slowT, 150); } }
      else hurt(g, att, q, pr.dmg);
      pr.life = 0; } }
    if (pr.x < 0 || pr.x > W || pr.y > FLOOR + 60) pr.life = 0;
    if (pr.kind === "rock" && pr.y >= FLOOR - 6 && pr.vy > 0) pr.life = 0; // rock shatters on the ground
  }
  g.projs = g.projs.filter(p => p.life > 0);
  // ---- items: spawn every ~10 s (max 2 on field), pickup on touch ----
  if (!g.over) {
    if (g.itemT > 0) g.itemT--;
    if (g.itemT <= 0 && g.items.length < 2) {
      if (TEST_ITEMS) { g.items.push({ x: SPAWN[0] + 70, y: FLOOR - 26, k: ["heal", "atk", "haste", "bomb"][(g.itemsSpawned || 0) % 4] }); }
      else { let pli = 1 + Math.floor(Math.random() * (PLATS.length - 1)); if (pli === g.platGone) pli = 1; const pl = PLATS[pli]; const kinds = ["heal", "chi", "atk", "shield", "haste", "bomb"];
        g.items.push({ x: Math.round(pl.x + 20 + Math.random() * Math.max(10, pl.w - 66)), y: pl.y - 26, k: kinds[Math.floor(Math.random() * kinds.length)] }); }
      g.itemsSpawned = (g.itemsSpawned || 0) + 1; g.itemT = 600;
    }
    for (const p of g.players) { if (!p.alive) continue;
      for (let ii = g.items.length - 1; ii >= 0; ii--) { const it = g.items[ii];
        if (Math.abs(p.x + p.w / 2 - (it.x + 13)) < 30 && Math.abs(p.y + p.h / 2 - (it.y + 13)) < 40) {
          if (it.k === "heal") p.hp = Math.min(p.maxhp, p.hp + 30);
          else if (it.k === "chi") p.mp = Math.min(100, p.mp + 50);
          else if (it.k === "atk") p.buffAtk = 900; // burst 15 s
          else if (it.k === "shield") p.shield = 1;
          else if (it.k === "haste") p.haste = 600; // 10 s of +30% speed
          else if (it.k === "bomb") { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 150 && Math.abs(q.y - p.y) < 80) hurt(g, p, q, 12, { stun: 10 }); } // pickup = instant blast on everyone near
          g.items.splice(ii, 1);
        } }
    }
  }
}


function validInput(raw) { // anti-cheat: only the six known fields, each coerced to 0/1 — position/HP from clients are ignored entirely
  const o = blankIn(); if (!raw || typeof raw !== "object") return o;
  for (const k of ["l", "r", "j", "a", "s", "b", "h", "d", "t", "g", "v"]) o[k] = raw[k] ? 1 : 0; return o;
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
function roster(room) { return [...room.players.values()].sort((a, b) => a.seat - b.seat).map(m => ({ seat: m.seat, ch: (m.charChoice === undefined ? m.seat : m.charChoice), connected: !!m.sock, held: !!m.holdTimer })); }
function roomChannel(room) { return "room:" + room.id; }
function broadcast(room, m) { io.to(roomChannel(room)).emit(m.type, m); } // Socket.IO room broadcast (players + spectators)
function sendMember(member, m) { if (member.sock) member.sock.emit(m.type, m); }
function broadcastRoster(room) { broadcast(room, { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) }); }
function statePayload(room) {
  const g = room.game;
  return { type: "state", roomPhase: room.phase, timer: g ? g.timer : 0, winner: g ? g.winner : -1, over: room.phase === "over",
    projs: g ? g.projs.map(o => ({ x: Math.round(o.x), y: Math.round(o.y), o: o.owner, hv: o.heavy ? 1 : 0, k: o.kind || "fire", d: o.vx >= 0 ? 1 : -1 })) : [], sh: g && g.shrunk ? 1 : 0,
    pl: PLATS.map(pl => [pl.x, pl.y, pl.w]), pg: g ? g.platGone : -1, pgw: g ? g.platWarn : -1,
    items: g ? g.items : [], rd: g ? g.round : 1, wins: g ? g.wins : {}, koT: g ? g.roundEndT : 0, koW: g ? g.roundWinner : -1, koR: g ? g.roundReason : "",
    players: g ? g.players.map(p => ({ seat: p.i, ch: p.char, kd: p.kind, x: Math.round(p.x), y: Math.round(p.y), f: p.face, hp: Math.ceil(p.hp), maxhp: p.maxhp, mp: Math.floor(p.mp), al: p.alive, at: p.atkT > 0 ? 1 : 0, bl: p.block > 0 ? 1 : 0, dg: p.dodge > 0 ? 1 : 0, cb: p.combo, sh: p.shield ? 1 : 0, ba: Math.ceil((p.buffAtk || 0) / 60), hs: Math.ceil((p.haste || 0) / 60), og: p.onGround ? 1 : 0, st: p.stun, cg: p.charging ? Math.round(p.chargeT / 55 * 100) / 100 : 0, dr: p.dragonT > 0 ? 1 : 0, sl: p.slowT > 0 ? 1 : 0, sq: p.lastSeq || 0 })) : [], shk: g ? (g.shakeT > 0 ? 1 : 0) : 0 };
}
function startMatch(room, aiFill) {
  const seats = [...room.players.values()].sort((x, y) => x.seat - y.seat);
  const parts = seats.map(m => ({ seat: m.seat, kind: "human", char: (m.charChoice === undefined ? m.seat : m.charChoice) }));
  if (aiFill) for (let sIdx = 0; sIdx < 4; sIdx++) if (!parts.find(x => x.seat === sIdx)) parts.push({ seat: sIdx, kind: "ai", char: sIdx });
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
  if (req.url.startsWith("/assets/")) { const fn = path.basename(req.url.split("?")[0]); const ct = fn.endsWith(".webp") ? "image/webp" : fn.endsWith(".png") ? "image/png" : null;
    if (!ct) { res.writeHead(404); res.end("nope"); return; }
    fs.readFile(path.join(__dirname, "assets", fn), (err, data) => { if (err) { res.writeHead(404); res.end("nope"); return; } res.writeHead(200, { "Content-Type": ct, "Cache-Control": "public, max-age=86400" }); res.end(data); }); return; }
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
  socket.on("char", (msg) => {
    const room = rooms.get(socket.data.roomId || ""); if (!room || socket.data.spectator || room.phase !== "lobby") return;
    const member = room.players.get(socket.data.playerId || ""); if (!member || member.sock !== socket) return;
    const ch = Math.floor(Number(msg && msg.ch)); if (!(ch >= 0 && ch <= 3)) return;
    member.charChoice = ch; broadcastRoster(room);
  });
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
