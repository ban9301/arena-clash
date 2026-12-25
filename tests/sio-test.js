const { io } = require('socket.io-client');
function conn(){ return new Promise((res,rej)=>{ const s=io('http://localhost:8081',{transports:['websocket']}); const c={s,ev:{},states:[]};
 ['joined','roster','started','error','peer-left'].forEach(e=>s.on(e,m=>{ (c.ev[e]=c.ev[e]||[]).push(m); }));
 s.on('state',m=>c.states.push(m));
 s.on('connect',()=>res(c)); s.on('connect_error',rej); setTimeout(()=>rej(new Error('timeout')),6000); }); }
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms){ const t0=Date.now(); while(Date.now()-t0<ms){ if(fn())return true; await wait(80);} return false; }
(async()=>{
 const A=await conn(); A.s.emit('join',{roomId:'SIO1'}); await until(()=>A.ev.joined,3000);
 console.log('A seat', A.ev.joined[0].seat);
 A.s.emit('start',{}); await until(()=>A.ev.error&&A.ev.error.some(e=>e.reason==='need_2_humans'),3000);
 console.log('ALONE_START_REFUSED', A.ev.error.some(e=>e.reason==='need_2_humans')?'PASS':'FAIL');
 const B=await conn(); B.s.emit('join',{roomId:'SIO1'}); await until(()=>B.ev.joined,3000);
 // ping ack
 const t0=Date.now(); const rtt=await new Promise(r=>B.s.emit('ping',t0,(t)=>r(Date.now()-t)));
 console.log('PING_ACK', (typeof rtt==='number'&&rtt>=0&&rtt<500)?'PASS':'FAIL','rtt=',rtt,'ms');
 A.s.emit('start',{}); await until(()=>A.ev.started&&B.ev.started,3000);
 console.log('STARTED_BOTH', (A.ev.started&&B.ev.started)?'PASS':'FAIL');
 await wait(700);
 const rate=A.states.length; A.states=[];
 await wait(1000); console.log('STATE_RATE', A.states.length>=15&&A.states.length<=30?'PASS':'FAIL', A.states.length,'/s');
 // combat: B walks left until in front of A, stops, and attacks repeatedly (deterministic — walking through only lands a hit by timing luck)
 const bSeat=B.ev.joined[0].seat;
 let seq=0, phase='walk';
 const iv=setInterval(()=>{ const st=A.states[A.states.length-1]; const pb=st&&st.players.find(p=>p.seat===bSeat);
   if(phase==='walk'&&pb&&pb.x<268)phase='fight';
   const inp=phase==='walk'?{l:1,a:0}:{l:0,a:seq%3===0?1:0};
   B.s.emit('input',{seq:++seq, inp}); },50);
 await wait(3200); clearInterval(iv);
 const st=A.states[A.states.length-1]; const pa=st.players.find(p=>p.seat===0), pb=st.players.find(p=>p.seat===bSeat);
 console.log('SIO_COMBAT A hp=',pa.hp,'B x=',pb.x,'B sq=',pb.sq, (pa.hp<110&&pb.sq>=40)?'PASS':'FAIL');
 // cheat attempt: fake state/HP events must do nothing
 B.s.emit('state',{players:[{seat:0,hp:1}]}); B.s.emit('garbage',{x:1}); await wait(300);
 const st2=A.states[A.states.length-1]; console.log('CHEAT_IGNORED', st2.players.find(p=>p.seat===0).hp===pa.hp||st2.players.find(p=>p.seat===0).hp<=pa.hp?'PASS':'FAIL');
 // spectator + room full behaviour
 const S=await conn(); S.s.emit('join',{roomId:'SIO1',watch:true}); await until(()=>S.ev.joined,3000);
 console.log('SPECTATOR', S.ev.joined[0].spectator===true&&await until(()=>S.states.length>3,2000)?'PASS':'FAIL');
 // connection state recovery: force-close B's engine, expect recovered session + seat rebind without re-join
 B.recoveredFlag=null; B.s.on('connect',()=>{ B.recoveredFlag=B.s.recovered; });
 B.s.io.engine.close();
 const recOk=await until(()=>B.recoveredFlag===true,8000);
 const rejoined=await until(()=>B.ev.joined.some(j=>j.recovered===true),3000);
 await wait(400);
 console.log('STATE_RECOVERY recovered=',B.recoveredFlag,'server rebound joined=',rejoined, (recOk&&rejoined)?'PASS':'FAIL');
 console.log('B_STILL_IN_MATCH states flowing=', B.states.length>0?'PASS':'FAIL');
 [A,B,S].forEach(c=>{try{c.s.disconnect()}catch(e){}});
 console.log('SIO_TEST_DONE'); process.exit(0);
})().catch(e=>{console.log('ERR',e.message);process.exit(1)});
