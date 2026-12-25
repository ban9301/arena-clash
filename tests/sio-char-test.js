const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await wait(70); } return false; }
function conn() { return new Promise((res, rej) => { const s = io('http://localhost:18126', { transports: ['websocket'] }); const c = { s, ev: {}, states: [] };
  ['joined','roster','started'].forEach(e => s.on(e, m => { (c.ev[e] = c.ev[e] || []).push(m); }));
  s.on('state', m => c.states.push(m)); s.on('connect', () => res(c)); s.on('connect_error', rej); setTimeout(() => rej(new Error('timeout')), 8000); }); }
(async () => {
  const srv = spawn('node', ['server-socketio.js'], { env: { ...process.env, PORT: '18126' }, stdio: 'ignore' });
  await wait(1200);
  const A = await conn(); A.s.emit('join', { roomId: 'CHAR' }); await until(() => A.ev.joined, 6000);
  const B = await conn(); B.s.emit('join', { roomId: 'CHAR' }); await until(() => B.ev.joined, 6000);
  A.s.emit('char', { ch: 3 }); // seat 0 picks 蛮獸
  const rosterOk = await until(() => { const r = B.ev.roster[B.ev.roster.length - 1]; return r && r.players.find(p => p.seat === 0).ch === 3; }, 5000);
  console.log('ROSTER_CHAR', rosterOk ? 'PASS' : 'FAIL');
  A.s.emit('start', {});
  const ok = await until(() => { const st = A.states[A.states.length - 1]; return st && st.players.length === 2; }, 6000);
  const p0 = A.states[A.states.length - 1].players.find(p => p.seat === 0);
  console.log('STATE_CHAR', ok && p0.ch === 3 && p0.maxhp === 140 ? 'PASS' : 'FAIL', JSON.stringify(p0));
  A.s.disconnect(); B.s.disconnect(); srv.kill(); process.exit(0);
})().catch(e => { console.log('ERR', e.message); process.exit(1); });
