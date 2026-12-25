// Pool expansion round: the 12 new moves (4th option in every slot), picked via lobby presets.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (e) {} await wait(40); } return false; }
let pass = 0, fail = 0; const T = (n, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + n); ok ? pass++ : fail++; };
let srv = null, port = 19010, URL = '';
function conn(url) { return new Promise((res, rej) => { const s = io(url, { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined', 'started', 'error'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); setTimeout(() => rej(new Error('conn timeout')), 9000); }); }
const DEFS = [{ t2: 'whirlwind', s3: 'charge_slash', pj: 'sword' }, { t2: 'shadow_clone', s3: 'backstab', pj: 'shuriken' }, { t2: 'frost_ring', s3: 'meteor', pj: 'shadow' }, { t2: 'roar', s3: 'roar_charge', pj: 'qi' }];
async function match(roomId, seq, charA, charB, presetA, presetB) {
  if (srv) { srv.kill(); await wait(300); }
  port++; URL = 'http://localhost:' + port;
  srv = spawn('node', ['server-socketio.js'], { cwd: require('path').join(__dirname, '..'), env: { ...process.env, PORT: String(port), AC_TEST_SKIP_LOADOUT: '1' }, stdio: 'ignore' }); await wait(1100);
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(250); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(250); }
  if (presetA) { if (presetA.runes) { A.s.emit('runes', presetA.runes); const pa = { ...presetA }; delete pa.runes; A.s.emit('skills', { ...DEFS[charA || 0], ...pa }); } else A.s.emit('skills', { ...DEFS[charA || 0], ...presetA }); }
  if (presetB) { if (presetB.runes) { B.s.emit('runes', presetB.runes); const pb = { ...presetB }; delete pb.runes; B.s.emit('skills', { ...DEFS[charB === undefined ? 1 : charB], ...pb }); } else B.s.emit('skills', { ...DEFS[charB === undefined ? 1 : charB], ...presetB }); }
  await wait(200);
  A.s.emit('start', {});
  const started = await until(() => A.ev.started && B.ev.started, 8000);
  if (started) await until(() => A.states.length > 0, 4000);
  const st = () => A.states[A.states.length - 1];
  const H = { A, B, st, started, pA: () => st().players.find(p => p.seat === 0), pB: () => st().players.find(p => p.seat === 1),
    send(inp) { A.s.emit('input', { seq: ++seq.n, inp }); },
    sendB(inp) { B.s.emit('input', { seq: ++seq.n, inp }); },
    async park(dist) { const t0 = Date.now(); while (Date.now() - t0 < 9000) { const pa = H.pA(), pb = H.pB(); if (!pa || !pb) { await wait(50); continue; } const dx = (pb.x + 17) - (pa.x + 17); if (Math.abs(dx - dist) < 9 && pa.og) break; H.send(dx > dist ? { r: 1 } : { l: 1 }); await wait(45); } H.send({}); await wait(120); },
    async parkBTo(x) { const t0 = Date.now(); while (Date.now() - t0 < 9000) { const pb = H.pB(); if (Math.abs(pb.x - x) < 10 && pb.og) break; H.sendB(pb.x > x ? { l: 1 } : { r: 1 }); await wait(45); } H.sendB({}); await wait(120); },
    async tap(inp, ms) { H.send(inp); await wait(ms || 200); H.send({}); },
    async buildMp(n) { await H.park(50); const t0 = Date.now(); while (H.pA().mp < n && Date.now() - t0 < 25000) { H.send({ a: 1 }); await wait(160); H.send({}); await wait(230); } },
    done() { A.s.close(); B.s.close(); } };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // 1) knight dash_slash: steps in and cuts for 6 from outside whirlwind range
    { const H = await match('P41', seq, 0, 1, { t2: 'dash_slash', runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } });
      await H.buildMp(17); await H.park(115);
      const x0 = H.pA().x, hp0 = H.pB().hp; await H.tap({ t: 1 }, 180);
      const hit = await until(() => H.pB().hp < hp0, 2500);
      T('DASH_SLASH_HITS_6', hit && hp0 - H.pB().hp === 6); T('DASH_SLASH_STEPS_IN', H.pA().x > x0 + 45);
      H.done(); }
    // 2) knight skyfall: leaps, landing shockwave breaks guard for 13
    { const H = await match('P42', seq, 0, 1, { s3: 'skyfall', runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } });
      await H.buildMp(20); await H.park(130);
      const hp0 = H.pB().hp; await H.tap({ d: 1, t: 1 }, 180);
      const air = await until(() => H.pA().y < 400, 1500);
      const hit = await until(() => H.pB().hp < hp0, 3000);
      T('SKYFALL_LEAPS', air); T('SKYFALL_LANDING_13', hit && hp0 - H.pB().hp === 13);
      H.done(); }
    // 3) knight return_sword: 7 out, 7 back
    { const H = await match('P43', seq, 0, 1, { pj: 'return_sword', runes: { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] } }, { runes: { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] } });
      await H.buildMp(17); await H.park(210);
      const hp0 = H.pB().hp; await H.tap({ s: 1 }, 180);
      const total = await until(() => hp0 - H.pB().hp >= 14, 4000);
      T('RETURN_SWORD_DOUBLE_HIT (drop=' + (hp0 - H.pB().hp) + ')', total);
      H.done(); }
    // 4) assassin snake_trap: B walks in, takes 4 + poison ticks
    { const H = await match('P44', seq, 1, 0, { t2: 'snake_trap' });
      await H.buildMp(17); await H.parkBTo(800); // keep B parked at spawn
      // A retreats to x~350 and lays the trap
      const t0 = Date.now(); while (Date.now() - t0 < 8000 && Math.abs(H.pA().x - 350) > 12) { H.send(H.pA().x > 350 ? { l: 1 } : { r: 1 }); await wait(45); }
      H.send({}); await wait(150); await H.tap({ t: 1 }, 180);
      const trapX = H.pA().x + 17;
      const zoned = await until(() => (H.st().zn || []).some(z => z.k === 'trap'), 2000);
      T('TRAP_PLACED', zoned);
      // A steps away, B walks onto the trap
      const t1 = Date.now(); while (Date.now() - t1 < 6000 && Math.abs(H.pA().x - 200) > 12) { H.send({ l: 1 }); await wait(45); }
      H.send({}); const hp0 = H.pB().hp;
      await H.parkBTo(trapX - 17);
      const sprung = await until(() => H.pB().hp < hp0, 3000);
      const ticked = await until(() => hp0 - H.pB().hp >= 6, 5000);
      T('TRAP_SPRINGS_4', sprung && hp0 - H.pB().hp >= 4); T('TRAP_POISON_TICKS', ticked);
      H.done(); }
    // 5) assassin crow_dive: one diving cut for 14
    { const H = await match('P45', seq, 1, 0, { s3: 'crow_dive', runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } });
      await H.buildMp(20); await H.park(190);
      const hp0 = H.pB().hp; await H.tap({ d: 1, t: 1 }, 180);
      const hit = await until(() => H.pB().hp < hp0, 3000);
      T('CROW_DIVE_HITS_14', hit && hp0 - H.pB().hp === 14);
      H.done(); }
    // 6) assassin blast_kunai: sticks, THEN explodes for 10 (delayed)
    { const H = await match('P46', seq, 1, 0, { pj: 'blast_kunai', runes: { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] } }, { runes: { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] } });
      await H.buildMp(17); await H.park(240);
      const hp0 = H.pB().hp; const castAt = Date.now(); await H.tap({ s: 1 }, 180);
      let boomAt = 0; const hit = await until(() => { if (H.pB().hp < hp0) { boomAt = Date.now(); return true; } return false; }, 4000);
      T('BLAST_KUNAI_EXPLODES_10', hit && hp0 - H.pB().hp === 10); T('BLAST_KUNAI_IS_DELAYED (' + (boomAt - castAt) + 'ms)', boomAt - castAt >= 500);
      H.done(); }
    // 7) mage frost_mist: zone appears, standing in it keeps B slowed
    { const H = await match('P47', seq, 2, 0, { t2: 'frost_mist' });
      await H.buildMp(12); await H.park(185);
      await H.tap({ t: 1 }, 180);
      const zoned = await until(() => (H.st().zn || []).some(z => z.k === 'mist'), 2000);
      const slowed = await until(() => H.pB().sl === 1, 3500);
      T('MIST_ZONE_UP', zoned); T('MIST_SLOWS_INSIDE', slowed);
      H.done(); }
    // 8) mage volt_pierce: instant beam, 10 at long range on the same level
    { const H = await match('P48', seq, 2, 0, { s3: 'volt_pierce', runes: { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] } });
      await H.buildMp(20); await H.park(500);
      const hp0 = H.pB().hp; const castAt = Date.now(); await H.tap({ d: 1, t: 1 }, 180);
      let hitAt = 0; const hit = await until(() => { if (H.pB().hp < hp0) { hitAt = Date.now(); return true; } return false; }, 2000);
      T('VOLT_PIERCE_HITS_10', hit && hp0 - H.pB().hp === 10); T('VOLT_PIERCE_IS_INSTANT (' + (hitAt - castAt) + 'ms)', hitAt - castAt < 700);
      H.done(); }
    // 9) mage seeker: fired mid-jump, the orb bends down and finds B for 9
    { const H = await match('P49', seq, 2, 0, { pj: 'seeker', runes: { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] } });
      await H.buildMp(17); await H.park(470);
      const hp0 = H.pB().hp;
      H.send({ j: 1 }); await wait(170); H.send({}); await wait(60);
      await H.tap({ s: 1 }, 150);
      const sawSeeker = await until(() => (H.st().projs || []).some(p => p.k === 'seeker'), 1500);
      const hit = await until(() => H.pB().hp < hp0, 4500);
      T('SEEKER_FIRES', sawSeeker); T('SEEKER_HOMES_IN_9', hit && hp0 - H.pB().hp === 9);
      H.done(); }
    // 10) brute grab_slam: grabbed flag shows, slam lands 9, victim ends at his front
    { const H = await match('P410', seq, 3, 0, { t2: 'grab_slam', runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } });
      await H.buildMp(17); await H.park(46);
      const hp0 = H.pB().hp; await H.tap({ t: 1 }, 180);
      const grabbed = await until(() => H.pB().gr === 1, 1500);
      const slammed = await until(() => H.pB().hp < hp0, 2500);
      T('GRAB_HOLDS', grabbed); T('GRAB_SLAM_9', slammed && hp0 - H.pB().hp === 9);
      T('GRAB_ENDS_CLOSE', Math.abs(H.pB().x - H.pA().x) < 95);
      H.done(); }
    // 11) brute vortex: 5 on cast, then the pull drags B in while B does nothing
    { const H = await match('P411', seq, 3, 0, { s3: 'vortex', runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } });
      await H.buildMp(20); await H.park(115);
      const hp0 = H.pB().hp, bx0 = H.pB().x; await H.tap({ d: 1, t: 1 }, 180);
      const hit = await until(() => H.pB().hp < hp0, 2000);
      await wait(1100);
      T('VORTEX_CAST_5 (drop=' + (hp0 - H.pB().hp) + ')', hit && hp0 - H.pB().hp === 5);
      T('VORTEX_PULLS_IN (moved=' + (bx0 - H.pB().x) + ')', bx0 - H.pB().x >= 35);
      H.done(); }
    // 12) brute sky_rocks: three rocks go up, at least one comes down on B
    { const H = await match('P412', seq, 3, 0, { pj: 'sky_rocks' });
      await H.buildMp(17); await H.park(175);
      const hp0 = H.pB().hp; await H.tap({ s: 1 }, 180);
      const saw3 = await until(() => (H.st().projs || []).filter(p => p.k === 'rock').length >= 2, 1500);
      const hit = await until(() => H.pB().hp < hp0, 4000);
      T('SKY_ROCKS_LAUNCH', saw3); T('SKY_ROCKS_HIT (drop=' + (hp0 - H.pB().hp) + ')', hit && hp0 - H.pB().hp >= 4);
      H.done(); }
  } catch (e) { console.log('ERR', e.message); fail++; }
  if (srv) srv.kill();
  console.log(`POOL4 SUITE: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
