// New-moves tests (on the platform-suite harness chassis): per-character projectiles,
// charged heavy, double-tap dodge, hold-down drop-through, terrain collapse + pit death.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (e) {} await wait(50); } return false; }
function conn(URL) { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','started','error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
let pass = 0, fail = 0; const T = (n, c) => { console.log(c ? 'PASS' : 'FAIL', n); c ? pass++ : fail++; };
let srv = null, port = 18510, URL = '';
async function match(roomId, seq, charA, charB, env) {
  if (srv) { srv.kill(); await wait(300); }
  port++; URL = 'http://localhost:' + port;
  srv = spawn('node', ['server-socketio.js'], { cwd: require('path').join(__dirname, '..'), env: { ...process.env, PORT: String(port), ...(env || {}) }, stdio: 'ignore' }); await wait(1100);
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(300); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(300); }
  A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
  const st = () => A.states[A.states.length - 1];
  const H = { A, B, st, pA: () => st().players.find(p => p.seat === 0), pB: () => st().players.find(p => p.seat === 1),
    hold(cli, inp) { const iv = setInterval(() => cli.s.emit('input', { seq: ++seq.n, inp }), 50); cli.s.emit('input', { seq: ++seq.n, inp }); return () => { clearInterval(iv); cli.s.emit('input', { seq: ++seq.n, inp: {} }); }; },
    async park(dist) { const iv = setInterval(() => { const pa = H.pA(), pb = H.pB(); if (!pa || !pb) return; const dx = (pb.x + 17) - (pa.x + 17) - dist;
        A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 6 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
      await until(() => Math.abs((H.pB().x + 17) - (H.pA().x + 17) - dist) < 9, 9000);
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200); },
    async tap(inp, ms) { const stop = H.hold(A, inp); await wait(ms || 200); stop(); await wait(60); },
    async buildMp(target, dist) { const t0 = Date.now();
      while (Date.now() - t0 < 24000) { if (H.pA().mp >= target) return true; await H.park(dist || 52); await H.tap({ a: 1 }, 200); await wait(220); } return H.pA().mp >= target; },
  };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // 1) knight special = flying sword
    { const H = await match('NM1', seq, 0, 3);
      await H.buildMp(20); await H.park(300);
      const hp0 = H.pB().hp; await H.tap({ s: 1 }, 160);
      const saw = await until(() => H.st().projs.some(p => p.k === 'sword'), 2000);
      const hit = await until(() => H.pB().hp < hp0, 3000);
      T('knight special fires a flying SWORD', saw);
      T('flying sword travels and hits (' + hp0 + '->' + H.pB().hp + ')', hit);
      H.A.s.close(); H.B.s.close(); }
    // 2) brute special = lobbed rock
    { const H = await match('NM2', seq, 3, 0);
      await H.buildMp(20); await H.park(235);
      const hp0 = H.pB().hp; await H.tap({ s: 1 }, 160);
      const saw = await until(() => H.st().projs.some(p => p.k === 'rock'), 2000);
      const hit = await until(() => H.pB().hp < hp0, 3500);
      T('brute special throws a ROCK', saw);
      T('rock arcs and hits (' + hp0 + '->' + H.pB().hp + ')', hit);
      H.A.s.close(); H.B.s.close(); }
    // 3) charged heavy: full charge >> tap
    { const H = await match('NM3', seq, 0, 3);
      await H.park(52); let hp0 = H.pB().hp;
      const stop1 = H.hold(H.A, { h: 1 }); await wait(150); stop1();
      await until(() => H.pB().hp < hp0, 2500); const tapDmg = hp0 - H.pB().hp;
      await wait(700); await H.park(52); hp0 = H.pB().hp;
      const stop2 = H.hold(H.A, { h: 1 }); await wait(1300); stop2();
      await until(() => H.pB().hp < hp0, 2500); const fullDmg = hp0 - H.pB().hp;
      T('charged heavy: tap ' + tapDmg + ' dmg < full charge ' + fullDmg + ' dmg', tapDmg > 0 && fullDmg > tapDmg);
      H.A.s.close(); H.B.s.close(); }
    // 4) double-tap direction = dodge roll
    { const H = await match('NM4', seq, 0, 1);
      const x0 = H.pA().x;
      H.A.s.emit('input', { seq: ++seq.n, inp: { l: 1 } }); await wait(140); H.A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(140);
      H.A.s.emit('input', { seq: ++seq.n, inp: { l: 1 } }); await wait(80); H.A.s.emit('input', { seq: ++seq.n, inp: {} });
      const rolled = await until(() => { const m = H.pA(); return m && (m.dg > 0 || x0 - m.x > 55); }, 2000);
      T('double-tap left triggers a dodge roll', rolled);
      H.A.s.close(); H.B.s.close(); }
    // 5) hold DOWN on a platform = drop through
    { const H = await match('NM5', seq, 0, 1);
      const stopR = H.hold(H.A, { r: 1 }); await until(() => H.pA() && H.pA().x > 330, 3000);
      H.A.s.emit('input', { seq: ++seq.n, inp: { r: 1, j: 1 } }); await until(() => H.pA() && H.pA().og === 0, 1200);
      await until(() => { const m = H.pA(); return m && m.og === 1 && m.y < 380; }, 3000); stopR();
      const onPlat = H.pA() && H.pA().y < 380;
      const stopD = H.hold(H.A, { d: 1 }); const dropped = await until(() => H.pA() && H.pA().y > 400, 3000); stopD();
      T('hold DOWN on a platform drops through to the floor', onPlat && dropped);
      H.A.s.close(); H.B.s.close(); }
    // 6) terrain collapse: edge camper falls and dies, centre survives
    { const H = await match('NM6', seq, 0, 1, { AC_TEST_SHRINK: '1' });
      const stopL = H.hold(H.A, { l: 1 }); await until(() => H.pA() && H.pA().x < 130, 3500); stopL();
      const died = await until(() => H.pA() && !H.pA().al, 17000);
      T('after the collapse the edge player falls and dies; centre player survives', died && H.pB() && H.pB().al);
      H.A.s.close(); H.B.s.close(); }
  } catch (e) { fail++; console.log('FAIL threw: ' + e.message); }
  if (srv) srv.kill('SIGKILL');
  console.log('\nNEWMOVES TEST: ' + pass + ' pass, ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
