// Regression for the 09:11 live bug: connect() threw ReferenceError (sio undeclared)
// -> every join/host silently died in a real browser. Run the REAL page script in a
// vm with DOM stubs + a fake socket.io, then drive connect() and the ?join= auto-join.
const fs=require('fs'), vm=require('vm');
const html=fs.readFileSync(__dirname+'/../index.html','utf8');
const js=html.match(/<script>([\s\S]*)<\/script>/)[1];

function makeEl(id){ return { id, value:'', textContent:'', style:{}, classList:{ _s:new Set(), add(c){this._s.add(c)}, remove(c){this._s.delete(c)}, toggle(c,f){ if(f===undefined)f=!this._s.has(c); f?this._s.add(c):this._s.delete(c); }, contains(c){return this._s.has(c)} }, dataset:{}, onclick:null, checked:false, getContext:()=>ctx2d, width:960, height:540 }; }
const ctx2d={ fillRect(){}, fillText(){}, beginPath(){}, arc(){}, fill(){}, stroke(){}, moveTo(){}, lineTo(){}, save(){}, restore(){}, translate(){}, clearRect(){}, drawImage(){}, ellipse(){}, scale(){}, createLinearGradient:()=>({addColorStop(){}}), createRadialGradient:()=>({addColorStop(){}}), set fillStyle(v){}, set strokeStyle(v){}, set font(v){}, set textAlign(v){}, set globalAlpha(v){}, set lineWidth(v){}, set globalCompositeOperation(v){} };
function buildWorld(search){
 const els={}; const listeners={};
 const fakeSocket={ handlers:{}, emitted:[], on(ev,fn){ this.handlers[ev]=fn; }, emit(ev,m){ this.emitted.push([ev,m]); }, disconnect(){} };
 const sandbox={
  console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, Math, JSON, Date, performance:{now:()=>Date.now()},
  location:{ protocol:'https:', host:'arena-clash-eqqg.onrender.com', origin:'https://arena-clash-eqqg.onrender.com', pathname:'/', search:search||'', href:'https://arena-clash-eqqg.onrender.com/'+(search||'') },
  navigator:{ clipboard:{ writeText(){} }, getGamepads:()=>[] },
  sessionStorage:{ _d:{}, getItem(k){return this._d[k]||null}, setItem(k,v){this._d[k]=v} },
  localStorage:{ _d:{}, getItem(k){return this._d[k]||null}, setItem(k,v){this._d[k]=v} },
  addEventListener:(t,f)=>{ (listeners[t]=listeners[t]||[]).push(f); },
  Image:class{ constructor(){ this.complete=false; this.naturalWidth=0; } },
  requestAnimationFrame:()=>{},
  io:(url,opts)=>{ sandbox.__lastIoUrl=url; return fakeSocket; },
  __fakeSocket:fakeSocket, __listeners:listeners,
 };
 sandbox.window=sandbox; sandbox.globalThis=sandbox;
 sandbox.document={ getElementById:(id)=>els[id]||(els[id]=makeEl(id)), createElement:()=>makeEl('script'), head:makeEl('head'), body:makeEl('body'), querySelectorAll:()=>[], addEventListener:()=>{} };
 sandbox.document.getElementById('cv').getContext=()=>ctx2d;
 // socket.io client script "loads" instantly: window.io already present -> loadSIO cb runs sync
 vm.createContext(sandbox);
 return { sandbox, els, fakeSocket };
}
let pass=0, fail=0; const T=(name,cond)=>{ console.log((cond?'PASS':'FAIL'), name); cond?pass++:fail++; };

// World 1: plain page, click 開房 -> connect() must NOT throw, must create socket, joined must render
try {
 const w=buildWorld('');
 vm.runInContext(js, w.sandbox);
 T('script loads clean (no missing-element / TDZ crash)', true);
 w.els['btnHost'].onclick(); if(w.fakeSocket.handlers['connect'])w.fakeSocket.handlers['connect']();
 T('btnHost -> io() called with server origin', w.sandbox.__lastIoUrl==='https://arena-clash-eqqg.onrender.com');
 T('join emitted to server', w.fakeSocket.emitted.some(e=>e[0]==='join'&&e[1].roomId&&e[1].roomId.length===4));
 w.fakeSocket.handlers['joined']({ seat:0, hostSeat:0, roomId:'ABCD', playerId:'p1', phase:'lobby', spectator:false });
 T('joined renders status (P1 Host)', /P1/.test(w.els['net'].textContent));
 T('menu overlay visible in lobby', w.els['menuOverlay'].style.display!=='none');
 // Host Start button must actually emit 'start' over Socket.IO (the 09:21 user bug: netSend dropped it)
 w.fakeSocket.emitted.length=0;
 w.els['btnStart'].onclick();
 T('btnStart emits start via socket.io', w.fakeSocket.emitted.some(e=>e[0]==='start'));
 vm.runInContext('netSend({type:"input",seq:7,inp:{l:1,a:0}})', w.sandbox);
 T('netSend routes input via socket.io', w.fakeSocket.emitted.some(e=>e[0]==='input'&&e[1].seq===7));
} catch(e){ T('world1 threw: '+e.message, false); }

// World 2: ?join=ZZ99 auto-join on load (the exact flow that died on the user's desktop)
try {
 const w=buildWorld('?join=ZZ99');
 vm.runInContext(js, w.sandbox); if(w.fakeSocket.handlers['connect'])w.fakeSocket.handlers['connect']();
 T('?join= auto-join emitted without crash', w.fakeSocket.emitted.some(e=>e[0]==='join'&&e[1].roomId==='ZZ99'));
} catch(e){ T('world2 threw: '+e.message, false); }

// World 3: ESC panel toggle + invite uses myRoomCode
try {
 const w=buildWorld('');
 vm.runInContext(js, w.sandbox);
 w.sandbox.toggleEsc();
 T('ESC panel opens', w.els['escPanel'].classList.contains('open'));
 w.sandbox.toggleEsc();
 T('ESC panel closes', !w.els['escPanel'].classList.contains('open'));
 w.els['btnInvite'].onclick();
 T('invite before hosting warns', /開咗房先/.test(w.els['net'].textContent));
} catch(e){ T('world3 threw: '+e.message, false); }

console.log(`\nUI REGRESSION: ${pass} pass, ${fail} fail`);
process.exit(fail?1:0);
