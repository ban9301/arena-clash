// Items + heavy test v2 — steering by live state (v1 failed on positioning, not logic).
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const PORT = 18123, URL = 'http://localhost:' + PORT;
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(70); } return false; }
function conn() { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','started','error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
function steer(c, seat, getTargetX, seqRef) { // drive player toward target x; returns stop()
  const iv = setInterval(() => { const st = c.states[c.states.length - 1]; if (!st) return; const p = st.players.find(x => x.seat === seat); if (!p) return;
    const tx = getTargetX(st); const dx = tx - (p.x + 17);
    c.s.emit('input', { seq: ++seqRef.n, inp: Math.abs(dx) < 14 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
  return () => clearInterval(iv);
}
(async () => {
  const srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: String(PORT), AC_TEST_ITEMS: '1' }, stdio: 'ignore' });
  let pass = 0, fail = 0; const T = (n, c) => { console.log(c ? 'PASS' : 'FAIL', n); c ? pass++ : fail++; };
  const seq = { n: 0 };
  try {
    await wait(1200);
    const A = await conn(); A.s.emit('join', { roomId: 'ITEM' }); await until(() => A.ev.joined, 6000);
    const B = await conn(); B.s.emit('join', { roomId: 'ITEM' }); await until(() => B.ev.joined, 6000);
    A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
    const sawItem = await until(() => { const st = A.states[A.states.length - 1]; return st && st.items && st.items.length >= 1; }, 9000);
    T('item spawns into state (heal)', sawItem && A.states[A.states.length - 1].items[0].k === 'heal');
    const stop1 = steer(A, 0, st => st.items.length ? st.items[0].x + 13 - 17 : 270, seq);
    const picked = await until(() => { const st = A.states[A.states.length - 1]; return st && st.items && st.items.length === 0; }, 8000);
    stop1(); T('P1 picks up the heal item', picked);
    const saw2 = await until(() => { const st = A.states[A.states.length - 1]; return st && st.items && st.items.length >= 1 && st.items[0].k === 'atk'; }, 14000);
    T('burst item spawns', saw2);
    const stop2 = steer(A, 0, st => st.items.length ? st.items[0].x + 13 - 17 : 270, seq);
    const buffed = await until(() => { const st = A.states[A.states.length - 1]; const p0 = st && st.players.find(p => p.seat === 0); return p0 && p0.ba > 0; }, 8000);
    stop2(); T('burst pickup sets ba>0 in state', buffed);
    // heavy: steer A to stand just left of B, face right, then heavy
    const stopA = steer(A, 0, st => st.players.find(p => p.seat === 1).x - 62, seq);
    await until(() => { const st = A.states[A.states.length - 1]; const pa = st.players.find(p => p.seat === 0), pb = st.players.find(p => p.seat === 1); return Math.abs((pb.x) - (pa.x + 62)) < 16; }, 8000);
    stopA();
    const hpBefore = A.states[A.states.length - 1].players.find(p => p.seat === 1).hp;
    for (let k = 0; k < 3; k++) { A.s.emit('input', { seq: ++seq.n, inp: { h: 1 } }); await wait(120); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(650); }
    const hpAfter = A.states[A.states.length - 1].players.find(p => p.seat === 1).hp;
    T('heavy attack lands (' + hpBefore + '->' + hpAfter + ', burst may amplify)', hpAfter <= hpBefore - 14);
    // haste (3rd deterministic spawn)
    const saw3 = await until(() => { const st = A.states[A.states.length - 1]; return st && st.items && st.items.length >= 1 && st.items[0].k === 'haste'; }, 16000);
    T('haste item spawns', saw3);
    const stop3 = steer(A, 0, st => st.items.length ? st.items[0].x + 13 - 17 : 270, seq);
    const hasted = await until(() => { const st = A.states[A.states.length - 1]; const p0 = st && st.players.find(p => p.seat === 0); return p0 && p0.hs > 0; }, 8000);
    stop3(); T('haste pickup sets hs>0 in state', hasted);
    // bomb (4th spawn): park B next to A, then A picks the bomb -> B takes the blast
    const saw4 = await until(() => { const st = A.states[A.states.length - 1]; return st && st.items && st.items.length >= 1 && st.items[0].k === 'bomb'; }, 16000);
    T('bomb item spawns', saw4);
    // park BOTH beside the bomb (B on the right of it), then A steps onto it
    const stopB = steer(B, 1, st => (st.items.length ? st.items[0].x + 55 : 400), seq);
    const stopA2 = steer(A, 0, st => (st.items.length ? st.items[0].x - 75 : 300), seq);
    await until(() => { const st = A.states[A.states.length - 1]; if (!st.items.length) return false; const pa = st.players.find(p => p.seat === 0), pb = st.players.find(p => p.seat === 1); return Math.abs(pb.x - (st.items[0].x + 55)) < 26 && Math.abs(pa.x - (st.items[0].x - 75)) < 26; }, 10000);
    stopB(); stopA2(); B.s.emit('input', { seq: ++seq.n, inp: {} }); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200);
    const hpB0 = A.states[A.states.length - 1].players.find(p => p.seat === 1).hp;
    const stop4 = steer(A, 0, st => st.items.length ? st.items[0].x + 13 - 17 : 270, seq);
    const blasted = await until(() => { const st = A.states[A.states.length - 1]; const pb = st && st.players.find(p => p.seat === 1); return pb && pb.hp <= hpB0 - 10; }, 9000);
    stop4(); T('bomb pickup blasts nearby B (' + hpB0 + '->' + (A.states[A.states.length - 1].players.find(p => p.seat === 1) || {}).hp + ')', blasted);
    A.s.disconnect(); B.s.disconnect();
  } catch (e) { T('threw: ' + e.message, false); }
  srv.kill();
  console.log(`\nITEMS TEST: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
