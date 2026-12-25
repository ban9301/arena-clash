// Simple-input moves: ->+K signature, down+K super, tech2 (t), one-press signature (g), mage blink.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(60); } return false; }
function conn(URL) { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','started','error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
let pass = 0, fail = 0; const T = (n, c) => { console.log(c ? 'PASS' : 'FAIL', n); c ? pass++ : fail++; };
let URL = '', srv = null, port = 18150;
async function freshServer() { if (srv) { srv.kill(); await wait(300); } port++; URL = 'http://localhost:' + port;
  srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' }); await wait(1100); }
async function match(roomId, seq, charA, charB) {
  await freshServer();
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(300); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(300); }
  A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
  const st = () => A.states[A.states.length - 1];
  const pA = () => st().players.find(p => p.seat === 0), pB = () => st().players.find(p => p.seat === 1);
  const H = { A, B, pA, pB, hpB: () => pB().hp, mpA: () => pA().mp,
    async park(dist) { const iv = setInterval(() => { const pa = pA(), pb = pB(); if (!pa || !pb) return; const dx = (pb.x + 17) - (pa.x + 17) - dist;
        A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 6 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
      await until(() => Math.abs((pB().x + 17) - (pA().x + 17) - dist) < 9, 9000);
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200); },
    hold(inp) { const iv = setInterval(() => A.s.emit('input', { seq: ++seq.n, inp }), 50); A.s.emit('input', { seq: ++seq.n, inp }); return () => { clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); }; },
    async holdPress(base, key) { // merged stream: base held throughout, key pulsed on top (a player mashing) so one edge lands after any recovery
      let cur = base;
      const iv = setInterval(() => A.s.emit('input', { seq: ++seq.n, inp: cur }), 50);
      A.s.emit('input', { seq: ++seq.n, inp: base }); await wait(150);
      for (let k = 0; k < 3; k++) { cur = { ...base, [key]: 1 }; await wait(170); cur = base; await wait(170); }
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(80); },
    async tap(inp, ms) { const stop = H.hold(inp); await wait(ms || 220); stop(); await wait(80); },
    async buildMp(target) { const t0 = Date.now();
      while (Date.now() - t0 < 22000) { if (H.mpA() >= target) return true; await H.tap({ a: 1 }, 220); await wait(240); } return H.mpA() >= target; },
    done() { A.s.disconnect(); B.s.disconnect(); } };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // 1) ->+K signature: hold forward, press special -> knight wave (14), no motion needed
    let H = await match('T1', seq);
    await H.park(52); await H.buildMp(34); await H.park(230);
    let hb = H.hpB();
    await H.holdPress({ r: 1 }, 's');
    T('->+K signature wave hits for 14 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 14, 4000));
    H.done();
    // 2) down+K super at 60 MP -> wave 27
    H = await match('T2', seq);
    await H.park(55); await H.buildMp(100); await H.park(240);
    hb = H.hpB();
    await H.holdPress({ d: 1 }, 's');
    T('down+K SUPER wave hits for 27 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 27 || H.hpB() === 0, 4000));
    H.done();
    // 3) tech2 knight spin: hits at close range for 10, costs 20
    H = await match('T3', seq);
    await H.park(52); await H.buildMp(20);
    hb = H.hpB(); await H.tap({ t: 1 }, 220);
    T('tech2 knight spin hits for 10 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 10, 3000));
    H.done();
    // 4) one-press g signature from range
    H = await match('T4', seq);
    await H.park(52); await H.buildMp(34); await H.park(230);
    hb = H.hpB(); await H.tap({ g: 1 }, 220);
    T('one-press G signature wave hits for 14 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 14, 4000));
    H.done();
    // 5) mage blink (tech2): teleport forward >=150px
    H = await match('T5', seq, 2);
    await H.park(300); // mage shoots from range to build MP
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && H.mpA() < 15) { await H.tap({ a: 1 }, 220); await wait(240); }
    const x0 = H.pA().x;
    await H.tap({ t: 1 }, 220); await wait(300);
    const dx = H.pA().x - x0;
    T('mage blink teleports forward (dx=' + dx + ')', dx >= 150);
    H.done();
    // 6) jump height: apex must clear 135px so every platform step is reachable
    H = await match('T6', seq);
    const y0 = H.pA().y; let minY = y0;
    const stopJ = H.hold({ j: 1 }); const tJ = Date.now();
    while (Date.now() - tJ < 1100) { minY = Math.min(minY, H.pA().y); await wait(50); }
    stopJ();
    T('jump apex clears the platform steps (rose ' + (y0 - minY) + 'px)', y0 - minY >= 135);
    H.done();
  } catch (e) { T('threw: ' + e.message, false); }
  if (srv) srv.kill();
  console.log(`\nTECH TEST: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
