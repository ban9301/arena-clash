// Local-2P protocol test: mirrors exactly what the page now does for 本地雙人 —
// P1 connects and joins a fresh room; a SECOND connection joins the same room with its own
// playerId (P2); P2 picks a char, rides default skills when 'picks' arrives; host starts;
// both seats stream inputs; P2 (assassin) must land the NEW chain （快斬 6 -> 雙牙） on P1 —
// proving local 2P now runs on the server engine with the full new moveset.
const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const PORT = 19211;
const env = { ...process.env, PORT: String(PORT) }; // NOTE: no SKIP_LOADOUT — the real picks flow must run
const srv = spawn('node', ['server-socketio.js'], { cwd: __dirname + '/..', env, stdio: 'ignore' });
const URL = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
function client(pid) {
  const s = io(URL, { transports: ['websocket'] });
  const c = { s, st: null, cur: {}, iv: null, seat: -1 };
  s.on('state', m => c.st = m);
  c.stream = () => { c.iv = setInterval(() => s.emit('input', { seq: Date.now(), inp: c.cur }), 50); };
  c.set = o => { c.cur = o; };
  return c;
}
(async () => {
  await sleep(900);
  const room = 'LOC2' + Math.floor(Math.random() * 90 + 10);
  const P1 = client(), P2 = client();
  let p2Seat = -1;
  P2.s.on('joined', m => { p2Seat = m.seat; P2.s.emit('char', { ch: 1 }); }); // assassin
  P2.s.on('picks', () => { P2.s.emit('skills', { t2: 'shadow_clone', s3: 'backstab', pj: 'shuriken' }); }); // rides defaults like the page
  P1.s.emit('join', { roomId: room }); await sleep(300);
  P2.s.emit('join', { roomId: room, playerId: 'p2-testpid' }); await sleep(400);
  ok(p2Seat === 1, `P2 took seat 1 (got ${p2Seat})`);
  P1.s.emit('char', { ch: 0 });
  const CLEAN = { k: 'electrocute', m: ['relentless', 'bloodtaste', 'manaflow'] };
  P1.s.emit('runes', CLEAN); P2.s.emit('runes', { k: 'comet', m: ['manaflow', 'slowburn', 'shadowstep'] }); await sleep(150); // clean pages: exact-damage asserts (assassin's DEFAULT page is electrocute — its +12 third-hit bonus is the sealed system working as designed, not a local2 bug)
  P1.s.emit('start', {}); await sleep(400);
  // P1 (host) confirms his own picks via the panel equivalent
  P1.s.emit('skills', { t2: 'whirlwind', s3: 'charge_slash', pj: 'sword' });
  for (let i = 0; i < 30 && !P1.st; i++) await sleep(150);
  ok(!!P1.st, 'match started after both seats sent skills (no 30 s stall)');
  P1.stream(); P2.stream(); P1.set({}); P2.set({});
  const P = (c, i) => c.st.players.find(p => p.seat === i);
  // P2 walks toward P1 and stops at assassin light range
  for (let i = 0; i < 90; i++) { const a = P(P2, 1), b = P(P2, 0); const dx = b.x - a.x; if (Math.abs(dx) <= 46 && Math.abs(dx) > 5) break; P2.set(dx > 0 ? { r: 1 } : { l: 1 }); await sleep(90); }
  P2.set({}); await sleep(250);
  const hp0 = P(P1, 0).hp;
  async function pulse2() { P2.set({ a: 1 }); await sleep(65); P2.set({ a: 0 }); await sleep(65); }
  async function drop(c, seat, from, settle = 140) { let last = from, st = 0; for (let t = 0; t < 1200; t += 50) { await sleep(50); const hp = P(c, seat).hp; if (hp < last) { last = hp; st = 0; } else if (last < from) { st += 50; if (st >= settle) break; } } return from - last; }
  await pulse2(); const d1 = await drop(P1, 0, hp0);
  const h1 = P(P1, 0).hp; await pulse2(); const d2 = await drop(P1, 0, h1);
  ok(d1 === 6, `P2 assassin light = 6 (got ${d1})`);
  ok(d2 === 8, `P2 assassin chain stage 2 雙牙 = 8 (got ${d2}) — NEW chain live in local 2P`);
  P1.s.close(); P2.s.close();
  console.log(`LOCAL2: ${pass} pass, ${fail} fail`);
  srv.kill(); process.exit(fail ? 1 : 0);
})().catch(e => { console.log('ERR', e.message); srv.kill(); process.exit(1); });
