const { io } = require('socket.io-client');
function conn(){ return new Promise((res,rej)=>{ const s=io('http://localhost:8081',{transports:['websocket']}); const c={s,ev:{},states:[]};
 ['joined','roster','started','error','peer-left'].forEach(e=>s.on(e,m=>{ (c.ev[e]=c.ev[e]||[]).push(m); }));
 s.on('state',m=>c.states.push(m));
 s.on('connect',()=>res(c)); s.on('connect_error',rej); setTimeout(()=>rej(new Error('timeout')),6000); }); }
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms){ const t0=Date.now(); while(Date.now()-t0<ms){ if(fn())return true; await wait(80);} return false; }
(async()=>{
 const cs=[];
 for(let i=0;i<4;i++){ const c=await conn(); c.s.emit('join',{roomId:'FOUR1'}); await until(()=>c.ev.joined,3000); cs.push(c); }
 const seats=cs.map(c=>c.ev.joined[0].seat).sort();
 console.log('SEATS_0_TO_3', JSON.stringify(seats)==='[0,1,2,3]'?'PASS':'FAIL', JSON.stringify(seats));
 // 5th human refused
 const E=await conn(); E.s.emit('join',{roomId:'FOUR1'}); await until(()=>E.ev.error&&E.ev.error.some(e=>e.reason==='room_full'),3000);
 console.log('FIFTH_REFUSED', E.ev.error&&E.ev.error.some(e=>e.reason==='room_full')?'PASS':'FAIL');
 // non-host start refused, host starts
 cs[2].s.emit('start',{}); await wait(400);
 console.log('NONHOST_REFUSED', !cs[0].ev.started?'PASS':'FAIL');
 cs[0].s.emit('start',{}); await until(()=>cs.every(c=>c.ev.started),3000);
 console.log('ALL4_STARTED', cs.every(c=>c.ev.started)?'PASS':'FAIL');
 await wait(600);
 // everyone holds a different direction; each player must move on ALL clients' views identically
 let seqs=[0,0,0,0];
 const dirs=[{r:1},{l:1},{r:1},{l:1}];
 const iv=setInterval(()=>{ cs.forEach((c,i)=>c.s.emit('input',{seq:++seqs[i],inp:dirs[i]})); },50);
 await wait(1200); clearInterval(iv);
 // sync consistency: take the latest state each client received; player positions/HP must match across all 4 views
 const views=cs.map(c=>{ const st=c.states[c.states.length-1]; return st.players.map(p=>[p.seat,p.x,p.hp].join(':')).join('|'); });
 const allSame=views.every(v=>v===views[0]);
 console.log('SYNC_CONSISTENT_ACROSS_4', allSame?'PASS':'FAIL');
 if(!allSame) views.forEach((v,i)=>console.log(' view',i,v));
 const st=cs[0].states[cs[0].states.length-1];
 console.log('ALL_MOVED', st.players.every(p=>p.x!==[200,650,1150,1600][p.seat])?'PASS':'FAIL', JSON.stringify(st.players.map(p=>[p.seat,p.x])));
 console.log('NO_AI_PLAYERS', st.players.every(p=>p.kd==='human')&&st.players.length===4?'PASS':'FAIL');
 // one player leaves mid-match: match continues for the rest (3 humans remain)
 cs[3].s.disconnect(); await wait(600);
 const st2=cs[0].states[cs[0].states.length-1];
 console.log('MATCH_CONTINUES_AFTER_LEAVE', st2&&cs[0].states.length>5?'PASS':'FAIL');
 cs.forEach(c=>{try{c.s.disconnect()}catch(e){}}); try{E.s.disconnect()}catch(e){}
 console.log('SIO_4P_DONE'); process.exit(0);
})().catch(e=>{console.log('ERR',e.message);process.exit(1)});
