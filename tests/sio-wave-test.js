// Wave + energy economy: assassin shadow_wave (plain shadow proj, 10 dmg, no burst/slow),
// passive MP regen reaches full in the 20-30 s band, taken-hit MP +2, whiff swing +2.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const URL = 'http://localhost:19131';
let pass = 0, fail = 0; const T = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); c ? pass++ : fail++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (e) {} await wait(40); } return false; }
let srv = null;
async function freshServer() { if (srv) { srv.kill(); await wait(250); } srv = spawn('node', ['server-socketio.js'], { cwd: process.cwd(), env: { ...process.env, PORT: '19131', AC_TEST_SKIP_LOADOUT: '1' }, stdio: 'ignore' }); await wait(1000); }
async function conn() { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined', 'started', 'error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); })); s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
const DEFS = [{ t2: 'whirlwind', s3: 'charge_slash', pj: 'sword' }, { t2: 'shadow_clone', s3: 'backstab', pj: 'shuriken' }, { t2: 'frost_ring', s3: 'meteor', pj: 'shadow' }, { t2: 'roar', s3: 'roar_charge', pj: 'qi' }];
async function match(roomId, seq, charA, charB, presetA, presetB) {
  await freshServer();
  const A = await conn(); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(250); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(250); }
  const CLEAN = { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] };
  B.s.emit('runes', CLEAN);
  if (presetA) A.s.emit('skills', { ...DEFS[charA || 0], ...presetA });
  if (presetB) B.s.emit('skills', { ...DEFS[charB === undefined ? 1 : charB], ...presetB });
  await wait(200);
  A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
  await until(() => A.states.length > 0, 4000);
  const st = () => A.states[A.states.length - 1];
  const pA = () => st().players.find(p => p.seat === 0), pB = () => st().players.find(p => p.seat === 1);
  const H = { A, B, pA, pB, hpB: () => pB().hp, mpA: () => pA().mp, mpB: () => pB().mp,
    async park(dist) { const iv = setInterval(() => { const pa = pA(), pb = pB(); if (!pa || !pb) return; const dx = (pb.x + 17) - (pa.x + 17) - dist;
        A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 6 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
      await until(() => Math.abs((pB().x + 17) - (pA().x + 17) - dist) < 9, 9000);
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200); },
    async tap(inp, ms) { const iv = setInterval(() => A.s.emit('input', { seq: ++seq.n, inp }), 50); A.s.emit('input', { seq: ++seq.n, inp }); await wait(ms || 220); clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(80); },
    async buildMp(target) { const t0 = Date.now(); while (Date.now() - t0 < 22000) { if (H.mpA() >= target) return true; await H.tap({ a: 1 }, 220); await wait(240); } return H.mpA() >= target; },
    done() { A.s.disconnect(); B.s.disconnect(); } };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // W1: shadow_wave — assassin wave hits for 10, plain (no slow, no burst)
    { const H = await match('W1', seq, 1, 0, { pj: 'shadow_wave' });
      await H.park(52); await H.buildMp(10); await H.park(300);
      const hb = H.hpB(); await H.tap({ s: 1 }, 200);
      T('shadow_wave hits knight for 10 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 10, 4000));
      T('shadow_wave is plain: no slow on the victim', H.pB().sl === 0 || H.pB().sl === false);
      H.done(); }
    // W2: passive regen — from 0 MP, standing still, full gauge lands in the 20-30 s band
    { const H = await match('W2', seq, 0, 1);
      const t0 = Date.now(); const full = await until(() => H.mpA() >= 100, 34000); const secs = (Date.now() - t0) / 1000;
      T('passive regen fills the gauge (' + secs.toFixed(1) + 's)', full && secs >= 19 && secs <= 31);
      H.done(); }
    // W3: taken-hit MP — a passive victim gains MP from being hit (and more from blocking)
    { const H = await match('W3', seq, 0, 1);
      await H.park(52); const m0 = H.mpB();
      await H.tap({ a: 1 }, 220);
      T('victim gains MP when hit (' + m0 + '->' + H.mpB() + ')', await until(() => H.mpB() > m0, 2500));
      H.done(); }
    // W4: whiff gain — swinging at air still gains the +2 swing MP
    { const H = await match('W4', seq, 0, 1);
      await H.park(600); const m0 = H.mpA(); await H.tap({ a: 1 }, 220);
      T('whiffed swing still gains MP (' + m0 + '->' + H.mpA() + ')', await until(() => H.mpA() >= m0 + 2, 2500));
      H.done(); }
  } catch (e) { console.log('FAIL threw:', e.message); fail++; }
  console.log('WAVE SUITE: ' + pass + ' passed, ' + fail + ' failed');
  if (srv) srv.kill();
  process.exit(fail ? 1 : 0);
})();
