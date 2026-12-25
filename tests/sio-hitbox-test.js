// Hitbox suite: MOVING targets (the case live players hit and the old tests missed),
// the assassin/mage signature crash, dodge i-frames, and stun-grace.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(50); } return false; }
function conn(URL) { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','started','error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
let pass = 0, fail = 0; const T = (n, c) => { console.log(c ? 'PASS' : 'FAIL', n); c ? pass++ : fail++; };
let srv = null, port = 18210, URL = '';
async function match(roomId, seq, charA, charB) {
  if (srv) { srv.kill(); await wait(300); }
  port++; URL = 'http://localhost:' + port;
  srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' }); await wait(1100);
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(300); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(300); }
  A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
  const st = () => A.states[A.states.length - 1];
  const H = { A, B, pA: () => st().players.find(p => p.seat === 0), pB: () => st().players.find(p => p.seat === 1),
    hold(cli, inp) { const iv = setInterval(() => cli.s.emit('input', { seq: ++seq.n, inp }), 50); cli.s.emit('input', { seq: ++seq.n, inp }); return () => { clearInterval(iv); cli.s.emit('input', { seq: ++seq.n, inp: {} }); }; },
    async park(dist) { const iv = setInterval(() => { const pa = H.pA(), pb = H.pB(); if (!pa || !pb) return; const dx = (pb.x + 17) - (pa.x + 17) - dist;
        A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 6 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
      await until(() => Math.abs((H.pB().x + 17) - (H.pA().x + 17) - dist) < 9, 9000);
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200); },
    async tap(inp, ms) { const stop = H.hold(A, inp); await wait(ms || 200); stop(); await wait(60); },
    async buildMp(target, dist) { const t0 = Date.now();
      while (Date.now() - t0 < 24000) { if (H.pA().mp >= target) return true; await H.park(dist || 52); await H.tap({ a: 1 }, 200); await wait(220); } return H.pA().mp >= target; },
    done() { A.s.disconnect(); B.s.disconnect(); } };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // 1) moving target: B strafes through A's range while A keeps swinging
    let H = await match('H1', seq);
    await H.park(300);
    let dir = 1; const bMove = setInterval(() => { dir = -dir; }, 620);
    const bHold = setInterval(() => { H.B.s.emit('input', { seq: ++seq.n, inp: dir > 0 ? { r: 1 } : { l: 1 } }); }, 50);
    let atkOn = false; const aPulse = setInterval(() => { atkOn = !atkOn; }, 190);
    const aHold = setInterval(() => { const pa = H.pA(), pb = H.pB(); if (!pa || !pb) return; const dx = (pb.x + 17) - (pa.x + 17) - 48;
      H.A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 26 ? (atkOn ? { a: 1 } : {}) : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
    const hpStart = H.pB().hp;
    await wait(10000);
    clearInterval(bMove); clearInterval(bHold); clearInterval(aHold); clearInterval(aPulse);
    H.A.s.emit('input', { seq: ++seq.n, inp: {} }); H.B.s.emit('input', { seq: ++seq.n, inp: {} });
    T('melee hits a MOVING target (' + hpStart + '->' + H.pB().hp + ')', H.pB().hp <= hpStart - 12);
    H.done();
    // 2) assassin signature (was the crash): dash-through a stationary target
    H = await match('H2', seq, 1);
    await H.buildMp(34); await H.park(210);
    let hb = H.pB().hp; await H.tap({ g: 1 }, 220);
    T('assassin signature dashes through for 16 (' + hb + '->' + H.pB().hp + ')', await until(() => H.pB().hp <= hb - 16, 3500));
    H.done();
    // 3) mage signature (was the crash): nova at close range
    H = await match('H3', seq, 2);
    await H.buildMp(34, 200); await H.park(130);
    hb = H.pB().hp; await H.tap({ g: 1 }, 220);
    T('mage signature nova hits for 14 (' + hb + '->' + H.pB().hp + ')', await until(() => H.pB().hp <= hb - 14, 3500));
    H.done();
    // 4) dodge: i-frames + distance while B swings point-blank
    H = await match('H4', seq);
    await H.park(52);
    const hpA0 = H.pA().hp, xA0 = H.pA().x;
    const stopV = H.hold(H.A, { v: 1 }); // dodge roll starts
    await wait(110);
    const stopBA = H.hold(H.B, { a: 1 }); // B swings once, square into the i-frames
    await wait(160); stopBA(); stopV();
    await wait(450); // let the swing fully resolve
    T('dodge roll: no damage taken (' + hpA0 + '->' + H.pA().hp + ')', H.pA().hp >= hpA0);
    T('dodge roll: moved away (dx=' + Math.abs(H.pA().x - xA0) + ')', Math.abs(H.pA().x - xA0) >= 40);
    H.done();
    // 5) stun grace: second hit right after a stun deals damage but does NOT re-stun
    H = await match('H5', seq);
    await H.park(52);
    await H.tap({ a: 1 }, 200);
    const hit1 = await until(() => (H.pB().st > 0) || H.pB().hp < 110, 2500);
    await wait(320); // stun (10 ticks) is over, grace (25 ticks) is active
    const hpMid = H.pB().hp;
    await H.tap({ a: 1 }, 200);
    const dmg2 = await until(() => H.pB().hp < hpMid, 2500);
    T('grace: second hit still damages', hit1 && dmg2);
    T('grace: second hit does not re-stun (st=' + H.pB().st + ')', H.pB().st === 0);
    H.done();
  } catch (e) { T('threw: ' + e.message, false); }
  if (srv) srv.kill();
  console.log(`\nHITBOX TEST: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
