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
  { name: "騎士", speed: 4.6, dmg: 10, hp: 125, jumps: 2, range: 52 },
  { name: "刺客", speed: 5.7, dmg: 6,  hp: 90,  jumps: 3, range: 46 },
  { name: "法師", speed: 4.3, dmg: 6,  hp: 85,  jumps: 2, range: 52 },
  { name: "蛮獸", speed: 3.8, dmg: 10, hp: 140, jumps: 2, range: 56, armor: 0.3 },
];
const PLATS = [ {x:0,y:FLOOR,w:W,h:70}, {x:180,y:368,w:368,h:16}, {x:976,y:368,w:448,h:16}, {x:1852,y:368,w:368,h:16}, {x:470,y:292,w:360,h:16}, {x:1570,y:292,w:360,h:16}, {x:760,y:232,w:200,h:16}, {x:1440,y:232,w:200,h:16}, {x:990,y:232,w:420,h:16} ];
const SPAWN = [250, 800, 1550, 2100];
const CRUMBLE_IDX = 4; // the mid-left tier-2 platform gives way late in the round
// ---- runes + skill loadout (BOSS spec 2026-12-25): server-authoritative, chosen in the loadout phase ----
const RUNE_TREES = { conqueror: "precision", electrocute: "domination", comet: "sorcery", grasp: "resolve" };
const MINOR_TREE = { lethal_tempo: "precision", pierce: "precision", windwalk: "precision", shadowstep: "domination", relentless: "domination", bloodtaste: "domination", slowburn: "sorcery", manaflow: "sorcery", phase: "sorcery", laststand: "resolve", lowguard: "resolve", regen: "resolve" };
const SKILL_POOLS = [
  { t2: ["whirlwind", "rising_slash", "shield_charge", "dash_slash"], s3: ["charge_slash", "holy_slash", "counter_stance", "skyfall"], pj: ["sword", "great_wave", "light_spear", "return_sword"] },
  { t2: ["shadow_clone", "smoke_bomb", "chain_kick", "snake_trap"], s3: ["backstab", "shadow_prison", "poison_blade", "crow_dive"], pj: ["shuriken", "kunai_rain", "poison_dart", "blast_kunai", "shadow_wave"] },
  { t2: ["frost_ring", "fire_wall", "teleport", "frost_mist"], s3: ["meteor", "frost_prison", "thunder_storm", "volt_pierce"], pj: ["shadow", "ice_shard", "fireball", "seeker"] },
  { t2: ["roar", "hammer_spin", "stomp", "grab_slam"], s3: ["roar_charge", "berserk", "mountain_slam", "vortex"], pj: ["qi", "rock", "shockwave", "sky_rocks"] },
];
const DEF_RUNES = [
  { k: "conqueror", m: ["lethal_tempo", "pierce", "bloodtaste"] },
  { k: "electrocute", m: ["relentless", "shadowstep", "manaflow"] },
  { k: "comet", m: ["manaflow", "slowburn", "shadowstep"] },
  { k: "grasp", m: ["lowguard", "laststand", "pierce"] },
];
function defSkills(ch) { const P = SKILL_POOLS[ch]; return { t2: P.t2[0], s3: P.s3[0], pj: P.pj[0] }; }
function validRunes(r) { if (!r || !RUNE_TREES[r.k] || !Array.isArray(r.m) || r.m.length !== 3 || new Set(r.m).size !== 3) return false; const t = RUNE_TREES[r.k]; let inT = 0; for (const id of r.m) { if (!MINOR_TREE[id]) return false; if (MINOR_TREE[id] === t) inT++; } return inT === 2; }
function validSkills(ch, s) { if (!s) return false; const P = SKILL_POOLS[ch]; return P.t2.includes(s.t2) && P.s3.includes(s.s3) && P.pj.includes(s.pj); }
function applyPicks(pl, runes, skills) { pl.loadout = skills || defSkills(pl.char); const r = runes || DEF_RUNES[pl.char]; pl.runes = r; pl.rk = r.k; pl.minors = r.m.slice(); }
const blankIn = () => ({ l:0, r:0, j:0, a:0, s:0, b:0, h:0, d:0, t:0, g:0, v:0 });

function mkPlayer(seat, kind, char) {
  const ci = (char === undefined ? seat : char), c = CHARS[ci];
  return { i: seat, char: ci, kind, x: SPAWN[seat], y: FLOOR - 46, w: 34, h: 46, vx: 0, vy: 0,
    face: seat < 2 ? 1 : -1, hp: c.hp, maxhp: c.hp, mp: 0, alive: true, onGround: false, jumps: c.jumps,
    stun: 0, atkCd: 0, atkT: 0, combo: 0, comboT: 0, block: 0, dodge: 0, hitFlash: 0, buffAtk: 0, shield: 0, hist: [], cancelWin: 0, techCd: 0, skillCd: 0, slowT: 0, dragonT: 0, armT: 0, haste: 0,
    diveT: 0, diveHit: null, grabT: 0, grabTarget: -1, grabbedBy: -1, vortexT: 0, skyPend: 0, chainStage: 0, chainWin: 0, rollT: 0, fBox: null, pressPend: 0, bufT: 0, bufD: 0, frz: null,
    loadout: null, runes: null, rk: "", minors: [], conq: 0, conqT: 0, elec: {}, cometCd: 0, graspT: 0, shield1: 0, invisT: 0, counterT: 0, poisonNext: 0, poisonNextT: 0, poisonSrc: -1, poisonT: 0, poisonTick: 0, berserkT: 0, slamPend: 0, rf: "", rfT: 0, phaseT: 0, windT: 0, atkBox: null, stunGrace: 0, dodgeDir: 1, dropT: 0, chargeT: 0, charging: 0, tapL: -99, tapR: -99, dHold: 0, prevIn: blankIn() };
}
function clampX(p) { p.x = Math.max(0, Math.min(W - p.w, p.x)); }
function createGame(participants) {
  return { players: participants.map(pt => { const pl = mkPlayer(pt.seat, pt.kind, pt.char); applyPicks(pl, pt.runes, pt.skills); return pl; }), projs: [], meteors: [], zones: [], items: [], itemT: 240, timer: process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60, hitstop: 0, winner: -1, over: false, round: 1, wins: {}, shrunk: false, tick: 0, roundTicks: process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60, roundEndT: 0, roundWinner: -1, roundReason: "", pendingEnd: null, shakeT: 0, platGone: -1, platWarn: -1 };
}
const TEST_ITEMS = process.env.AC_TEST_ITEMS === "1"; // test hook: deterministic item spawns (never set in production)
function hurt(g, att, def, dmg, opts) {
  opts = opts || {}; if (!def.alive || def.dodge > 0) return;
  if (def.shield > 0) { def.shield = 0; def.hitFlash = 6; g.hitstop = Math.max(g.hitstop, 3); return; } // shield eats one hit entirely
  let d = (att && att.buffAtk > 0) ? Math.round(dmg * 1.35) : dmg; // burst mode: +35% damage
  if (att && att.combo >= 3) d = Math.round(d * 1.15); // combo bonus: 3+ chain hits hurt more (Street-Fighter feel)
  if (def.block > 0 && !opts.unblock) { d = Math.round(d * 0.2); def.mp = Math.min(100, def.mp + 4); }
  else if (!opts.runeFx) def.mp = Math.min(100, def.mp + 2); // 受擊都加少少氣 (BOSS energy gradient: hit +8 > whiff +2 = taken-hit +2, block +4)
  if (CHARS[def.char].armor) d = Math.round(d * (1 - CHARS[def.char].armor));
  if (def.armT > 0) d = Math.round(d * 0.5); // super-armour window (brute charges): half damage, no interrupt
  // ---- rune modifiers (hurt() is the single damage choke point) ----
  if (att && att.minors && att.minors.length) {
    if (att.rk === "conqueror" && att.conq > 0) d = Math.round(d * (1 + 0.03 * att.conq));
    if (att.berserkT > 0) d = Math.round(d * 1.3);
    if (att.minors.includes("pierce") && CHARS[def.char].hp >= 120) d = Math.round(d * 1.12); // 破甲鋒: anti-tank
    if (att.minors.includes("slowburn") && def.slowT > 0) d = Math.round(d * 1.08);
  }
  if (def.minors && def.minors.length) {
    if (opts.proj && def.minors.includes("shadowstep")) d = Math.round(d * 0.82); // 影步: anti-projectile
    if (def.minors.includes("lowguard") && def.hp < CHARS[def.char].hp * 0.35) d = Math.round(d * 0.88);
  }
  if (def.berserkT > 0) d = Math.round(d * 1.15); // 狂暴's price
  if (att && att.rk === "grasp" && opts.melee && att.graspT >= 240 && att !== def) { d += 8; att.graspT = 0; att.hp = Math.min(CHARS[att.char].hp, att.hp + 6); att.rf = "grasp"; att.rfT = 30; } // 不滅之握
  if (def.counterT > 0 && !opts.proj && att && att !== def) { def.counterT = 0; def.rf = "counter_stance"; def.rfT = 30; hurt(g, def, att, 13, { stun: 14, hitstop: 5, runeFx: 1 }); return; } // 反擊架勢: negate + counter
  if (d >= def.hp && def.minors && def.minors.includes("laststand") && !def.shield1) { def.shield1 = 1; d = Math.max(0, def.hp - 1); def.rf = "laststand"; def.rfT = 40; } // 不滅之盾: survive lethal once per round
  def.hp -= d; def.hitFlash = 6; def.atkBox = null; def.atkT = 0; def.cancelWin = 0; def.charging = 0; def.chargeT = 0; def.chainStage = 0; def.chainWin = 0; // 硬直 hitstun: getting hit interrupts your own attack outright
  if (process.env.AC_DEBUG_DMG === "1" && att && att.kind === "ai" && def.kind === "human" && d >= 8) console.log(`[DMGDBG] base=${dmg} final=${d} attSeat=${att.i} attChar=${att.char} attMp=${Math.round(att.mp)} buff=${att.buffAtk > 0 ? 1 : 0} combo=${att.combo} chain=${att.chainStage} opts=${Object.keys(opts).join(",")}`);
  if (!opts.noStun && (def.stunGrace <= 0 || opts.unblock)) def.stun = Math.max(def.stun, opts.stun || 12);
  if (opts.launch && def.alive && !(def.block > 0 && !opts.unblock)) { def.vy = -11.5; def.onGround = false; } // 星龍拳 launch: straight UP into a juggle — vertical only, x never moves (zero-knockback rule kept); a blocked fist does not launch
  // *** NO KNOCKBACK — hits never move the victim (the game's core rule) ***
  att.mp = Math.min(100, att.mp + (opts.mpGain || 8)); att.combo++; att.comboT = 50; att.cancelWin = 40; // cancel window: a connected hit can chain straight into the next move
  g.hitstop = Math.max(g.hitstop, (opts.hitstop || 4) * (process.env.AC_TEST_HITSTOP_X10 === "1" ? 10 : 1)); // AC_TEST_HITSTOP_X10: test-only freeze stretcher (B-1 suite); never set in production
  // ---- rune on-hit triggers (runeFx hits — electrocute bonus, counters, poison ticks — never chain further) ----
  if (!opts.runeFx && att.minors && d > 0) {
    if (att.rk === "conqueror") { att.conq = Math.min(6, att.conq + 1); att.conqT = 180; if (att.conq >= 6) att.hp = Math.min(CHARS[att.char].hp, att.hp + 2); }
    if (att.rk === "electrocute" && def.alive) { const e = att.elec[def.i] || (att.elec[def.i] = { n: 0, t: 0, cd: 0 });
      if (e.cd <= 0) { if (e.t <= 0) e.n = 0; e.n++; e.t = 150;
        if (e.n >= 3) { e.n = 0; e.cd = 1200; att.rf = "electrocute"; att.rfT = 30; hurt(g, att, def, 12, { stun: 8, hitstop: 5, runeFx: 1 }); } } }
    if (att.minors.includes("bloodtaste") && d >= 8) att.hp = Math.min(CHARS[att.char].hp, att.hp + Math.min(3, Math.max(1, Math.round(d * 0.06))));
    if (opts.proj && att.minors.includes("manaflow")) att.mp = Math.min(100, att.mp + 4);
    if (opts.proj && att.rk === "comet" && att.cometCd <= 0 && def.alive) { g.meteors.push({ x: def.x + def.w / 2, y: def.y + def.h / 2, t: 30, owner: att.i, dmg: 8, r: 70 }); att.cometCd = 480; att.rf = "comet"; att.rfT = 30; }
    if (opts.melee && att.poisonNext) { att.poisonNext = 0; def.poisonSrc = att.i; def.poisonT = 240; def.poisonTick = 0; }
  }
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
function chainAdvance(p, tag) { // 連段 branches advance ONLY on hits that dealt damage: starter(0) -> stage 1, stage-2 move(1) -> stage 2, finisher(2) -> chain spent
  if (tag === 0) { p.chainStage = 1; p.chainWin = 26; } else if (tag === 1) { p.chainStage = 2; p.chainWin = 26; } else if (tag === 2) { p.chainStage = 0; p.chainWin = 0; } }
function stepBox(g, p) { // an attack's hitbox lives for a few ticks (active frames) — moving opponents walk into it, like a real fighter
  const b = p.atkBox; if (!b) return; b.t--;
  if (b.t < 0) { p.atkBox = null; return; }
  const c = CHARS[p.char];
  for (const q of g.players) { if (q === p || !q.alive || b.hit.has(q.i)) continue;
    const rng = b.reach || c.range; const inX = b.face > 0 ? (q.x + q.w > p.x + p.w - 6 && q.x < p.x + p.w + rng + 16) : (q.x < p.x + 6 && q.x + q.w > p.x - rng - 16);
    const dyC = (q.y + q.h / 2) - (p.y + p.h / 2);
    const inY = b.yMode === 1 ? (dyC < 40 && dyC > -115) : b.yMode === 2 ? (dyC > -40 && dyC < 115) : Math.abs(dyC) < 62;
    if (inX && inY) { b.hit.add(q.i); const hpB = q.hp; hurt(g, p, q, b.dmg, { stun: b.stun, hitstop: b.hs, unblock: b.unb, launch: b.launch, melee: 1 }); if (b.chain !== undefined && q.hp < hpB) chainAdvance(p, b.chain); if (b.poison) { q.poisonSrc = p.i; q.poisonT = 180; q.poisonTick = 0; } if (b.slow) q.slowT = Math.max(q.slowT, b.slow); }
  }
}
function faceNearest(g, p) { let best = null, bd = 1e9; for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x); if (d < bd) { bd = d; best = q; } } if (best) p.face = best.x > p.x ? 1 : -1; }
function special(g, p) { // 特殊技 (K): the projectile comes from the player's LOADOUT pick (3 per character)
  const c = CHARS[p.char], ult = p.mp >= 100 && !(p.kind === "ai" && !AI_DIFF[AI_LEVEL].sigOK); // sparring NPCs (weak/mid) never fire the full-gauge ult version — same sigOK gate as signatures (probe evidence: a 100-MP shuriken fan dealt 13x3 to an idle human)
  if (p.mp < 17) return; faceNearest(g, p); p.mp -= ult ? 100 : 17; const D = ult ? 2 : 1; p.atkT = 8;
  if (p.minors.includes("phase")) p.phaseT = 120;
  const ox = p.x + p.w / 2 + p.face * 24, oy = p.y + 16, pj = p.loadout ? p.loadout.pj : defSkills(p.char).pj;
  if (p.char === 0) {
    if (pj === "return_sword") g.projs.push({ x: ox, y: oy, vx: p.face * 11, vy: 0, grav: 0, owner: p.i, dmg: Math.round(7 * D), life: 220, kind: "sword", pierce: 1, ret: 1, leg: 0, sx: ox, hitSet: new Set() });
    else if (pj === "great_wave") g.projs.push({ x: ox, y: oy, vx: p.face * 9.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(13 * D), life: 58, heavy: 1, kind: "sword" });
    else if (pj === "light_spear") g.projs.push({ x: ox, y: oy, vx: p.face * 17, vy: 0, grav: 0, owner: p.i, dmg: Math.round(8 * D), life: 38, kind: "spear", pierce: 1 });
    else { g.projs.push({ x: ox, y: oy, vx: p.face * 12, vy: 0, grav: 0, owner: p.i, dmg: Math.round(10 * D), life: 62, kind: "sword" });
      if (ult) { g.projs.push({ x: ox, y: oy - 14, vx: p.face * 12, vy: -1.1, grav: 0, owner: p.i, dmg: 14, life: 62, kind: "sword" }); g.projs.push({ x: ox, y: oy + 22, vx: p.face * 12, vy: 1.1, grav: 0, owner: p.i, dmg: 14, life: 62, kind: "sword" }); } }
  } else if (p.char === 1) {
    if (pj === "blast_kunai") g.projs.push({ x: ox, y: oy, vx: p.face * 9, vy: -1.5, grav: 0.18, owner: p.i, dmg: 0, life: 400, kind: "kunai", blast: 1, pierce: 1, hitSet: new Set() });
    else if (pj === "shadow_wave") g.projs.push({ x: ox, y: oy, vx: p.face * 7.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(10 * D), life: 80, heavy: 1, kind: "shadow", plain: 1 }); // 影波動: the assassin's slow, heavy wave (Hadouken-style, BOSS wave spec)
    else if (pj === "kunai_rain") { for (let i = 0; i < 5; i++) g.projs.push({ x: ox, y: oy - 6, vx: p.face * (9 + i * 0.9), vy: -3.4 + i * 1.3, grav: 0.22, owner: p.i, dmg: Math.round(4 * D), life: 64, kind: "kunai" }); }
    else if (pj === "poison_dart") g.projs.push({ x: ox, y: oy, vx: p.face * 12.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(5 * D), life: 52, kind: "dart", poison: 1 });
    else for (const dv of [-1.6, 0, 1.6]) g.projs.push({ x: ox, y: oy, vx: p.face * 13, vy: dv, grav: 0, owner: p.i, dmg: Math.round(5 * D) + (ult ? 3 : 0), life: 46, kind: "shuriken" });
  } else if (p.char === 2) {
    if (pj === "seeker") g.projs.push({ x: ox, y: oy, vx: p.face * 3.4, vy: -1.4, grav: 0, owner: p.i, dmg: Math.round(9 * D), life: 175, kind: "seeker" });
    else if (pj === "ice_shard") g.projs.push({ x: ox, y: oy, vx: p.face * 13, vy: 0, grav: 0, owner: p.i, dmg: Math.round(8 * D), life: 46, kind: "ice" });
    else if (pj === "fireball") g.projs.push({ x: ox, y: oy, vx: p.face * 9, vy: 0, grav: 0, owner: p.i, dmg: Math.round(10 * D), life: 56, heavy: 1, kind: "fire", burst: 62 });
    else g.projs.push({ x: ox, y: oy + 2, vx: p.face * 6, vy: 0, grav: 0, owner: p.i, dmg: Math.round(10 * D), life: 100, heavy: 1, kind: "shadow" });
  } else {
    if (pj === "sky_rocks") { for (const m of [1.0, 2.6, 4.2]) g.projs.push({ x: ox, y: oy - 10, vx: p.face * m, vy: -11.5, grav: 0.34, owner: p.i, dmg: Math.round(4 * D), life: 130, heavy: 0, kind: "rock", sky: 1 }); }
    else if (pj === "rock") g.projs.push({ x: ox, y: oy - 8, vx: p.face * 8, vy: -6, grav: 0.3, owner: p.i, dmg: Math.round(12 * D), life: 90, heavy: 1, kind: "rock" });
    else if (pj === "shockwave") g.projs.push({ x: ox, y: oy + 4, vx: p.face * 12.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(9 * D), life: 44, kind: "shock", pierce: 1 });
    else g.projs.push({ x: ox, y: p.y + p.h - 12, vx: p.face * 8.5, vy: 0, grav: 0, owner: p.i, dmg: Math.round(13 * D), life: 70, heavy: 1, kind: "qi" });
  }
}
function checkEnd(g) { // a KO ends the ROUND, not the match (first to 2 round wins)
  const alive = g.players.filter(p => p.alive);
  if (alive.length <= 1 && !g.over && !g.pendingEnd && g.roundEndT <= 0) g.pendingEnd = { winner: alive.length ? alive[0].i : -1, reason: "ko" };
}
function resetRound(g) {
  const kinds = {}; for (const p of g.players) kinds[p.i] = { kind: p.kind, char: p.char, runes: p.runes, loadout: p.loadout };
  g.players = g.players.map(p => { const pl = mkPlayer(p.i, kinds[p.i].kind, kinds[p.i].char); applyPicks(pl, kinds[p.i].runes, kinds[p.i].loadout); return pl; });
  g.projs = []; g.meteors = []; g.zones = []; g.items = []; g.itemT = 240; g.timer = process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60; g.round++; g.roundWinner = -1; g.roundReason = ""; g.shrunk = false; g.platGone = -1; g.platWarn = -1; g.roundTicks = process.env.AC_TEST_FAST === "1" ? 300 : 99 * 60;
}
const AI_DIFF = {
  // NPC difficulty table (BOSS order 2026-12-26, design: npc-gentle-design.md). NPCs are
  // sparring partners first: the default level is "weak" so BOSS can practise moves on
  // them. strong ≈ the original 2026-12-26 brain. No UI yet — the level comes from
  // AI_LEVEL / env AC_AI_LEVEL (tests use the env); a future lobby picker only needs
  // to feed AI_LEVEL. will = chance an off-cooldown attack actually fires (hes =
  // hesitation ticks before it re-rolls); pause/retreat = sparring etiquette after a
  // landed hit; hoverPad/backOff/mercy are weak-only partner behaviours.
  weak:   { think: [28, 44], aCd: [40, 64], hCd: [60, 95], sCd: [140, 220], tCd: [110, 169], jCd: 16, will: 0.30, hes: [26, 44], pause: [34, 56], retreat: [24, 44], hoverPad: 40, hoverMul: null, backOff: true, blkMul: 0.5, blockT: [10, 16], jumpInP: 0, hopP: 0, mageTechP: 0, techOK: false, mercy: true, sigOK: false },
  mid:    { think: [18, 26], aCd: [24, 38], hCd: [36, 54], sCd: [85, 130], tCd: [200, 300], jCd: 10, will: 0.55, hes: [10, 18], pause: [20, 34], retreat: [14, 24], hoverPad: null, hoverMul: 1.0, backOff: false, blkMul: 0.8, blockT: [12, 20], jumpInP: 0.025, hopP: 0.025, mageTechP: 0.02, techOK: true, mercy: false, sigOK: false },
  strong: { think: [10, 15], aCd: [13, 21], hCd: [20, 31], sCd: [55, 94], tCd: [110, 169], jCd: 7, will: 1, hes: [0, 0], pause: [0, 0], retreat: [0, 0], hoverPad: null, hoverMul: 0.85, backOff: false, blkMul: 1, blockT: [14, 25], jumpInP: 0.05, hopP: 0.05, mageTechP: 0.05, techOK: true, mercy: false, sigOK: true }
};
const AI_LEVEL = AI_DIFF[process.env.AC_AI_LEVEL] ? process.env.AC_AI_LEVEL : "weak";
function aiInput(g, p) {
  // NPC brain (BOSS order 2026-12-26): rule-based game AI driven by the AI_DIFF table
  // (default weak = sparring partner). Thinks in cycles, pulses inputs like a human
  // (edges, cadence gaps), plays to its character: knight steady + blocks, assassin
  // jump-ins + flanks, mage kites + casts, brute charges + heavies. Retreats when hurt,
  // drops/jumps toward off-level targets, steers back to the stage when airborne off
  // the edge, and jumps if it gets stuck. On weak it also holds back (no tech2, no
  // assassin jump-in / hop-behind, no mage point-blank tech) and follows sparring
  // etiquette: pauses after landing a hit instead of chain-beating a partner, backs
  // off after a short exchange, never swarms a human with teammates, and merely
  // observes (with an occasional probe) a human who stands still trying out moves.
  // Signatures were never used by the AI (no motion inputs) and stay that way.
  const D = AI_DIFF[AI_LEVEL];
  const rr = r => r[0] + Math.floor(Math.random() * (r[1] - r[0] + 1));
  const inp = blankIn(); if (!p.alive) return inp;
  if (p.grabbedBy >= 0) return inp;
  const A = p.ai || (p.ai = { think: 0, mode: "chase", blockT: 0, fleeT: 0, aCd: 0, sCd: 30, tCd: 60, hCd: 0, jCd: 0, lastX: p.x, stuckT: 0, wantMove: 0, lastHp: p.hp, hurtWin: 0, pauseT: 0, retreatT: 0, hits: 0, hitGoal: 2 + Math.floor(Math.random() * 2), tgtSeat: -1, tgtAnchorX: p.x, tgtIdleT: 0, lastTgtHp: -1, obsT: 0, probeT: 0, stillX: p.x, tgtStillT: 0 });
  if (p.hp < A.lastHp) { A.hurtWin = Math.min(4, A.hurtWin + 1); A.lastHp = p.hp; }
  if (A.jCd > 0) A.jCd--;
  if (A.pauseT <= 0) for (const k of ["aCd", "sCd", "tCd", "hCd"]) if (A[k] > 0) A[k]--; // attack cooldowns hold during the post-hit pause, so a pause is a real gap
  let best = null, bd = 1e9;
  for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x) + Math.abs(q.y - p.y) * 0.6; if (d < bd) { bd = d; best = q; } }
  if (!best) return inp;
  const c = CHARS[p.char], dx = best.x - p.x, adx = Math.abs(dx), dy = best.y - p.y, dir = dx < 0 ? -1 : 1, hpF = p.hp / c.hp;
  // sparring tracking on the current target: a HP drop while I am in striking distance
  // counts as my landed hit -> pause, and back off after a short exchange (hitGoal hits).
  // Also watch whether a human target is standing still trying moves (mercy, weak only).
  if (best.i !== A.tgtSeat) { A.tgtSeat = best.i; A.tgtAnchorX = best.x; A.tgtIdleT = 0; A.lastTgtHp = best.hp; A.stillX = best.x; A.tgtStillT = 0; }
  else {
    if (Math.abs(best.x - A.stillX) >= 10) { A.stillX = best.x; A.tgtStillT = 0; } else A.tgtStillT++; // movement-only stillness (attacks don't reset it): the no-shooting-a-still-partner rule below keys off this
    if (A.lastTgtHp >= 0 && best.hp < A.lastTgtHp && adx <= c.range + 110 && A.pauseT <= 0 && A.retreatT <= 0) {
      A.pauseT = rr(D.pause);
      if (A.pauseT > 0 && ++A.hits >= A.hitGoal) { A.retreatT = rr(D.retreat); A.hits = 0; A.hitGoal = 2 + Math.floor(Math.random() * 2); }
    }
    A.lastTgtHp = best.hp;
    if (best.kind === "human") {
      if (Math.abs(best.x - A.tgtAnchorX) >= 10 || best.atkT > 0) { A.tgtIdleT = 0; A.tgtAnchorX = best.x; }
      else A.tgtIdleT++;
    } else A.tgtIdleT = 0;
  }
  const move = d => { if (d < 0) inp.l = 1; else if (d > 0) inp.r = 1; A.wantMove = 1; };
  const will = () => Math.random() < D.will;
  const pressJ = () => { if (A.jCd <= 0) { inp.j = 1; A.jCd = D.jCd; } };
  const pressA = () => { if (A.aCd <= 0) { if (!will()) { A.aCd = rr(D.hes); return; } inp.a = 1; A.aCd = rr(D.aCd); } };
  const pressH = () => { if (A.hCd <= 0) { if (!will()) { A.hCd = rr(D.hes); return; } inp.h = 1; A.hCd = rr(D.hCd); } };
  const pressS = () => { if (A.sCd <= 0) { if (D.mercy && best.kind === "human" && A.tgtStillT >= 60) return; // sparring: never shoot a partner who is standing still — a stationary target eats a whole projectile fan (probe evidence: 15 hits / 75 dmg in 26 s); casts resume the moment they move
    if (!will()) { A.sCd = rr(D.hes); return; } inp.s = 1; A.sCd = rr(D.sCd); } };
  const pressT = () => { if (!D.techOK) return; if (A.tCd <= 0) { if (!will()) { A.tCd = rr(D.hes); return; } inp.t = 1; A.tCd = rr(D.tCd); } };
  // recovery: airborne beyond the stage footprint -> steer home, jump while falling
  if (!p.onGround && (p.x + p.w < 10 || p.x > W - 10 || (p.y > FLOOR - 30 && (p.x < 40 || p.x > W - 40 - p.w)))) {
    if (p.x < W / 2) inp.r = 1; else inp.l = 1;
    if (p.vy > 2.5) pressJ();
    return inp;
  }
  if (p.stun > 0) return inp;
  // think cycle
  if (--A.think <= 0) {
    A.think = rr(D.think);
    if (A.mode !== "flee" && p.char !== 3 && (hpF < (p.char === 1 ? 0.35 : 0.28) || A.hurtWin >= 3)) { A.mode = "flee"; A.fleeT = 42 + Math.floor(Math.random() * 30); }
    A.hurtWin = Math.max(0, A.hurtWin - 1);
    const blkP = (p.char === 0 ? 0.5 : p.char === 3 ? 0.18 : 0.35) * D.blkMul;
    if (adx < 150 && Math.abs(dy) < 70 && best.atkT > 0 && Math.random() < blkP) A.blockT = rr(D.blockT);
  }
  if (A.blockT > 0) { A.blockT--; if (p.onGround) { inp.b = 1; return inp; } }
  if (A.mode === "flee") {
    if (A.fleeT > 0) A.fleeT--; else A.mode = "chase";
    move(-dir); if (Math.random() < 0.02) pressJ(); if (p.onGround && Math.random() < 0.3) inp.b = 1;
    return inp;
  }
  // sparring etiquette: pause after a landed hit, then back off after a short exchange
  if (A.pauseT > 0) { A.pauseT--; return inp; }
  if (A.retreatT > 0) { A.retreatT--; move(-dir); return inp; }
  if (D.mercy && best.kind === "human") {
    // pile-on guard: a teammate is already engaging this human up close -> wait outside
    let engD = 1e9;
    for (const q of g.players) if (q !== p && q.kind === "ai" && q.alive && q.ai && q.ai.tgtSeat === best.i) engD = Math.min(engD, Math.abs(q.x - best.x));
    if (engD < 160 && engD < adx) { if (adx < 260) move(-dir); return inp; }
    if (A.tgtIdleT >= 240) { // observe mode: hold ~220px, probe once in a while, never swarm
      if (A.probeT > 0) {
        A.probeT--;
        move(dir);
        if (p.char !== 2 && adx <= c.range * 0.9 + 6 && Math.abs(dy) < 56) { pressA(); if (A.aCd > 0) A.probeT = 0; }
        return inp;
      }
      if (adx > 245) move(dir); else if (adx < 195) move(-dir);
      if (A.obsT > 0) A.obsT--;
      else { A.obsT = 150 + Math.floor(Math.random() * 91); if (p.char === 2 && adx >= 170) pressS(); else if (p.char !== 2) A.probeT = 100; }
      return inp;
    }
  }
  // vertical: chase across levels instead of standing under/over the target
  if (dy < -60) { move(dir); if (adx < 130) pressJ(); }
  else if (dy > 60) { move(dir); if (adx < 70 && p.onGround) inp.d = 1; }
  // stuck guard: wants to move but x is not changing -> hop
  if (A.wantMove && Math.abs(p.x - A.lastX) < 2) { if (++A.stuckT > 75) { pressJ(); A.stuckT = 0; } } else A.stuckT = 0;
  A.lastX = p.x; A.wantMove = 0;
  if (p.char === 2) { // mage: kite at range, cast, melee only as a last resort
    if (adx < 240) { move(-dir); if (adx < 120 && Math.random() < D.mageTechP) pressT(); }
    else if (adx > 420) move(dir);
    if (adx >= 200 && Math.abs(dy) < 90) pressS();
    if (adx <= c.range + 12 && Math.abs(dy) < 50) pressA();
  } else {
    const want = D.hoverPad != null ? c.range + D.hoverPad : c.range * D.hoverMul;
    if (adx > want) {
      move(dir);
      if (p.char === 1 && adx < 320 && Math.abs(dy) < 60) pressS(); // assassin: shuriken while closing
      if (p.char === 1 && adx > 150 && adx < 270 && Math.random() < D.jumpInP) pressJ(); // assassin jump-in
    } else if (Math.abs(dy) < 56) {
      const atkReady = p.char === 3 ? (A.aCd <= 0 || A.hCd <= 0) : A.aCd <= 0;
      if (adx <= c.range * 0.9 + 6 && atkReady) {
        if (p.char === 3) { if (Math.random() < 0.45) pressH(); else pressA(); }
        else pressA();
        if (D.techOK && p.mp >= 20 && Math.random() < 0.05) pressT();
        if (p.char === 1 && Math.random() < D.hopP) { pressJ(); move(-dir); } // assassin hop-behind
      }
      else if (adx > c.range * 0.9 + 6 && atkReady) move(dir); // step in only when a strike is ready — no body pressure while recovering
      else if (D.backOff) move(-dir); // weak: drift back out to hover distance while on cooldown / hesitating
    }
  }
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
  if (process.env.AC_DEBUG_DMG === "1") console.log(`[SIGDBG] signature char=${p.char} kind=${p.kind} D=${D} mp=${Math.round(p.mp)}`);
  faceNearest(g, p); p.mp -= cost; if (p.minors.includes("phase")) p.phaseT = 120;
  if (p.char === 0) { g.projs.push({ x: p.x + p.w / 2 + p.face * 24, y: p.y + 16, vx: p.face * 10, owner: p.i, dmg: Math.round(17 * D), life: 70, heavy: 1 }); }
  else if (p.char === 1) { const from = p.x; p.x += p.face * (D > 1.2 ? 380 : 300); clampX(p); for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) hurt(g, p, q, Math.round(16 * D), { stun: 16 }); }
  else if (p.char === 2) { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < (D > 1.2 ? 200 : 150)) hurt(g, p, q, Math.round(12 * D), { stun: 15, hitstop: 8 }); g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: 5, life: 60 }); }
  else { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < (D > 1 ? 260 : 200) && Math.abs(q.y - p.y) < 70) hurt(g, p, q, Math.round(14 * D), { stun: 18, hitstop: 8 }); }
  p.atkT = 10; return true;
}
function signature2(g, p, D, cost) { // 逆波動必殺 (down,back,special): the other signature
  if (process.env.AC_DEBUG_DMG === "1") console.log(`[SIGDBG] signature2 char=${p.char} kind=${p.kind} D=${D} mp=${Math.round(p.mp)}`);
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
function tech2(g, p) { // 招式2 (I): the move comes from the player's LOADOUT pick (3 per character)
  if (p.techCd > 0) return;
  const cost = p.char === 2 ? 12 : 17;
  if (p.mp < cost) return;
  p.mp -= cost; p.techCd = 45; p.atkT = 8; faceNearest(g, p);
  const t2 = p.loadout ? p.loadout.t2 : defSkills(p.char).t2;
  if (p.char === 0) {
    if (t2 === "rising_slash") { p.vy = -11.5; p.onGround = false; p.atkBox = { t: 8, dmg: 11, stun: 14, hs: 5, unb: false, yMode: 1, face: p.face, hit: new Set() }; }
    else if (t2 === "shield_charge") { p.x += p.face * 120; clampX(p); p.shield = 1; p.dodge = Math.max(p.dodge, 3); p.atkBox = { t: 6, dmg: 9, stun: 14, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set() }; }
    else if (t2 === "dash_slash") { p.x += p.face * 70; clampX(p); p.techCd = 26; p.atkBox = { t: 5, dmg: 6, stun: 10, hs: 3, unb: false, yMode: 0, face: p.face, hit: new Set() }; } // 疾步斬: fastest in the slot, the combo linker
    else for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 82 && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 12, { stun: 14 }); // whirlwind
  } else if (p.char === 1) {
    if (t2 === "snake_trap") { g.zones.push({ x: p.x + p.w / 2, y: p.y + p.h, owner: p.i, t: 300, tick: 0, kind: "trap" }); p.dodge = Math.max(p.dodge, 4); } // 蛇牙陷阱: a poison trap at her feet, 5 s
    else if (t2 === "smoke_bomb") { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 125) q.slowT = Math.max(q.slowT, 110); p.dodge = Math.max(p.dodge, 6); }
    else if (t2 === "chain_kick") { for (let s = 0; s < 3; s++) { p.x += p.face * 34; clampX(p); for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > p.x && q.x < p.x + p.w + 44) || (p.face < 0 && q.x < p.x + p.w && q.x + q.w > p.x - 44)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 5, { stun: 8, hitstop: 2 }); } }
    else { p.x += p.face * 130; clampX(p); p.dodge = Math.max(p.dodge, 4); p.invisT = 45; } // shadow_clone: dash + brief invisibility
  } else if (p.char === 2) {
    if (t2 === "fire_wall") { g.zones.push({ x: p.x + p.w / 2, y: p.y + p.h, owner: p.i, t: 300, tick: 0, kind: "fire" }); }
    else if (t2 === "frost_mist") { g.zones.push({ x: p.x + p.w / 2 + p.face * 130, y: p.y + p.h, owner: p.i, t: 240, tick: 0, kind: "mist" }); } // 極寒霧境: zero damage, pure area denial
    else if (t2 === "teleport") { p.x += p.face * 200; clampX(p); p.dodge = 8; }
    else { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 135) hurt(g, p, q, 7, { stun: 30, hitstop: 5 }); } // frost_ring
  } else {
    if (t2 === "grab_slam") { // 巨掌擒摔: point-blank command grab — unblockable, armour while holding, whiff = slow recovery
      let tgt = null; for (const q of g.players) if (q !== p && q.alive && q.dodge <= 0 && q.grabbedBy < 0 && (q.x - p.x) * p.face > -14 && Math.abs(q.x - p.x) < 64 && Math.abs(q.y - p.y) < 52) { tgt = q; break; }
      if (tgt) { p.grabT = 16; p.grabTarget = tgt.i; tgt.grabbedBy = p.i; p.armT = Math.max(p.armT, 18); p.techCd = 62; }
      else { p.techCd = 58; p.atkT = 10; } }
    else if (t2 === "hammer_spin") { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 95 && Math.abs(q.y - p.y) < 58) hurt(g, p, q, 11, { stun: 16, hitstop: 5 }); }
    else if (t2 === "stomp") { for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 135 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 7, { stun: 12, hitstop: 4, unblock: true }); }
    else { for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 125 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 8, { stun: 22 }); p.shield = 1; } // roar
  }
}

function chainStage2(g, p, c) { // 連打第二段: only reachable while the chain window is open (stage 1)
  p.atkCd = 16; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
  if (p.char === 0) p.atkBox = { t: 6, dmg: 9, stun: 12, hs: 3, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 1 }; // knight 連環斬
  else if (p.char === 1) { p.atkBox = { t: 5, dmg: 4, stun: 10, hs: 3, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 1 }; p.fBox = { t: 7, dmg: 4, stun: 10, hs: 3, chain: 1 }; } // assassin 雙牙: two hits
  else if (p.char === 2) { for (const dv of [-0.7, 0.7]) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9.5, vy: dv, grav: 0, owner: p.i, dmg: 4, life: 55, kind: "shadow", plain: 1, chain: 1 }); } // mage 雙生影彈
  else p.atkBox = { t: 6, dmg: 10, stun: 13, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 1 }; // brute 雙拳連擊
}
function chainFinisher(g, p, c, dir) { // 連打第三段: dir fwd = the gated power finisher (needs two chain hits first — chainStage 2 proves it); up/down = the second finisher
  p.mp = Math.min(100, p.mp + 2);
  if (p.char === 0) {
    if (dir === "up") { p.atkCd = 24; p.atkT = 9; p.atkBox = { t: 6, dmg: 9, stun: 12, hs: 5, unb: false, yMode: 1, face: p.face, hit: new Set(), chain: 2, launch: 1 }; } // 挑空斬
    else { const from = p.x; p.x += p.face * 95; clampX(p); p.atkCd = 26; p.atkT = 9; p.atkBox = { t: 6, dmg: 14, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 2, reach: 84 }; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { p.atkBox.hit.add(q.i); const hpB = q.hp; hurt(g, p, q, 14, { stun: 14, hitstop: 5, melee: 1 }); if (q.hp < hpB) chainAdvance(p, 2); } } // 破陣突刺: the thrust hits along its path, not just at the end (path foes join the box hitSet — no double-hit)
  } else if (p.char === 1) {
    if (dir === "down") { p.atkCd = 24; p.atkT = 8; p.atkBox = { t: 6, dmg: 7, stun: 10, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 2, poison: 1 }; } // 毒牙墜 (+standard poison 2/s x3s)
    else { const from = p.x; p.x += p.face * 185; clampX(p); p.dodge = Math.max(p.dodge, 4); p.atkCd = 26; p.atkT = 9; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { const hpB = q.hp; hurt(g, p, q, 10, { stun: 12, hitstop: 5, melee: 1 }); if (q.hp < hpB) chainAdvance(p, 2); } } // 絕影突: through to their back
  } else if (p.char === 2) {
    if (dir === "down") { p.atkCd = 26; p.atkT = 9; for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 125) { const hpB = q.hp; hurt(g, p, q, 8, { stun: 10, hitstop: 4 }); q.slowT = Math.max(q.slowT, 150); if (q.hp < hpB) chainAdvance(p, 2); } } // 寒霜新星
    else { p.atkCd = 24; p.atkT = 8; g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 16, vx: p.face * 13, vy: 0, grav: 0, owner: p.i, dmg: 9, life: 70, kind: "shadow", plain: 1, pierce: 1, chain: 2 }); } // 貫穿影槍
  } else {
    if (dir === "down") { p.atkCd = 28; p.atkT = 9; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 155 && Math.abs(q.y - p.y) < 60) { const hpB = q.hp; hurt(g, p, q, 12, { stun: 16, hitstop: 6, unblock: true }); if (q.hp < hpB) chainAdvance(p, 2); } } // 裂地重踏
    else { const from = p.x; p.x += p.face * 85; clampX(p); p.armT = 10; p.atkCd = 30; p.atkT = 9; p.atkBox = { t: 7, dmg: 14, stun: 18, hs: 7, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 2 }; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { p.atkBox.hit.add(q.i); const hpB = q.hp; hurt(g, p, q, 14, { stun: 18, hitstop: 7, melee: 1 }); if (q.hp < hpB) chainAdvance(p, 2); } } // 崩山肩撞: path-hit like the other lunges (no double-hit)
  }
}
function dodgeAttack(g, p, c) { // 閃避中+J: attack out of a roll — consumes the roll
  p.dodge = 0; p.rollT = 0; p.atkCd = 22; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
  if (p.char === 0) { p.atkBox = { t: 6, dmg: 8, stun: 12, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set() }; p.fBox = { t: 2, dmg: 8, stun: 12, hs: 4, back: 1 }; } // 旋身反斬: front + back
  else if (p.char === 1) { p.x -= p.face * 90; clampX(p); p.atkBox = { t: 6, dmg: 7, stun: 12, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set() }; } // 影返: slip back, slash forward
  else if (p.char === 2) { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 115) { hurt(g, p, q, 5, { stun: 8, hitstop: 3 }); q.slowT = Math.max(q.slowT, 90); } } // 霜環閃
  else { const from = p.x; p.x += p.face * 70; clampX(p); p.armT = 10; p.atkBox = { t: 6, dmg: 11, stun: 16, hs: 6, unb: false, yMode: 0, face: p.face, hit: new Set() }; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { p.atkBox.hit.add(q.i); hurt(g, p, q, 11, { stun: 16, hitstop: 6, melee: 1 }); } } // 蠻牛反撞: shoulder rush — path-hit
}
function airFwdAtk(g, p, c) { // 空中 →+J
  p.atkCd = 24; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
  if (p.char === 0) { p.vx = p.face * 7; p.atkBox = { t: 6, dmg: 9, stun: 12, hs: 4, unb: false, yMode: 2, face: p.face, hit: new Set() }; } // 凌空突劍 (yMode 2: air slash reaches the foe below, dive band)
  else if (p.char === 1) { p.vx = p.face * 6; p.atkBox = { t: 5, dmg: 5, stun: 10, hs: 3, unb: false, yMode: 2, face: p.face, hit: new Set() }; p.fBox = { t: 7, dmg: 5, stun: 10, hs: 3 }; } // 疾風連牙 x2 (yMode 2)
  else if (p.char === 2) { g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 16, vx: p.face * 12, vy: 0, grav: 0, owner: p.i, dmg: 7, life: 45, kind: "shadow", plain: 1 }); } // 疾風影彈
  else { p.vx = p.face * 8; p.vy = Math.max(p.vy, 5); p.pressPend = 1; p.atkBox = { t: 8, dmg: 13, stun: 16, hs: 6, unb: false, yMode: 2, face: p.face, hit: new Set() }; } // 飛撲重壓 (+landing shockwave via pressPend)
}
function airBackAtk(g, p, c) { // 空中背向 ←+J: turn in the air and strike behind
  p.face = -p.face; p.atkCd = 24; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
  if (p.char === 2) { g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 16, vx: p.face * 10, vy: 0, grav: 0, owner: p.i, dmg: 7, life: 50, kind: "shadow", plain: 1 }); } // 逆流星彈
  else p.atkBox = { t: 6, dmg: p.char === 3 ? 13 : p.char === 1 ? 8 : 9, stun: p.char === 3 ? 16 : 12, hs: p.char === 3 ? 6 : 4, unb: false, yMode: 2, face: p.face, hit: new Set() }; // 回馬劍 9 / 燕返 8 / 回身重錘 13
}
function dragonFist(g, p) { // 星龍拳 (up + attack): rising anti-air — brief i-frames on the way up, launches the victim into a juggle
  if (!p.onGround && p.jumps > 0) p.jumps--;
  p.vy = -12.5; p.onGround = false; p.dodge = Math.max(p.dodge, 9); p.dragonT = 12; p.atkCd = 30; p.atkT = 10; p.mp = Math.min(100, p.mp + 2);
  p.atkBox = { t: 9, dmg: 11, stun: 12, hs: 5, unb: false, yMode: 1, face: p.face, hit: new Set(), launch: 1 };
}
function nearestFoe(g, p, maxD) { let best = null, bd = maxD; for (const q of g.players) if (q !== p && q.alive) { const d = Math.abs(q.x - p.x); if (d < bd) { bd = d; best = q; } } return best; }
function skill3(g, p) { // 技能3 (down + move-2 key): the move comes from the player's LOADOUT pick (3 per character)
  if (p.skillCd > 0 || !p.onGround) return;
  const cost = 20;
  if (p.mp < cost) return;
  p.mp -= cost; p.skillCd = 75; p.atkT = 9; faceNearest(g, p);
  const s3 = p.loadout ? p.loadout.s3 : defSkills(p.char).s3;
  if (p.char === 0) {
    if (s3 === "holy_slash") g.projs.push({ x: p.x + p.w / 2 + p.face * 24, y: p.y + 12, vx: p.face * 9, vy: 0, grav: 0, owner: p.i, dmg: 15, life: 46, heavy: 1, kind: "holy" });
    else if (s3 === "counter_stance") { p.counterT = 60; p.skillCd = 55; }
    else if (s3 === "skyfall") { p.vy = -13; p.vx = p.face * 3.2; p.onGround = false; p.skyPend = 1; p.skillCd = 82; } // 天落斬: leap now, the unblockable shockwave lands with him
    else { const from = p.x; p.x += p.face * 150; clampX(p); p.dodge = 4; // charge_slash: path IS the hit (QA S1: no trailing box)
      for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 14, { stun: 16, hitstop: 5 }); }
  } else if (p.char === 1) {
    if (s3 === "poison_blade") { p.poisonNext = 1; p.poisonNextT = 300; p.skillCd = 55; }
    else if (s3 === "crow_dive") { p.vy = -7.0; p.vx = p.face * 9.2; p.onGround = false; p.diveT = 24; p.diveHit = new Set(); p.skillCd = 82; } // 夜鴉俯衝: a fixed-arc diving cut straight through the foe
    else { const best = nearestFoe(g, p, 430);
      if (best) { p.x = best.x - best.face * (best.w + 16); clampX(p); p.face = best.face; p.dodge = 4;
        if (s3 === "shadow_prison") { for (let s = 0; s < 3; s++) hurt(g, p, best, 5, { stun: 9, hitstop: 3, melee: 1 }); }
        else p.atkBox = { t: 6, dmg: 11, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set() }; } // backstab
      else { p.x += p.face * 120; clampX(p); } }
  } else if (p.char === 2) {
    if (s3 === "frost_prison") { const best = nearestFoe(g, p, 400); if (best) hurt(g, p, best, 6, { stun: 44, hitstop: 5 }); }
    else if (s3 === "volt_pierce") { for (const q of g.players) if (q !== p && q.alive && (q.x - p.x) * p.face > 0 && Math.abs((q.x + q.w / 2) - (p.x + p.w / 2)) < 920 && Math.abs((q.y + q.h / 2) - (p.y + p.h / 2)) < 42) hurt(g, p, q, 9, { stun: 10, hitstop: 4, proj: 1 }); g.projs.push({ x: p.x + p.w / 2, y: p.y + p.h / 2, vx: 0, vy: 0, grav: 0, owner: p.i, dmg: 0, life: 7, kind: "beam", dir: p.face }); g.hitstop = Math.max(g.hitstop, 3); } // 紫電貫穿: instant beam, one body tall — jump or crouch to dodge
    else if (s3 === "thunder_storm") { for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 270) hurt(g, p, q, 8, { stun: 14, hitstop: 5 }); g.hitstop = Math.max(g.hitstop, 4); }
    else { const best = nearestFoe(g, p, 99999); if (best) g.meteors.push({ x: best.x + best.w / 2, y: best.y + best.h / 2, t: 36, owner: p.i, dmg: 11, r: 130 }); } // meteor: telegraphed, then it lands
  } else {
    if (s3 === "berserk") { p.berserkT = 360; p.skillCd = 90; }
    else if (s3 === "vortex") { p.vortexT = 60; p.skillCd = 86; for (const q of g.players) if (q !== p && q.alive && Math.abs(q.x - p.x) < 142 && Math.abs(q.y - p.y) < 70) hurt(g, p, q, 5, { stun: 8, hitstop: 2, melee: 1 }); } // 狂噬旋渦: a resistible fine-pull — walk out of it (BOSS-approved exception to zero-displacement)
    else if (s3 === "mountain_slam") { const best = nearestFoe(g, p, 99999); p.vy = -13; p.onGround = false; if (best) p.vx = Math.sign(best.x - p.x) * Math.min(7, Math.abs(best.x - p.x) / 26); p.slamPend = 1; }
    else { const from = p.x; p.x += p.face * 180; clampX(p); p.armT = 14; // roar_charge
      for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 58) hurt(g, p, q, 12, { stun: 16, hitstop: 6 });
      g.hitstop = Math.max(g.hitstop, 4); }
  }
}
function stepGame(g, inputFor) {
  if (g.shakeT > 0) g.shakeT--;
  if (g.hitstop > 0) { g.hitstop--;
    for (const p of g.players) { const fi = inputFor(p); if (fi) { if (!p.frz) p.frz = {}; for (const k in fi) if (fi[k]) p.frz[k] = 1; } } // B-1: OR-accumulate inputs during hitstop so a press that starts+ends inside the freeze is still seen on the resume tick
    return; }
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
  for (const p of g.players) { // 巨掌擒摔: the grabbed fighter is pinned to the grabber's front until the slam
    if (!p.alive || p.grabbedBy < 0) continue;
    const h = g.players.find(x => x.i === p.grabbedBy);
    if (!h || !h.alive || h.grabT <= 0) { p.grabbedBy = -1; continue; }
    p.x = h.face > 0 ? h.x + h.w + 4 : h.x - p.w - 4; clampX(p); p.y = h.y; p.vx = 0; p.vy = 0; p.stun = Math.max(p.stun, 2); p._held = 1;
  }
  for (const p of g.players) {
    if (!p.alive) continue;
    if (p._held) { p._held = 0; continue; }
    let inp = inputFor(p); const c = CHARS[p.char];
    if (p.frz) { inp = Object.assign({}, inp, p.frz); p.frz = null; } // B-1: replay anything pressed during hitstop
    if (p.alive && p.onGround && p.stun <= 0) faceNearest(g, p); // fighters always face their opponent; forward/back are opponent-relative
    p.hist.push({ d: inp.d ? 1 : 0, f: ((inp.r && p.face > 0) || (inp.l && p.face < 0)) ? 1 : 0, bk: ((inp.l && p.face > 0) || (inp.r && p.face < 0)) ? 1 : 0 }); if (p.hist.length > 48) p.hist.shift();
    if (p.atkCd > 0) p.atkCd--; if (p.stun > 0) { p.stun--; if (!p.stun) p.stunGrace = 25; } if (p.stunGrace > 0) p.stunGrace--; if (p.dodge > 0) p.dodge--; if (p.hitFlash > 0) p.hitFlash--; if (p.buffAtk > 0) p.buffAtk--; if (p.comboT > 0) { p.comboT--; if (!p.comboT) p.combo = 0; } if (p.cancelWin > 0) p.cancelWin--; if (p.dropT > 0) p.dropT--; if (p.techCd > 0) p.techCd--; if (p.skillCd > 0) p.skillCd--; if (p.slowT > 0) p.slowT--; if (p.dragonT > 0) p.dragonT--; if (p.armT > 0) p.armT--; if (p.haste > 0) p.haste--;
    if (p.dodge === 13 && p.minors.includes("windwalk")) p.windT = 90; // 疾風步: speed after a dodge roll
    if (p.windT > 0) p.windT--; if (p.phaseT > 0) p.phaseT--; if (p.invisT > 0) p.invisT--; if (p.counterT > 0) p.counterT--; if (p.berserkT > 0) p.berserkT--;
    if (p.rfT > 0) { p.rfT--; if (p.rfT === 0) p.rf = ""; }
    if (p.conqT > 0) { p.conqT--; if (p.conqT === 0) p.conq = 0; }
    if (p.rk === "grasp" && p.graspT < 240) p.graspT++;
    if (p.cometCd > 0) p.cometCd--;
    for (const k in p.elec) { const e = p.elec[k]; if (e.t > 0) e.t--; if (e.cd > 0) e.cd--; }
    if (p.minors.includes("lethal_tempo") && p.atkCd > 0 && (g.tick + p.i) % 6 === 0) p.atkCd--; // 致命節奏: attack cooldowns tick faster
    if (p.minors.includes("relentless") && (g.tick + p.i) % 4 === 0) { if (p.skillCd > 0) p.skillCd--; if (p.techCd > 0) p.techCd--; } // 猛衝: move cooldowns tick faster
    if (p.minors.includes("regen") && g.tick % 120 === 0 && p.hp > 0 && p.hp < CHARS[p.char].hp * 0.5) p.hp++; // 回復
    if (p.alive && p.mp < 100) p.mp = Math.min(100, p.mp + 0.065); // 能量自動回復: passive regen, a full gauge in ~26 s even without landing a hit (BOSS spec 2026-12-25: 20-30 s band)
    if (p.poisonNextT > 0) { p.poisonNextT--; if (p.poisonNextT === 0) p.poisonNext = 0; }
    if (p.poisonT > 0 && p.alive) { p.poisonT--; p.poisonTick++; if (p.poisonTick % 60 === 0) { const src = g.players.find(x => x.i === p.poisonSrc); if (src) hurt(g, src, p, 2, { stun: 0, hitstop: 0, runeFx: 1 }); } }
    if (p.chainWin > 0) { p.chainWin--; if (p.chainWin <= 0) p.chainStage = 0; }
    if (p.rollT > 0) p.rollT--;
    if (p.fBox) { p.fBox.t--; if (p.fBox.t <= 0) { const fb = p.fBox; p.fBox = null; p.atkBox = { t: 5, dmg: fb.dmg, stun: fb.stun, hs: fb.hs, unb: false, yMode: 0, face: fb.back ? -p.face : p.face, hit: new Set(), chain: fb.chain }; } }
    if (p.pressPend && p.onGround) { p.pressPend = 0; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 105 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 5, { stun: 10, hitstop: 3 }); } // 飛撲重壓 landing shockwave
    if (p.slamPend && p.onGround) { p.slamPend = 0; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 150 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 13, { stun: 16, hitstop: 6, unblock: true }); g.hitstop = Math.max(g.hitstop, 5); } // 崩山擊 landing
    if (p.skyPend && p.onGround) { p.skyPend = 0; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 120 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 13, { stun: 16, hitstop: 6, unblock: true }); g.hitstop = Math.max(g.hitstop, 5); } // 天落斬 landing shockwave
    if (p.diveT > 0) { p.diveT--; if (p.diveT > 6 && p.vy > 2.2) p.vy = 2.2; else if (p.diveT <= 6 && p.vy < 5) p.vy = 5; for (const q of g.players) if (q !== p && q.alive && !(p.diveHit && p.diveHit.has(q.i)) && Math.abs(q.x - p.x) < 42 && Math.abs(q.y - p.y) < 50) { p.diveHit.add(q.i); hurt(g, p, q, 14, { stun: 12, hitstop: 5, melee: 1 }); } if (p.onGround) p.diveT = 0; } // 夜鴉俯衝: path hit while diving
    if (p.grabT > 0) { p.grabT--; if (p.grabT === 0) { const q = g.players.find(x => x.i === p.grabTarget); p.grabTarget = -1; if (q && q.alive && q.grabbedBy === p.i) { q.grabbedBy = -1; q.block = 0; hurt(g, p, q, 9, { stun: 18, hitstop: 5, melee: 1 }); } } } // 擒摔: the slam
    if (p.vortexT > 0) p.vortexT--;
    for (const o of g.players) if (o !== p && o.alive && o.vortexT > 0 && p.dodge <= 0 && Math.abs(p.x - o.x) < 200 && Math.abs(p.y - o.y) < 90) { const dir = Math.sign(o.x - p.x) || p.face; const away = dir > 0 ? p.prevIn.l : p.prevIn.r; p.x += dir * (away ? 0.5 : 1.15); clampX(p); } // 狂噬旋渦: fine-pull, halved when the victim walks against it
    p.block = (inp.b && p.onGround && p.stun <= 0) ? 6 : Math.max(0, p.block - 1);
    if (edge(p, inp, "t")) { p.bufT = 11; p.bufD = (inp.d && p.onGround) ? 1 : 0; } // skill-key press buffer: 11 ticks stored, capture tick consumes one decrement -> true 10-tick (~167ms) window AFTER the player can act again (bufT does not decay during stun, so a press made mid-stun is held for the rest of the stun plus the window): a press eaten by stun/cooldown is remembered, not lost
    if (p.stun <= 0) {
      const sp = c.speed * (p.block > 0 || p.charging ? 0.35 : 1) * (p.buffAtk > 0 ? 1.2 : 1) * (p.haste > 0 ? 1.3 : 1) * (p.slowT > 0 ? 0.55 : 1) * (p.windT > 0 ? 1.18 : 1) * (p.phaseT > 0 ? 1.12 : 1) * (p.berserkT > 0 ? 1.2 : 1); // shadow-wave slow + rune speed windows
      if (inp.d && p.onGround) { p.vx = 0; } // crouch: rooted, sets up sweep / 波動 motion
      else if (inp.l) { p.vx = -sp; p.face = -1; } else if (inp.r) { p.vx = sp; p.face = 1; } else p.vx *= 0.6;
      if (p.dodge > 0 && p.onGround) p.vx = (p.dodgeDir || p.face) * 7.5; // dodge roll speed
      if (p.diveT > 0) p.vx = p.face * 9.2; // 夜鴉俯衝 keeps its arc speed against input decay
      if (p.skyPend) p.vx = p.face * 3.2; // 天落斬 keeps drifting toward the foe while he falls
      p.dHold = (inp.d && p.onGround && !inp.a && !inp.h && !inp.s && !inp.t && !inp.g && !inp.v && !inp.b) ? p.dHold + 1 : 0; // drop-through needs a PURE down-hold (QA S5: any other input during the hold cancels it, so down-moves never drop you by accident)
      if (p.dHold === 14 && p.onGround) { const feet0 = p.y + p.h; const pl0 = PLATS.slice(1).find(pl => Math.abs(feet0 - pl.y) < 3 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4); if (pl0) { p.dropT = 10; p.y += 4; p.vy = 3; p.onGround = false; p.dHold = 0; } }
      if (edge(p, inp, "j") && inp.d && p.onGround) { const feet0 = p.y + p.h; const pl0 = PLATS.slice(1).find(pl => Math.abs(feet0 - pl.y) < 3 && p.x + p.w > pl.x + 4 && p.x < pl.x + pl.w - 4); if (pl0) { p.dropT = 10; p.y += 4; p.vy = 3; p.onGround = false; } else if (p.jumps > 0) { p.vy = -15.5; p.jumps--; } }
      else if (edge(p, inp, "j") && p.jumps > 0) { p.vy = -15.5; p.jumps--; } // higher jump: every platform is reachable from the one below
      if (edge(p, inp, "b") && !p.onGround) p.dodge = 12;
      if (edge(p, inp, "l")) { if (g.tick - p.tapL <= 18 && p.dodge <= 0 && !inp.a && !inp.h) { p.dodge = 13; p.rollT = 13; p.dodgeDir = -1; p.atkCd = Math.max(p.atkCd, 5); } p.tapL = g.tick; }
      if (edge(p, inp, "r")) { if (g.tick - p.tapR <= 18 && p.dodge <= 0 && !inp.a && !inp.h) { p.dodge = 13; p.rollT = 13; p.dodgeDir = 1; p.atkCd = Math.max(p.atkCd, 5); } p.tapR = g.tick; }
      if (edge(p, inp, "v") && p.dodge <= 0) { p.dodge = 13; p.rollT = 13; p.dodgeDir = inp.r ? 1 : inp.l ? -1 : p.face; p.atkCd = Math.max(p.atkCd, 5); } // 閃避 dodge roll: i-frames + a quick dash
      let threw = false;
      if (edge(p, inp, "a") && inp.h && p.atkCd <= 0) { // 抓投: attack+heavy together = throw attempt (hit or whiff, it is the only move that tick)
        const tgt = g.players.find(q => q !== p && q.alive && Math.abs((q.x + q.w / 2) - (p.x + p.w / 2)) < 64 && Math.abs(q.y - p.y) < 50);
        threw = true; p.charging = 0; p.chargeT = 0;
        if (tgt) { p.atkCd = 36; p.atkT = 10; hurt(g, p, tgt, 14, { unblock: true, stun: 24, hitstop: 7, mpGain: 10 }); p.cancelWin = 0; }
        else { p.atkCd = 16; p.atkT = 6; } // whiffed throw: short recovery, punishable
      }
      if (!threw && edge(p, inp, "a") && (p.atkCd <= 0 || p.cancelWin > 0)) { if (p.atkCd > 0) p.cancelWin = 0;
        const fwdHeld = (inp.r && p.face > 0) || (inp.l && p.face < 0), backHeld = (inp.l && p.face > 0) || (inp.r && p.face < 0);
        if (p.rollT > 2) { dodgeAttack(g, p, c); } // 閃避中+J: attack out of the roll
        else if (p.onGround && p.block <= 0 && p.chainWin > 0 && p.chainStage === 1) { chainStage2(g, p, c); } // 連打第二段
        else if (p.onGround && p.block <= 0 && p.chainWin > 0 && p.chainStage === 2) { chainFinisher(g, p, c, inp.j ? "up" : inp.d ? "down" : "fwd"); } // 連打第三段 (gated: stage 2 only exists after two damaging chain hits)
        else if (inp.j && (p.onGround || p.jumps > 0)) { dragonFist(g, p); } // 星龍拳: up+attack (ground or air) — rising anti-air, launches
        else if (p.block > 0 && p.mp >= 15) { // 防禦反擊 guard counter: strike back out of block, costs 15 MP
          p.mp -= 15; p.atkCd = 26; p.atkT = 8;
          if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: Math.round(c.dmg * 1.3), life: 60 });
          else p.atkBox = { t: 6, dmg: Math.round(c.dmg * 1.3), stun: 16, hs: 6, unb: false, yMode: 0, face: p.face, hit: new Set() };
        }
        else if (!p.onGround && fwdHeld) { airFwdAtk(g, p, c); } // 空中 →+J variant
        else if (!p.onGround && backHeld) { airBackAtk(g, p, c); } // 空中背向 ←+J variant
        else if (fwdHeld) { // →+attack: mid-range move — a different one for every character
          if (p.char === 0) { const from = p.x; p.x += p.face * 110; clampX(p); p.atkCd = 24; p.atkT = 8; p.atkBox = { t: 6, dmg: 13, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set() }; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { p.atkBox.hit.add(q.i); hurt(g, p, q, 13, { stun: 14, hitstop: 5, melee: 1 }); } } // knight 突進劍: dash strike — hits along the path like the other lunges
          else if (p.char === 1) { const from = p.x; p.x += p.face * 170; clampX(p); p.dodge = Math.max(p.dodge, 4); p.atkCd = 24; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 9, { stun: 12, hitstop: 5 }); } // assassin 影襲: cuts through the target
          else if (p.char === 2) { p.atkCd = 24; p.atkT = 8; g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 16, vx: p.face * 10.5, vy: 0, grav: 0, owner: p.i, dmg: 8, life: 27, heavy: 0, kind: "shadow", plain: 1 }); } // mage 影波衝: short-range shadow wave
          else { const from = p.x; p.x += p.face * 60; clampX(p); p.armT = 10; p.atkCd = 30; p.atkT = 9; p.atkBox = { t: 7, dmg: 13, stun: 18, hs: 7, unb: false, yMode: 0, face: p.face, hit: new Set() }; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x > from && q.x < p.x) || (p.face < 0 && q.x < from && q.x > p.x)) && Math.abs(q.y - p.y) < 50) { p.atkBox.hit.add(q.i); hurt(g, p, q, 13, { stun: 18, hitstop: 7, melee: 1 }); } } // brute 重斬衝: path-hit like the other lunges: armoured step-in heavy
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
          if (p.char === 0) { p.atkCd = 24; p.atkT = 8; p.atkBox = { t: 6, dmg: 10, stun: 16, hs: 5, unb: true, yMode: 0, face: p.face, hit: new Set() }; } // knight 破地斬: unblockable slam (the sweep's heir)
          else if (p.char === 1) { const from = p.x; p.x += p.face * 95; clampX(p); p.dodge = Math.max(p.dodge, 4); p.atkCd = 22; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && ((p.face > 0 && q.x + q.w > from && q.x < p.x + p.w) || (p.face < 0 && q.x < from + p.w && q.x + q.w > p.x)) && Math.abs(q.y - p.y) < 56) hurt(g, p, q, 7, { stun: 12, hitstop: 4 }); } // assassin 滑鏟: path-hit slide (an end-position box whiffed whenever the slide carried past the foe)
          else if (p.char === 2) { p.atkCd = 26; p.atkT = 8; for (const q of g.players) if (q !== p && q.alive && Math.hypot(q.x - p.x, q.y - p.y) < 95) { hurt(g, p, q, 6, { stun: 10, hitstop: 4 }); q.slowT = Math.max(q.slowT, p.minors.includes("slowburn") ? 84 : 60); } } // mage 影縛爆: point-blank burst + brief slow
          else { p.atkCd = 28; p.atkT = 9; for (const q of g.players) if (q !== p && q.alive && q.onGround && Math.abs(q.x - p.x) < 175 && Math.abs(q.y - p.y) < 60) hurt(g, p, q, 10, { stun: 18, hitstop: 6, unblock: true }); g.hitstop = Math.max(g.hitstop, 5); } // brute 震地 (moved here from skill 3)
        } else {
          p.atkCd = p.char === 1 ? 14 : p.char === 2 ? 24 : 20; p.atkT = 8; p.mp = Math.min(100, p.mp + 2);
          if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 9, owner: p.i, dmg: c.dmg, life: 60, kind: "shadow", plain: 1, chain: 0 });
          else p.atkBox = { t: 6, dmg: c.dmg, stun: 14, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set(), chain: 0 };
        }
      }
      if (p.charging) { // 蓄力重擊 charged heavy: hold U to charge (slows you down), release to fire, full charge +45%
        if (inp.h) p.chargeT = Math.min(55, p.chargeT + 1);
        else { const mult = 1 + 0.45 * (p.chargeT / 55), ct = p.chargeT; p.charging = 0; p.chargeT = 0;
          if (p.atkCd <= 0) { p.atkCd = 32; p.atkT = 10;
            if (ct <= 21 && p.char !== 2) { // 短蓄快招 (ct<=21): a fast move of its own, not a weaker heavy — knight 疾風居合 / assassin 影縫 / brute 碎岩快拳
              if (p.char === 0) { p.atkCd = 20; p.atkBox = { t: 5, dmg: 9, stun: 10, hs: 6, unb: false, yMode: 0, face: p.face, hit: new Set(), reach: 88 }; }
              else if (p.char === 1) { p.atkCd = 20; p.atkBox = { t: 5, dmg: 8, stun: 10, hs: 4, unb: false, yMode: 0, face: p.face, hit: new Set(), reach: 76 }; }
              else { p.atkCd = 24; p.atkBox = { t: 6, dmg: 11, stun: 14, hs: 5, unb: false, yMode: 0, face: p.face, hit: new Set() }; }
            }
            else if (p.char === 2) g.projs.push({ x: p.x + p.w / 2 + p.face * 22, y: p.y + 18, vx: p.face * 8, vy: 0, grav: 0, owner: p.i, dmg: Math.round(c.dmg * 1.8 * mult), life: 60, heavy: 1, kind: "shadow" });
            else { p.mp = Math.min(100, p.mp + 2); p.atkBox = { t: 7, dmg: Math.round(c.dmg * 1.8 * mult), stun: 20, hs: 6 + Math.round(ct / 12), unb: false, yMode: 0, face: p.face, hit: new Set() }; }
            if (ct >= 50) { // 儲氣斬 FULL CHARGE: release a big elemental wave + screen shake + hitstop (feel first, numbers second)
              const wx = p.x + p.w / 2 + p.face * 26;
              if (p.char === 0) g.projs.push({ x: wx, y: p.y + 14, vx: p.face * 11, vy: 0, grav: 0, owner: p.i, dmg: 15, life: 65, heavy: 1, kind: "sword" });
              else if (p.char === 1) { for (const dv of [-1.2, 0, 1.2]) g.projs.push({ x: wx, y: p.y + 16, vx: p.face * 12, vy: dv, grav: 0, owner: p.i, dmg: 9, life: 50, heavy: 1, kind: "shuriken" }); }
              else if (p.char === 2) g.zones.push({ x: p.x + p.w / 2, y: p.y + 22, owner: p.i, t: 10, tick: 0, kind: "nova" }); // 湮滅新星: the mage's missing full-charge extra — a delayed nova burst around her
              else if (p.char === 3) g.projs.push({ x: wx, y: p.y + p.h - 12, vx: p.face * 9.5, vy: 0, grav: 0, owner: p.i, dmg: 15, life: 75, heavy: 1, kind: "qi" });
              g.shakeT = 3; g.hitstop = Math.max(g.hitstop, 5); } } }
      }
      if (!threw && edge(p, inp, "h") && p.atkCd <= 0 && !p.charging) { p.charging = 1; p.chargeT = 0; p.cancelWin = 0; }
      if (p.bufT > 0) { // fire the buffered skill press on the first tick the move can actually go off
        if (p.bufD) { if (p.onGround && p.skillCd <= 0 && p.mp >= 20) { skill3(g, p); p.bufT = 0; } }
        else if (p.techCd <= 0 && p.mp >= (p.char === 2 ? 12 : 17)) { tech2(g, p); p.bufT = 0; }
        if (p.bufT > 0) p.bufT--;
      }
      const aiSigBlocked = p.kind === "ai" && !AI_DIFF[AI_LEVEL].sigOK; // sparring NPCs (weak/mid) never fire signatures: their S presses mean projectiles, but the →+K / motion shortcuts would otherwise hijack them (probe evidence: ~70% of NPC damage vs an idle human was accidental signatures)
      if (edge(p, inp, "g")) { const t = aiSigBlocked ? null : tierOf(p.mp); if (t) signature(g, p, t.D, t.cost); } // one-press signature at whatever tier the gauge holds
      if (edge(p, inp, "s") && (p.atkCd <= 0 || p.cancelWin > 0)) { if (p.atkCd > 0) p.cancelWin = 0; let done = false;
        const fwdH = (inp.r && p.face > 0) || (inp.l && p.face < 0), bkH = (inp.l && p.face > 0) || (inp.r && p.face < 0);
        const tS = aiSigBlocked ? null : tierOf(p.mp);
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
    if (pr.blast && pr.stuck !== undefined && pr.stuck > 0) { pr.stuck--; if (pr.stuck === 0) { const att = g.players.find(x => x.i === pr.owner); if (att) for (const q of g.players) if (q !== att && q.alive && Math.hypot(q.x + q.w / 2 - pr.x, q.y + q.h / 2 - pr.y) < 98) hurt(g, att, q, 10, { stun: 12, hitstop: 5, proj: 1 }); g.hitstop = Math.max(g.hitstop, 3); pr.life = 0; } continue; } // 爆裂苦無: the fuse burns, then it blows
    if (pr.kind === "seeker") { let best = null, bd = 1e9; for (const q of g.players) if (q.alive && q.i !== pr.owner) { const d = Math.hypot(q.x + q.w / 2 - pr.x, q.y + q.h / 2 - pr.y); if (d < bd) { bd = d; best = q; } } if (best) { const cur = Math.atan2(pr.vy || 0, pr.vx), want = Math.atan2(best.y + best.h / 2 - pr.y, best.x + best.w / 2 - pr.x); let diff = want - cur; while (diff > Math.PI) diff -= 2 * Math.PI; while (diff < -Math.PI) diff += 2 * Math.PI; const turn = Math.max(-0.085, Math.min(0.085, diff)), na = cur + turn; pr.vx = Math.cos(na) * 4.3; pr.vy = Math.sin(na) * 4.3; } } // 追魂魔彈: limited-turn homing
    if (pr.ret && !pr.leg && Math.abs(pr.x - pr.sx) > 275) { pr.leg = 1; pr.vx = -pr.vx; pr.hitSet = new Set(); } // 回旋飛劍: out 275px, then it comes back
    for (let ss = 0; ss < 2 && pr.life > 0; ss++) { pr.x += pr.vx / 2; pr.y += (pr.vy || 0) / 2; // sub-stepped: fast projectiles cannot tunnel through a player between ticks
    if (pr.kind !== "qi" && pr.kind !== "beam" && !pr.sky && pr.life > 0) for (let pi = 1; pi < PLATS.length; pi++) { if (pi === g.platGone) continue; const pl = PLATS[pi]; if (pr.x > pl.x - 4 && pr.x < pl.x + pl.w + 4 && pr.y > pl.y - 8 && pr.y < pl.y + pl.h + 4) { if (pr.blast && pr.stuck === undefined) { pr.stuck = 48; pr.vx = 0; pr.vy = 0; pr.grav = 0; pr.y = pl.y - 6; } else if (!pr.blast) pr.life = 0; break; } } // blast kunai sticks into the platform instead of dying projectiles die on platforms (QA general); the ground wave rides the floor and is exempt
    for (const q of g.players) if (pr.kind !== "beam" && q.alive && q.i !== pr.owner && !(pr.hitSet && pr.hitSet.has(q.i)) && Math.abs(q.x + q.w / 2 - pr.x) < 30 && Math.abs(q.y + q.h / 2 - pr.y) < 36) { const att = g.players.find(x => x.i === pr.owner);
      const hpPre = q.hp;
      if (process.env.AC_DEBUG_DMG === "1" && q.kind === "human" && pr.dmg >= 4) console.log(`[PRJDBG] kind=${pr.kind} dmg=${pr.dmg} owner=${pr.owner} heavy=${pr.heavy || 0}`);
      if (pr.blast) { if (pr.stuck === undefined) { pr.stuck = 48; pr.vx = 0; pr.vy = 0; pr.grav = 0; } } // 爆裂苦無 sticks to whatever it touches; the fuse does the rest
      else if (pr.kind === "shuriken") hurt(g, att, q, pr.dmg, { stun: 8, hitstop: 3, proj: 1 }); // small stun: the assassin dashes in behind it
      else if (pr.kind === "shadow" && pr.plain) hurt(g, att, q, pr.dmg, { stun: 12, hitstop: 4, proj: 1 }); // 影波衝: the short one — no burst, no slow
      else if (pr.kind === "shadow") { hurt(g, att, q, pr.dmg, { stun: 14, hitstop: 6, proj: 1 }); // 暗影爆發: burst + slow around the impact point
        for (const r of g.players) if (r.alive && r.i !== pr.owner && Math.hypot((r.x + r.w / 2) - pr.x, (r.y + r.h / 2) - pr.y) < 95) { if (r !== q) hurt(g, att, r, 6, { stun: 10, hitstop: 3, proj: 1 }); r.slowT = Math.max(r.slowT, att && att.minors.includes("slowburn") ? 210 : 150); } }
      else if (pr.kind === "ice") { hurt(g, att, q, pr.dmg, { stun: 10, hitstop: 4, proj: 1 }); q.slowT = Math.max(q.slowT, att && att.minors.includes("slowburn") ? 126 : 90); }
      else if (pr.kind === "fire" && pr.burst) { hurt(g, att, q, pr.dmg, { stun: 12, hitstop: 5, proj: 1 }); for (const r of g.players) if (r.alive && r !== q && r.i !== pr.owner && Math.hypot((r.x + r.w / 2) - pr.x, (r.y + r.h / 2) - pr.y) < pr.burst) hurt(g, att, r, 4, { stun: 8, hitstop: 3, proj: 1 }); }
      else hurt(g, att, q, pr.dmg, { proj: 1 });
      if (pr.poison) { q.poisonSrc = pr.owner; q.poisonT = 180; q.poisonTick = 0; }
      if (pr.chain !== undefined && att && q.hp < hpPre) chainAdvance(att, pr.chain);
      if (pr.pierce) { (pr.hitSet = pr.hitSet || new Set()).add(q.i); } else pr.life = 0; } }
    if (pr.x < 0 || pr.x > W || pr.y > FLOOR + 60) pr.life = 0;
    if (pr.kind === "rock" && pr.y >= FLOOR - 6 && pr.vy > 0) pr.life = 0; // rock shatters on the ground
    if (pr.blast && pr.stuck === undefined && pr.y >= FLOOR - 4 && (pr.vy || 0) > 0) { pr.stuck = 48; pr.vx = 0; pr.vy = 0; pr.grav = 0; pr.y = FLOOR - 4; } // blast kunai sticks into the floor too
  }
  g.projs = g.projs.filter(p => p.life > 0);
  for (const mt of g.meteors) { mt.t--; if (mt.t === 0) { const att = g.players.find(x => x.i === mt.owner); if (att) for (const q of g.players) if (q !== att && q.alive && Math.hypot(q.x + q.w / 2 - mt.x, q.y + q.h / 2 - mt.y) < mt.r + 20) hurt(g, att, q, mt.dmg, { stun: 12, hitstop: 5 }); g.hitstop = Math.max(g.hitstop, 3); } }
  g.meteors = g.meteors.filter(m => m.t > 0);
  for (const z of g.zones) { z.t--; z.tick++; const att = g.players.find(x => x.i === z.owner); if (!att) continue;
    if (z.kind === "trap") { for (const q of g.players) if (q !== att && q.alive && q.onGround && Math.abs(q.x + q.w / 2 - z.x) < 42 && Math.abs(q.y + q.h - z.y) < 30) { hurt(g, att, q, 4, { stun: 6, hitstop: 2 }); q.poisonSrc = z.owner; q.poisonT = 180; q.poisonTick = 0; z.t = 0; break; } } // 蛇牙陷阱: springs once, poisons
    else if (z.kind === "nova") { if (z.t === 0) { for (const q of g.players) if (q !== att && q.alive && Math.hypot((q.x + q.w / 2) - z.x, (q.y + q.h / 2) - z.y) < 135) hurt(g, att, q, 10, { stun: 12, hitstop: 6 }); g.hitstop = Math.max(g.hitstop, 5); g.shakeT = Math.max(g.shakeT, 3); } }
    else if (z.kind === "mist") { for (const q of g.players) if (q !== att && q.alive && Math.abs(q.x + q.w / 2 - z.x) < 88 && Math.abs(q.y + q.h - z.y) < 84) q.slowT = Math.max(q.slowT, 10); } // 極寒霧境: standing in it keeps you slowed
    else if (z.tick % 30 === 0) { for (const q of g.players) if (q !== att && q.alive && Math.abs(q.x + q.w / 2 - z.x) < 58 && Math.abs(q.y + q.h - z.y) < 74) hurt(g, att, q, 3, { stun: 4, hitstop: 1, runeFx: 1 }); } }
  g.zones = g.zones.filter(z => z.t > 0);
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
function roster(room) { return [...room.players.values()].sort((a, b) => a.seat - b.seat).map(m => ({ seat: m.seat, ch: (m.charChoice === undefined ? -1 : m.charChoice), connected: !!m.sock, held: !!m.holdTimer })); } // ch -1 = in the room but has not actively picked a char yet (char-select shows 揀緊…; game start still defaults via memberChar)
function roomChannel(room) { return "room:" + room.id; }
function broadcast(room, m) { io.to(roomChannel(room)).emit(m.type, m); } // Socket.IO room broadcast (players + spectators)
function sendMember(member, m) { if (member.sock) member.sock.emit(m.type, m); }
function broadcastRoster(room) { broadcast(room, { type: "roster", phase: room.phase, hostSeat: hostSeat(room), players: roster(room) }); }
function statePayload(room) {
  const g = room.game;
  return { type: "state", roomPhase: room.phase, timer: g ? g.timer : 0, winner: g ? g.winner : -1, over: room.phase === "over",
    projs: g ? g.projs.map(o => ({ x: Math.round(o.x), y: Math.round(o.y), o: o.owner, hv: o.heavy ? 1 : 0, k: o.kind || "fire", d: o.vx >= 0 ? 1 : -1, vx: Math.round(o.vx || 0), vy: Math.round(o.vy || 0) })) : [], sh: g && g.shrunk ? 1 : 0,
    pl: PLATS.map(pl => [pl.x, pl.y, pl.w]), pg: g ? g.platGone : -1, pgw: g ? g.platWarn : -1,
    items: g ? g.items : [], rd: g ? g.round : 1, wins: g ? g.wins : {}, koT: g ? g.roundEndT : 0, koW: g ? g.roundWinner : -1, koR: g ? g.roundReason : "",
    players: g ? g.players.map(p => ({ seat: p.i, ch: p.char, kd: p.kind, x: Math.round(p.x), y: Math.round(p.y), f: p.face, hp: Math.ceil(p.hp), maxhp: p.maxhp, mp: Math.floor(p.mp), al: p.alive, at: p.atkT > 0 ? 1 : 0, bl: p.block > 0 ? 1 : 0, dg: p.dodge > 0 ? 1 : 0, cb: p.combo, sh: p.shield ? 1 : 0, ba: Math.ceil((p.buffAtk || 0) / 60), hs: Math.ceil((p.haste || 0) / 60), og: p.onGround ? 1 : 0, st: p.stun, cg: p.charging ? Math.round(p.chargeT / 55 * 100) / 100 : 0, dr: p.dragonT > 0 ? 1 : 0, sl: p.slowT > 0 ? 1 : 0, rk: p.rk || "", rc: p.conq || 0, rf: p.rfT > 0 ? p.rf : "", iv: p.invisT > 0 ? 1 : 0, vt: p.vortexT > 0 ? 1 : 0, gr: p.grabbedBy >= 0 ? 1 : 0, dv: p.diveT > 0 ? 1 : 0, sq: p.lastSeq || 0 })) : [], shk: g ? (g.shakeT > 0 ? 1 : 0) : 0, mt: g ? g.meteors.map(m => ({ x: Math.round(m.x), y: Math.round(m.y) })) : [], zn: g ? g.zones.map(z => ({ x: Math.round(z.x), y: Math.round(z.y), k: z.kind || "fire" })) : [] };
}
function memberChar(m) { return m.charChoice === undefined ? m.seat : m.charChoice; }
function sendPicksState(room) {
  const picked = [...room.players.values()].sort((a, b) => a.seat - b.seat).map(m => ({ seat: m.seat, r: !!m.runesDone, s: !!m.skillsDone }));
  for (const m of room.players.values()) { if (!m.sock) continue; const ch = memberChar(m);
    sendMember(m, { type: "picks", phase: room.phase, runeT: room.runeT || 0, picked, def: { k: DEF_RUNES[ch].k, m: DEF_RUNES[ch].m, t2: defSkills(ch).t2, s3: defSkills(ch).s3, pj: defSkills(ch).pj }, mine: { runes: m.picks || null, skills: m.skillPicks || null } }); }
  for (const s of room.spectators) s.emit("picks", { type: "picks", phase: room.phase, runeT: room.runeT || 0, picked });
}
function beginLoadout(room, aiCount) {
  for (const m of room.players.values()) { m.picks = m.presetRunes || null; m.skillPicks = m.presetSkills || null; m.runesDone = false; m.skillsDone = false; }
  if (process.env.AC_TEST_SKIP_LOADOUT === "1") { room.pendingAiCount = aiCount | 0; finishLoadout(room); return; } // test hook only: legacy suites skip the phase (presets still apply)
  room.phase = "runes"; room.runeT = process.env.AC_TEST_RUNE_FAST === "1" ? 300 : 1800; room.pendingAiCount = aiCount | 0;
  broadcastRoster(room); sendPicksState(room);
  console.log(`[room ${room.id}] loadout phase (runes + skills), ${room.runeT / 60}s`);
}
function finishLoadout(room) {
  for (const m of room.players.values()) { if (!validRunes(m.picks)) m.picks = DEF_RUNES[memberChar(m)]; if (!validSkills(memberChar(m), m.skillPicks)) m.skillPicks = defSkills(memberChar(m)); }
  startMatch(room, room.pendingAiCount || 0);
}
function startMatch(room, aiCount) {
  const seats = [...room.players.values()].sort((x, y) => x.seat - y.seat);
  const parts = seats.map(m => ({ seat: m.seat, kind: "human", char: memberChar(m), runes: m.picks || undefined, skills: m.skillPicks || undefined }));
  const want = Math.max(0, Math.min(aiCount | 0, 4 - parts.length)); // NPC count chosen by the host, clamped to the seats actually free
  let added = 0; for (let sIdx = 0; sIdx < 4 && added < want; sIdx++) if (!parts.find(x => x.seat === sIdx)) { parts.push({ seat: sIdx, kind: "ai", char: sIdx }); added++; }
  parts.sort((x, y) => x.seat - y.seat);
  room.game = createGame(parts); room.phase = "fight"; room.aiFill = added > 0; room.tickCount = 0;
  broadcast(room, { type: "started", players: parts });
  console.log(`[room ${room.id}] match started: ${seats.length} humans${added ? " + " + added + " AI" : ""}`);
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
    if (room.game) socket.emit("state", statePayload(room)); if (room.phase === "runes") sendPicksState(room);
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
      if (room.game) socket.emit("state", statePayload(room)); if (room.phase === "runes") sendPicksState(room);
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
  if (room.game) socket.emit("state", statePayload(room)); if (room.phase === "runes") sendPicksState(room);
  console.log(`[room ${roomId}] seat ${seat} joined (${room.players.size}/4)`);
}
// 60 Hz simulation, 20 Hz broadcast (same cadence as the raw-ws server: TICK 1000/60, broadcast every 3rd tick)
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase === "runes") { // loadout countdown: ends early when every connected human has locked both pages
      room.runeT--;
      const humans = [...room.players.values()].filter(m => m.sock);
      if (room.runeT <= 0 || (humans.length > 0 && humans.every(m => m.skillsDone))) { finishLoadout(room); continue; } // trial build: the phase completes on SKILL picks; rune pages ride along as presets/defaults (戰印 stays sealed in the back)
      if (room.runeT % 20 === 0) sendPicksState(room);
      continue;
    }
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
  if (req.url.startsWith("/room-exists")) { const code = String(new URL(req.url, "http://x").searchParams.get("code") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ exists: !!rooms.get(code) })); return; } // join-by-code pre-check: a typo must get a clear "no such room", never a silent phantom room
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
      if (room.game) socket.emit("state", statePayload(room)); if (room.phase === "runes") sendPicksState(room);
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
    let aiCount = (msg && Number.isFinite(msg.aiCount)) ? Math.max(0, Math.min(3, Math.floor(msg.aiCount))) : (msg && msg.aiFill ? 3 : 0); // host picks 0-3 NPCs; legacy aiFill=true means fill all free seats
    if (humans + Math.min(aiCount, 4 - humans) < 2) { socket.emit("error", { type: "error", reason: "need_opponent" }); return; } // BOSS rule (revised 2026-12-25 late): a match needs at least 2 fighters - 1 human + >=1 NPC is fine, a lone human with 0 NPC is not
    beginLoadout(room, aiCount);
  });
  socket.on("runes", (msg) => {
    if (!rateOk()) return;
    const room = rooms.get(socket.data.roomId || ""); if (!room || socket.data.spectator) return;
    const member = room.players.get(socket.data.playerId || ""); if (!member || member.sock !== socket) return;
    const r = msg && msg.runes !== undefined ? msg.runes : msg; // accept {k,m} or {runes:{k,m}}
    if (!validRunes(r)) { socket.emit("error", { type: "error", reason: "bad_runes" }); return; }
    if (room.phase === "runes") { member.picks = { k: r.k, m: r.m.slice() }; member.runesDone = true; }
    else member.presetRunes = { k: r.k, m: r.m.slice() };
    sendPicksState(room);
  });
  socket.on("skills", (msg) => {
    if (!rateOk()) return;
    const room = rooms.get(socket.data.roomId || ""); if (!room || socket.data.spectator) return;
    const member = room.players.get(socket.data.playerId || ""); if (!member || member.sock !== socket) return;
    const s = msg && msg.skills !== undefined ? msg.skills : msg;
    if (!validSkills(memberChar(member), s)) { socket.emit("error", { type: "error", reason: "bad_skills" }); return; }
    if (room.phase === "runes") { member.skillPicks = { t2: s.t2, s3: s.s3, pj: s.pj }; member.skillsDone = true; }
    else member.presetSkills = { t2: s.t2, s3: s.s3, pj: s.pj };
    sendPicksState(room);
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
