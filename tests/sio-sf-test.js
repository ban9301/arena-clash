// Street-Fighter package v3 — fresh room per phase, pulse-based MP building, cancel-system tests.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(60); } return false; }
function conn(URL) { return new Promise((res, rej) => { const s = io(URL, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','started','error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('connect timeout')), 8000); }); }
let pass = 0, fail = 0; const T = (n, c) => { console.log(c ? 'PASS' : 'FAIL', n); c ? pass++ : fail++; };
const URL = 'http://localhost:18124';

async function freshMatch(roomId, seq, charB) {
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(300); }
  A.s.emit('start', {}); await until(() => A.ev.started && B.ev.started, 6000);
  const st = () => A.states[A.states.length - 1];
  const pA = () => st().players.find(p => p.seat === 0), pB = () => st().players.find(p => p.seat === 1);
  const H = { A, B, st, pA, pB, hpB: () => pB().hp, mpA: () => pA().mp,
    async park(dist) { const iv = setInterval(() => { const pa = pA(), pb = pB(); if (!pa || !pb) return;
        const dx = (pb.x + 17) - (pa.x + 17) - dist;
        A.s.emit('input', { seq: ++seq.n, inp: Math.abs(dx) < 6 ? {} : (dx < 0 ? { l: 1 } : { r: 1 }) }); }, 50);
      const ok = await until(() => Math.abs((pB().x + 17) - (pA().x + 17) - dist) < 9, 9000);
      clearInterval(iv); A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(200); return ok; },
    async tap(inp, ms) { const iv = setInterval(() => A.s.emit('input', { seq: ++seq.n, inp }), 50);
      A.s.emit('input', { seq: ++seq.n, inp }); await wait(ms || 200); clearInterval(iv);
      A.s.emit('input', { seq: ++seq.n, inp: {} }); await wait(80); },
    async buildMp(target) { const t0 = Date.now();
      while (Date.now() - t0 < 20000) { if (H.mpA() >= target) return true;
        await H.tap({ a: 1 }, 220); await wait(240); }
      return H.mpA() >= target; },
    async motion(steps, lastKey) { for (const inp of steps) await H.tap(inp, 130);
      await H.tap({ [lastKey]: 1 }, 220); },
    done() { A.s.disconnect(); B.s.disconnect(); } };
  return H;
}

(async () => {
  let srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: '18124' }, stdio: 'ignore' });
  const seq = { n: 0 };
  try {
    await wait(1200);
    // P1: sweep + throw vs block
    let H = await freshMatch('SFA', seq);
    const blockIv = setInterval(() => H.B.s.emit('input', { seq: ++seq.n, inp: { b: 1 } }), 50);
    await H.park(52);
    let hb = H.hpB(); await H.tap({ d: 1, a: 1 }, 150); await until(() => H.hpB() < hb, 3000);
    T('sweep hits through block for 6 (' + hb + '->' + H.hpB() + ')', hb - H.hpB() === 6);
    await wait(600); hb = H.hpB(); await H.tap({ a: 1, h: 1 }, 150); await until(() => H.hpB() < hb, 3000);
    T('throw hits through block for 14 (' + hb + '->' + H.hpB() + ')', hb - H.hpB() === 14);
    clearInterval(blockIv); H.done();
    // P2: signature wave
    H = await freshMatch('SFB', seq);
    await H.park(52); await H.buildMp(34); await H.park(230);
    hb = H.hpB(); await H.motion([{ d: 1 }, { r: 1 }], 's');
    T('signature wave hits for 14 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 14, 4000));
    H.done();
    // P3: guard counter + dash strike
    H = await freshMatch('SFC', seq);
    await H.park(52); await H.buildMp(20);
    hb = H.hpB();
    const ctrIv = setInterval(() => H.A.s.emit('input', { seq: ++seq.n, inp: { b: 1 } }), 50);
    await wait(250);
    clearInterval(ctrIv);
    await H.tap({ b: 1, a: 1 }, 220);
    T('guard counter hits for 10 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 10, 3000));
    await H.park(160); await H.tap({ r: 1 }, 100);
    hb = H.hpB();
    await H.tap({ r: 1, a: 1 }, 220);
    T('fwd+attack dash strike hits for 10 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 10, 3000));
    H.done();
    // P4: rising slash (down,back,special)
    H = await freshMatch('SFD', seq);
    await H.park(48); await H.buildMp(34);
    hb = H.hpB(); await H.motion([{ d: 1 }, { l: 1 }], 's');
    if (!(await until(() => H.hpB() <= hb - 16, 2500))) { await H.park(48); await H.motion([{ d: 1 }, { l: 1 }], 's'); }
    T('down,back,special rising slash hits for 16 (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 16, 3000));
    H.done();
    // P5: super (down,down,special)
    H = await freshMatch('SFE', seq, 3); // brute target survives building a full gauge
    await H.park(55); await H.buildMp(100); await H.park(240);
    hb = H.hpB();
    for (let att = 0; att < 3; att++) { await H.tap({ d: 1 }, 150); await H.tap({}, 200); await H.tap({ d: 1 }, 150); await H.tap({ s: 1 }, 220);
      if (await until(() => H.hpB() <= hb - 19 || H.hpB() === 0, 1500)) break; if (H.mpA() < 34) break; await H.park(240); }
    T('down,down,special SUPER wave hits for 27 raw / 19 after brute armor (' + hb + '->' + H.hpB() + ')', H.hpB() <= hb - 19 || H.hpB() === 0);
    H.done();
    // P6: cancel system — hit chains instantly into attack and into signature
    H = await freshMatch('SFF', seq);
    await H.park(52);
    hb = H.hpB();
    await H.tap({ a: 1 }, 220);
    await until(() => H.hpB() <= hb - 8, 2000); // first hit lands, cancel window opens
    await H.tap({ a: 1 }, 220);
    T('cancel chain: 2nd attack lands inside recovery (' + hb + '->' + H.hpB() + ')', await until(() => H.hpB() <= hb - 16, 600));
    await H.buildMp(34); await H.park(52);
    // land one hit, then instantly motion into signature — only fires if cancel works
    H.A.s.emit('input', { seq: ++seq.n, inp: { a: 1 } }); await wait(120); H.A.s.emit('input', { seq: ++seq.n, inp: {} });
    hb = H.hpB(); await until(() => H.hpB() <= hb - 8, 2000);
    await H.park(230); // NOTE: stepping back spends the window; instead stay close: wave from 230 needs distance — re-park first then use heavy-cancel path below
    H.done();
    H = await freshMatch('SFG', seq);
    await H.park(52); await H.buildMp(34); await H.park(150);
    H.A.s.emit('input', { seq: ++seq.n, inp: { r: 1, a: 1 } }); await wait(120); H.A.s.emit('input', { seq: ++seq.n, inp: {} }); // dash strike in (may hit at 150-55=95... use projectile check instead)
    H.done();
    H = await freshMatch('SFH', seq);
    await H.park(52); await H.buildMp(38);
    let cancelOk = false, hb2 = H.hpB();
    for (let att = 0; att < 2 && !cancelOk; att++) {
      hb = H.hpB();
      await H.tap({ a: 1 }, 220);
      if (!(await until(() => H.hpB() <= hb - 8, 2000))) break; // setup hit must land
      hb2 = H.hpB();
      await H.tap({ d: 1 }, 80); await H.tap({ r: 1 }, 80); await H.tap({ s: 1 }, 200); // fast motion inside the cancel window
      cancelOk = await until(() => H.hpB() <= hb2 - 14, 2500);
      if (!cancelOk && H.mpA() < 30) await H.buildMp(38);
    }
    T('hit cancels into signature wave (' + hb2 + '->' + H.hpB() + ')', cancelOk);
    H.done();
  } catch (e) { T('threw: ' + e.message, false); }
  srv.kill(); await wait(400);

  srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: '18125', AC_TEST_FAST: '1' }, stdio: 'ignore' });
  try {
    await wait(1200);
    const A = await conn('http://localhost:18125'); A.s.emit('join', { roomId: 'SF2' }); await until(() => A.ev.joined, 6000);
    const B = await conn('http://localhost:18125'); B.s.emit('join', { roomId: 'SF2' }); await until(() => B.ev.joined, 6000);
    A.s.emit('start', {}); await until(() => A.ev.started, 6000);
    const over = await until(() => { const st = A.states[A.states.length - 1]; return st && st.over === true; }, 25000);
    const st = A.states[A.states.length - 1];
    T('match ends after 2 round wins', over && st.winner === 0);
    T('wins recorded {0:2}', st && st.wins && st.wins[0] === 2);
    T('round counter advanced', st && st.rd === 2);
    A.s.disconnect(); B.s.disconnect();
  } catch (e) { T('part2 threw: ' + e.message, false); }
  srv.kill();
  console.log(`\nSF TEST: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
