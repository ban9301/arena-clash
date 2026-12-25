// sio-chain-test.js — attack-methods expansion: chain branches (gated finishers), air variants, dodge attacks, air-back attacks, short-charge moves, mage full-charge nova.
// Staging is single-pulse + wait-for-the-drop so every damage step is attributed to exactly one move.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const PORT = 19151;
const env = { ...process.env, PORT: String(PORT), AC_TEST_SKIP_LOADOUT: '1' };
const srv = spawn('node', ['server-socketio.js'], { cwd: __dirname + '/..', env, stdio: 'ignore' });
const URL = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m) => { if (c) { pass++; console.log('PASS', m); } else { fail++; console.log('FAIL', m); } };
const CLEAN = { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] };
const MELEE = { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] };
const PROJ = { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] };

function client() { const s = io(URL, { transports: ['websocket'] }); const c = { s, st: null, cur: {}, iv: null };
  s.on('state', m => c.st = m);
  c.stream = () => { if (c.iv) return; c.iv = setInterval(() => s.emit('input', { seq: Date.now(), inp: c.cur }), 50); };
  c.set = o => { c.cur = o; }; return c; }
async function match(aCh, bCh, aPage, bPage) {
  const A = client(), B = client(); const room = 'CH' + Math.random().toString(36).slice(2, 7).toUpperCase();
  A.s.emit('join', { roomId: room }); await sleep(250); B.s.emit('join', { roomId: room }); await sleep(250);
  A.s.emit('char', { ch: aCh }); B.s.emit('char', { ch: bCh });
  A.s.emit('runes', aPage); B.s.emit('runes', bPage);
  await sleep(150); A.s.emit('start', {}); await sleep(700);
  A.stream(); B.stream(); B.set({});
  return { A, B };
}
const P = (c, i) => c.st.players.find(p => p.seat === i);
async function together1(A, gap = 52) { for (let i = 0; i < 90; i++) { const a = P(A, 0), b = P(A, 1); if (!a || !b) { await sleep(90); continue; } const dx = b.x - a.x; if (dx <= gap && dx > 10) break; A.set(dx > 0 ? { r: 1 } : { l: 1 }); await sleep(90); } A.set({}); await sleep(200); }
async function past1(A, behind = 52) { for (let i = 0; i < 110; i++) { const a = P(A, 0), b = P(A, 1); if (!a || !b) { await sleep(90); continue; } if (a.x - b.x >= behind) break; A.set({ r: 1 }); await sleep(90); } A.set({}); await sleep(200); }
async function pulse(A, extra = {}) { A.set({ ...extra, a: 1 }); await sleep(65); A.set({ ...extra, a: 0 }); await sleep(65); }
async function waitDrop(A, timeout = 1100, hp0 = null, settle = 120) { if (hp0 === null) hp0 = P(A, 1).hp; let last = hp0, stable = 0; for (let t = 0; t < timeout; t += 50) { await sleep(50); const hp = P(A, 1).hp; if (hp < last) { last = hp; stable = 0; } else if (last < hp0) { stable += 50; if (stable >= settle) break; } } return hp0 - last; }

(async () => {
  await sleep(900);
  // 1. knight NEGATIVE: fresh ->+J is the dash sword (10), NOT the gated finisher (11)
  { const { A, B } = await match(0, 0, MELEE, CLEAN); await together1(A); const hp0 = P(A, 1).hp; A.set({ r: 1 }); await pulse(A, { r: 1 }); const d = await waitDrop(A, 1100, hp0); A.set({}); ok(d === 10, `knight fresh ->+J = dash sword 10, no finisher (got ${d})`); A.s.close(); B.s.close(); }
  // 2. knight chain: 8 -> 7 -> finisher 11
  { const { A, B } = await match(0, 0, MELEE, CLEAN); await together1(A); let h = P(A, 1).hp; await pulse(A); const d1 = await waitDrop(A, 1100, h); h = P(A, 1).hp; await pulse(A); const d2 = await waitDrop(A, 1100, h); h = P(A, 1).hp; A.set({ r: 1 }); await pulse(A, { r: 1 }); const d3 = await waitDrop(A, 1100, h); A.set({}); ok(d1 === 8 && d2 === 7 && d3 === 11, `knight chain 8 -> 7 -> finisher 11 (got ${d1}/${d2}/${d3})`); A.s.close(); B.s.close(); }
  // 3. assassin: fresh ->+J = 9; chain 6 -> 8 -> 10
  { const { A, B } = await match(1, 0, MELEE, CLEAN); await together1(A, 46); const hp0 = P(A, 1).hp; A.set({ r: 1 }); await pulse(A, { r: 1 }); const d = await waitDrop(A, 1100, hp0); A.set({}); ok(d === 9, `assassin fresh ->+J = shadow strike 9 (got ${d})`); A.s.close(); B.s.close(); }
  { const { A, B } = await match(1, 0, MELEE, CLEAN); await together1(A, 46); let h = P(A, 1).hp; await pulse(A); const d1 = await waitDrop(A, 1100, h); h = P(A, 1).hp; await pulse(A); const d2 = await waitDrop(A, 1100, h); h = P(A, 1).hp; A.set({ r: 1 }); await pulse(A, { r: 1 }); const d3 = await waitDrop(A, 1100, h); A.set({}); ok(d1 === 6 && d2 === 8 && d3 === 12, `assassin chain 6 -> twin 8 -> zetsuei finisher 12 with combo bonus (got ${d1}/${d2}/${d3})`); A.s.close(); B.s.close(); }
  // 4. brute chain: 12 -> 10 -> shoulder 15
  { const { A, B } = await match(3, 0, MELEE, CLEAN); await together1(A); let h = P(A, 1).hp; await pulse(A); const d1 = await waitDrop(A, 1100, h); h = P(A, 1).hp; await pulse(A); const d2 = await waitDrop(A, 1100, h); h = P(A, 1).hp; A.set({ r: 1 }); await pulse(A, { r: 1 }); const d3 = await waitDrop(A, 1100, h); A.set({}); ok(d1 === 12 && d2 === 10 && d3 === 15, `brute chain 12 -> 10 -> shoulder 15 (got ${d1}/${d2}/${d3})`); A.s.close(); B.s.close(); }
  // 5. knight air fwd variant = 9
  { const { A, B } = await match(0, 0, MELEE, CLEAN); await together1(A, 30); const hp0 = P(A, 1).hp; A.set({ j: 1 }); await sleep(120); A.set({}); for (let k = 0; k < 20; k++) { await sleep(30); const a = P(A, 0); if (a.og || a.y > 396) break; } A.set({ j: 1 }); await sleep(75); A.set({ r: 1, a: 1 }); await sleep(65); A.set({}); const d = await waitDrop(A, 1100, hp0); ok(d === 9, `knight air ->+J = sky thrust 9 (got ${d})`); A.s.close(); B.s.close(); } // double-jump at low altitude: the slash fires from a wide in-band window instead of sniping the single-jump arc (the old band-snipe flaked under snapshot lag)
  // 6. brute dodge attack = 11 (his light is 12, so this proves the dodge branch)
  { const { A, B } = await match(3, 0, MELEE, CLEAN); await together1(A, 88); const hp0 = P(A, 1).hp; A.set({ r: 1, v: 1 }); await sleep(105); A.set({ r: 1, a: 1 }); await sleep(65); A.set({}); const d = await waitDrop(A, 1100, hp0); ok(d === 11, `brute dodge attack = bull rush 11 (got ${d})`); A.s.close(); B.s.close(); }
  // 7. knight air-back = 9 (dummy behind, turn and strike)
  { const { A, B } = await match(0, 0, MELEE, CLEAN); await together1(A, 30); const hp0 = P(A, 1).hp; A.set({ j: 1, r: 1 }); await sleep(260); A.set({}); let fired = false; for (let k = 0; k < 22 && !fired; k++) { await sleep(35); const a = P(A, 0), b = P(A, 1); if (!a.og && a.x - b.x > 4 && a.y > 330 && a.y < 408) { A.set({ l: 1, a: 1 }); fired = true; } } await sleep(65); A.set({}); const d = await waitDrop(A, 1100, hp0); ok(d === 9, `knight air-back = turning slash 9 (got ${d})`); A.s.close(); B.s.close(); }
  // 8. knight short charge = iaido 9
  { const { A, B } = await match(0, 0, MELEE, CLEAN); await together1(A, 62); const hp0 = P(A, 1).hp; A.set({ h: 1 }); await sleep(200); A.set({}); const d = await waitDrop(A, 1100, hp0); ok(d === 9, `knight short-charge = iaido 9 (got ${d})`); A.s.close(); B.s.close(); }
  // 9. mage full-charge nova behind = exactly 12
  { const { A, B } = await match(2, 0, PROJ, CLEAN); await together1(A, 60); const hp0 = P(A, 1).hp; A.set({ h: 1 }); await sleep(1150); A.set({}); const d = await waitDrop(A, 1600, hp0, 450); ok(d === 30, `mage full-charge = heavy shot 18 + nova 12 = 30 (got ${d})`); A.s.close(); B.s.close(); }
  // 10. mage chain: bolt 7 -> twin bolts (5 or 10 total, never a plain second 7)
  { const { A, B } = await match(2, 0, PROJ, CLEAN); await together1(A, 120); let h = P(A, 1).hp; await pulse(A); const d1 = await waitDrop(A, 1100, h); h = P(A, 1).hp; await pulse(A); const d2 = await waitDrop(A, 1100, h); ok(d1 === 7 && (d2 === 5 || d2 === 10), `mage chain bolt 7 -> twin (got ${d1}/${d2})`); A.s.close(); B.s.close(); }

  console.log(`CHAIN: ${pass} pass, ${fail} fail`);
  srv.kill(); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERR', e.message); srv.kill(); process.exit(1); });
