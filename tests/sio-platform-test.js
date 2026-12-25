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
let srv = null, port = 18310, URL = '';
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
    let H = await match('P1', seq);
    const stopR = H.hold(H.A, { r: 1 });
    await wait(500); stopR();
    await H.tap({ j: 1 }, 150);
    const stopR2 = H.hold(H.A, { r: 1 });
    const onPlat = await until(() => H.pA().og === 1 && H.pA().y < 330, 5000);
    stopR2(); H.A.s.emit('input', { seq: ++seq.n, inp: {} });
    T('A lands on the raised platform (y=' + (H.pA() && H.pA().y) + ')', onPlat);
    await H.tap({ d: 1, j: 1 }, 200); // down+jump as ONE input object, like a real client sends
    const fell = await until(() => H.pA().y > 400 && H.pA().og === 1, 5000);
    T('down+jump drops through the platform to the floor (y=' + (H.pA() && H.pA().y) + ')', fell);
    await H.park(46);
    const hpB0 = H.pB().hp;
    await H.tap({ j: 1 }, 150);
    const airOk = await until(() => H.pA().og === 0 && H.pA().y < H.pB().y - 55, 2500);
    T('A airborne above B', airOk);
    const stopDive = H.hold(H.A, { d: 1, a: 1 });
    await wait(500); stopDive();
    await wait(400);
    T('dive slash hits the opponent below (' + hpB0 + '->' + H.pB().hp + ')', H.pB().hp < hpB0);
    H.done();
    // 4) hitstun interrupt: B starts a heavy swing; A dash-strikes in from outside its reach.
    // A's box is processed first and must KILL B's live box — A takes no damage (no trade).
    H = await match('P2', seq);
    await H.park(140);
    const hpA1 = H.pA().hp, hpB1 = H.pB().hp;
    H.B.s.emit('input', { seq: ++seq.n, inp: { h: 1 } });
    await wait(70);
    const stopDash = H.hold(H.A, { r: 1, a: 1 });
    await wait(450); stopDash();
    await wait(300);
    T('hit interrupts the victim attack: no trade (A ' + hpA1 + '->' + H.pA().hp + ', B ' + hpB1 + '->' + H.pB().hp + ')', H.pA().hp === hpA1 && H.pB().hp < hpB1);
    H.done();
  } catch (e) { console.log('ERR', e.message); fail++; }
  console.log('\nPLATFORM TEST: ' + pass + ' pass, ' + fail + ' fail');
  if (srv) srv.kill(); process.exit(fail ? 1 : 0);
})();
