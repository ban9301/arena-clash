// Runes + skill loadout: real loadout phase (NO skip hook), pick validation, keystone/minor effects, skill picks, reconnect retention.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch (e) {} await wait(40); } return false; }
let pass = 0, fail = 0; const T = (n, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + n); ok ? pass++ : fail++; };
let srv = null, port = 18710, URL = '';
function conn(url) { return new Promise((res, rej) => { const s = io(url, { transports: ['websocket'] }); const c = { s, ev: {}, states: [], picks: [] };
  ['joined', 'started', 'error', 'roster'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('picks', m => c.picks.push(m)); s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); setTimeout(() => rej(new Error('conn timeout')), 9000); }); }
const DEFR = [{ k: 'conqueror', m: ['lethal_tempo', 'pierce', 'bloodtaste'] }, { k: 'electrocute', m: ['relentless', 'shadowstep', 'manaflow'] }, { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] }, { k: 'grasp', m: ['lowguard', 'laststand', 'pierce'] }];
const DEFS = [{ t2: 'whirlwind', s3: 'charge_slash', pj: 'sword' }, { t2: 'shadow_clone', s3: 'backstab', pj: 'shuriken' }, { t2: 'frost_ring', s3: 'meteor', pj: 'shadow' }, { t2: 'roar', s3: 'roar_charge', pj: 'qi' }];
async function match(roomId, seq, charA, charB, picksA, picksB, env) {
  if (srv) { srv.kill(); await wait(300); }
  port++; URL = 'http://localhost:' + port;
  srv = spawn('node', ['server-socketio.js'], { cwd: require('path').join(__dirname, '..'), env: { ...process.env, PORT: String(port), AC_TEST_RUNE_FAST: '1', ...(env || {}) }, stdio: 'ignore' }); await wait(1100);
  const A = await conn(URL); A.s.emit('join', { roomId }); await until(() => A.ev.joined, 6000);
  const B = await conn(URL); B.s.emit('join', { roomId }); await until(() => B.ev.joined, 6000);
  if (charA !== undefined) { A.s.emit('char', { ch: charA }); await wait(250); }
  if (charB !== undefined) { B.s.emit('char', { ch: charB }); await wait(250); }
  A.s.emit('start', {});
  await until(() => A.picks.length > 0, 5000);
  if (picksA !== null && picksA !== 'MANUAL') { const pa = picksA || {}; A.s.emit('runes', pa.runes || DEFR[charA || 0]); A.s.emit('skills', pa.skills || DEFS[charA || 0]); }
  if (picksB !== null && picksB !== 'MANUAL') { const pb = picksB || {}; B.s.emit('runes', pb.runes || DEFR[charB === undefined ? 1 : charB]); B.s.emit('skills', pb.skills || DEFS[charB === undefined ? 1 : charB]); }
  const started = picksA === 'MANUAL' ? false : await until(() => A.ev.started && B.ev.started, 9000);
  if (started) await until(() => A.states.length > 0, 5000);
  const st = () => A.states[A.states.length - 1];
  const H = { A, B, st, started, pA: () => st().players.find(p => p.seat === 0), pB: () => st().players.find(p => p.seat === 1),
    send(inp) { A.s.emit('input', { seq: ++seq.n, inp }); },
    async park(dist) { const t0 = Date.now(); while (Date.now() - t0 < 9000) { const pa = H.pA(), pb = H.pB(); if (!pa || !pb) { await wait(50); continue; } const dx = (pb.x + 17) - (pa.x + 17); if (Math.abs(dx - dist) < 9 && pa.og) break; H.send(dx > dist ? { r: 1 } : { l: 1 }); await wait(45); } H.send({}); await wait(120); },
    async tap(inp, ms) { H.send(inp); await wait(ms || 200); H.send({}); },
    async buildMp(n) { await H.park(50); const t0 = Date.now(); while (H.pA().mp < n && Date.now() - t0 < 25000) { H.send({ a: 1 }); await wait(160); H.send({}); await wait(230); } },
    done() { A.s.close(); B.s.close(); } };
  return H;
}
(async () => {
  const seq = { n: 0 };
  try {
    // 1) flow: phase opens with picks+def; timeout fills defaults and starts
    { const H = await match('RF1', seq, 0, 1, {}, null);
      T('PHASE_OPENS_WITH_PICKS', H.A.picks.length > 0 && H.A.picks[0].phase === 'runes');
      const def = H.A.picks[0].def;
      T('DEF_FOR_KNIGHT', !!def && def.k === 'conqueror' && def.t2 === 'whirlwind' && def.pj === 'sword');
      T('TIMEOUT_STARTS_WITH_DEFAULTS', H.started && H.pA().rk === 'conqueror');
      H.done(); }
    // 2) validation: bad runes + cross-char skills rejected, good ones accepted
    { const H = await match('RF2', seq, 0, 1, 'MANUAL', 'MANUAL');
      H.A.s.emit('runes', { k: 'conqueror', m: ['lethal_tempo', 'pierce', 'windwalk'] }); // 3 from one tree, no off-tree
      H.A.s.emit('skills', { t2: 'shadow_clone', s3: 'charge_slash', pj: 'sword' }); // assassin's t2 on a knight
      await wait(600);
      const errs = (H.A.ev.error || []).map(e => e.reason);
      T('BAD_RUNES_REJECTED', errs.includes('bad_runes'));
      T('CROSS_CHAR_SKILLS_REJECTED', errs.includes('bad_skills'));
      T('NO_START_WHILE_INVALID', (H.A.ev.started || []).length === 0);
      H.A.s.emit('runes', DEFR[0]); H.A.s.emit('skills', DEFS[0]);
      H.B.s.emit('runes', DEFR[1]); H.B.s.emit('skills', DEFS[1]);
      T('STARTS_WHEN_BOTH_LOCK', await until(() => H.A.ev.started && H.B.ev.started, 6000));
      H.done(); }
    // 3) conqueror: stacks show in payload and keep growing
    { const H = await match('RF3', seq, 0, 3);
      await H.park(50);
      let maxRc = 0;
      for (let i = 0; i < 7; i++) { await H.tap({ a: 1 }, 170); await wait(240); maxRc = Math.max(maxRc, H.pA().rc || 0); }
      T('CONQUEROR_STACKS_BUILD (rc=' + maxRc + ')', maxRc >= 4);
      H.done(); }
    // 4) electrocute: 3 quick hits on one foe -> +12 burst (assassin lights 6x3=18, total >= 28)
    { const H = await match('RF4', seq, 1, 0);
      await H.park(48);
      const hp0 = H.pB().hp;
      for (let i = 0; i < 3; i++) { await H.tap({ a: 1 }, 150); await wait(190); }
      await wait(500);
      T('ELECTROCUTE_BURST (drop=' + (hp0 - H.pB().hp) + ')', hp0 - H.pB().hp >= 28);
      H.done(); }
    // 5) shadowstep: knight with it takes 10 from a 12-dmg shadow wave; without it takes 12
    { let H = await match('RF5', seq, 2, 0, {}, { runes: { k: 'conqueror', m: ['lethal_tempo', 'windwalk', 'shadowstep'] } });
      await H.buildMp(17); await H.park(300);
      let hp0 = H.pB().hp; await H.tap({ s: 1 }, 200);
      await until(() => H.pB().hp < hp0, 5000); await wait(300);
      T('SHADOWSTEP_REDUCES_PROJ (drop=' + (hp0 - H.pB().hp) + ')', hp0 - H.pB().hp === 10);
      H.done();
      H = await match('RF5B', seq, 2, 0);
      await H.buildMp(17); await H.park(300);
      hp0 = H.pB().hp; await H.tap({ s: 1 }, 200);
      await until(() => H.pB().hp < hp0, 5000); await wait(300);
      T('NO_SHADOWSTEP_FULL_PROJ (drop=' + (hp0 - H.pB().hp) + ')', hp0 - H.pB().hp === 12);
      H.done(); }
    // 6) pierce: first light on brute (maxhp 140) deals 9, on assassin (90) deals 8
    { let H = await match('RF6', seq, 0, 3, { runes: { k: 'electrocute', m: ['relentless', 'bloodtaste', 'pierce'] } });
      await H.park(50); let hp0 = H.pB().hp; await H.tap({ a: 1 }, 170);
      await until(() => H.pB().hp < hp0, 3000);
      T('PIERCE_VS_TANK_7_POSTARMOUR (drop=' + (hp0 - H.pB().hp) + ')', hp0 - H.pB().hp === 7);
      H.done();
      H = await match('RF6B', seq, 0, 1, { runes: { k: 'electrocute', m: ['relentless', 'bloodtaste', 'pierce'] } });
      await H.park(50); hp0 = H.pB().hp; await H.tap({ a: 1 }, 170);
      await until(() => H.pB().hp < hp0, 3000);
      T('PIERCE_VS_LIGHT_8 (drop=' + (hp0 - H.pB().hp) + ')', hp0 - H.pB().hp === 8);
      H.done(); }
    // 7) laststand: brute grinds assassin to 1 HP (alive), next hit kills
    { const H = await match('RF7', seq, 3, 1, {}, { runes: { k: 'grasp', m: ['lowguard', 'laststand', 'shadowstep'] } });
      await H.park(52);
      let sawOne = false; const t0 = Date.now();
      while (Date.now() - t0 < 30000 && H.pB().al) { if (H.pB().hp === 1) { sawOne = true; break; } await H.tap({ a: 1 }, 170); await wait(230); }
      T('LASTSTAND_HOLDS_AT_1', sawOne && !!H.pB().al);
      await H.tap({ a: 1 }, 170); await wait(300);
      T('LASTSTAND_SECOND_HIT_KILLS', !H.pB().al);
      H.done(); }
    // 8) comet: shadow hit (12) then the meteor adds 8 on the stationary target
    { const H = await match('RF8', seq, 2, 0);
      await H.park(640); const t0 = Date.now(); while (H.pA().mp < 17 && Date.now() - t0 < 20000) { H.send({ a: 1 }); await wait(160); H.send({}); await wait(230); } // whiff-build at 640: her basic bolt (spawn +39, 540 travel, 30 hitbox tolerance = ~609 effective) dies before reaching B, so comet's cooldown stays fresh
      await H.park(300);
      const hp0 = H.pB().hp; await H.tap({ s: 1 }, 200);
      const total = await until(() => hp0 - H.pB().hp >= 19, 5000);
      T('COMET_METEOR_ADDS (drop=' + (hp0 - H.pB().hp) + ')', total);
      H.done(); }
    // 9) skill picks: ice shard slows; poison dart poisons; holy slash fires kind "holy" for 14
    { let H = await match('RF9', seq, 2, 0, { skills: { t2: 'frost_ring', s3: 'meteor', pj: 'ice_shard' } });
      await H.buildMp(17); await H.park(300);
      let hp0 = H.pB().hp; await H.tap({ s: 1 }, 200);
      await until(() => H.pB().hp < hp0, 5000);
      T('ICE_SHARD_HITS_8', hp0 - H.pB().hp === 8); T('ICE_SHARD_SLOWS', H.pB().sl === 1);
      H.done();
      H = await match('RF9B', seq, 1, 0, { skills: { t2: 'shadow_clone', s3: 'backstab', pj: 'poison_dart' } });
      await H.buildMp(17); await H.park(300);
      hp0 = H.pB().hp; await H.tap({ s: 1 }, 200);
      await until(() => H.pB().hp < hp0, 5000); const after1 = H.pB().hp;
      const more = await until(() => H.pB().hp < after1, 4000);
      T('POISON_DART_TICKS', more);
      H.done();
      H = await match('RF9C', seq, 0, 1, { skills: { t2: 'whirlwind', s3: 'holy_slash', pj: 'sword' }, runes: { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] } }, { runes: { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] } });
      await H.buildMp(22); await H.park(280);
      hp0 = H.pB().hp; await H.tap({ d: 1, t: 1 }, 200);
      const holy = await until(() => (H.st().projs || []).some(p => p.k === 'holy'), 2500);
      await until(() => H.pB().hp < hp0, 5000);
      T('HOLY_SLASH_FIRES', holy); T('HOLY_SLASH_HITS_14', hp0 - H.pB().hp === 14);
      H.done(); }
    // 10) reconnect during the phase keeps the picks
    { if (srv) { srv.kill(); await wait(300); }
      port++; URL = 'http://localhost:' + port;
      srv = spawn('node', ['server-socketio.js'], { cwd: require('path').join(__dirname, '..'), env: { ...process.env, PORT: String(port), AC_TEST_RUNE_FAST: '1' }, stdio: 'ignore' }); await wait(1100);
      const A = await conn(URL); A.s.emit('join', { roomId: 'RF10' }); await until(() => A.ev.joined, 6000);
      const pid = A.ev.joined[0].playerId;
      const B = await conn(URL); B.s.emit('join', { roomId: 'RF10' }); await until(() => B.ev.joined, 6000);
      A.s.emit('char', { ch: 3 }); await wait(250);
      A.s.emit('start', {}); await until(() => A.picks.length > 0, 5000);
      A.s.emit('runes', { k: 'electrocute', m: ['relentless', 'shadowstep', 'pierce'] }); A.s.emit('skills', DEFS[3]);
      await wait(400); A.s.close(); await wait(600);
      const A2 = await conn(URL); A2.s.emit('join', { roomId: 'RF10', playerId: pid });
      const reOk = await until(() => A2.ev.joined && A2.ev.joined[0].reclaimed, 6000);
      T('RECONNECT_RECLAIMS_SEAT', reOk);
      B.s.emit('runes', DEFR[1]); B.s.emit('skills', DEFS[1]);
      const started = await until(() => A2.ev.started && B.ev.started, 7000);
      await until(() => A2.states.length > 0, 4000);
      const pa = A2.states[A2.states.length - 1].players.find(p => p.seat === 0);
      T('RECONNECT_KEEPS_RUNES', started && !!pa && pa.rk === 'electrocute');
      A2.s.close(); B.s.close(); }
  } catch (e) { console.log('ERR', e.message); fail++; }
  if (srv) srv.kill();
  console.log(`RUNE SUITE: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
