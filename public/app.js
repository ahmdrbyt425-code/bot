let token=localStorage.getItem("adminToken");
const $=s=>document.querySelector(s);
const api=async(path,options={})=>{const r=await fetch(path,{...options,headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`,...(options.headers||{})}});const d=await r.json();if(!r.ok)throw new Error(d.error||"Request failed");return d};
function showApp(){ $("#login").classList.add("hidden");$("#app").classList.remove("hidden");refreshCore();scanTokens();refreshPaperEngine();refreshMarketChart(); }
async function login(e){e.preventDefault();try{const d=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:$("#password").value})}).then(r=>r.json());if(!d.token)throw new Error(d.error||"Login failed");token=d.token;localStorage.setItem("adminToken",token);showApp()}catch(x){$("#loginError").textContent=x.message}}
function logout(){localStorage.removeItem("adminToken");token=null;location.reload()}
async function refreshCore(){try{const h=await fetch("/api/health").then(r=>r.json());$("#systemStatus").textContent=h.multiTokenPaperReady?"Neon database ready · Jupiter market services configured":"Database: "+(h.multiTokenPaperReason||"not ready");await refreshPaperEngine()}catch(e){$("#systemStatus").textContent=e.message}}
async function scanTokens(){const target=$("#tokenScan");$("#scanState").textContent="Querying Jupiter…";target.innerHTML='<div class="signal muted">Loading token verification, prices and executable quote analysis…</div>';try{const d=await api("/api/multi-token/analysis");const rows=d.analyses||[];renderQuickMarkets(rows);$("#assetCount").textContent=rows.length;$("#bestCandidate").textContent=d.bestOpportunity?.symbol||"None";target.innerHTML=rows.map(x=>{const ok=Boolean(x.eligible);const details=ok?`Signal after quote costs: ${Number(x.signalAfterCostsPct||0).toFixed(3)}% · momentum: ${Number(x.momentum1hPct||0).toFixed(3)}% · impact: ${Number(x.impactPct||0).toFixed(3)}%`:String(x.reason||"Filtered");return `<div class="signal"><div class="signal-top"><strong>${escapeHtml(x.symbol)}</strong><span class="${ok?"good":"muted"}">${ok?"Eligible for paper evaluation":"Filtered"}</span></div><div class="muted mt-2">${escapeHtml(details)}</div></div>`}).join("")||'<div class="signal muted">No market results returned.</div>';$("#scanState").textContent="Jupiter scan complete · "+new Date().toLocaleTimeString()}catch(e){target.innerHTML=`<div class="signal warn">${escapeHtml(e.message)}</div>`;$("#scanState").textContent="Scan unavailable"}}

function escapeHtml(v){return String(v??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}
async function refreshPaperEngine(){try{const d=await api("/api/multi-token/paper/status");const s=d.state;$("#engineState").textContent=s?.running?"Running":"Paused";$("#paperEngineStatus").textContent=s?.running?"Running · paper only":"Paused · paper only";$("#paperCash").textContent=s?"$"+Number(s.cash_balance_usdc).toFixed(2):"—";$("#paperPosition").textContent=d.position?d.position.token_symbol+" · $"+Number(d.position.invested_usdc).toFixed(2):"No open position";$("#paperEngineMessage").textContent=s?.last_decision||"No paper decisions yet.";if(Array.isArray(d.latestAnalysis?.analyses))renderQuickMarkets(d.latestAnalysis.analyses);const trades=d.trades||[];$("#paperTradeCount").textContent=trades.length;$("#paperTrades").innerHTML=trades.slice(0,6).map(t=>`<div class="signal"><div class="signal-top"><strong>${escapeHtml(t.event_type)} · ${escapeHtml(t.token_symbol)}</strong><span class="muted">${new Date(t.created_at).toLocaleString()}</span></div><div class="muted mt-1">USDC amount: ${Number(t.usdc_amount).toFixed(3)}</div></div>`).join("")||'<div class="muted">No paper events yet.</div>'}catch(e){$("#engineState").textContent="Unavailable";$("#paperEngineStatus").textContent="Database unavailable";$("#paperEngineMessage").textContent=e.message;$("#systemStatus").textContent=e.message}}
async function paperStart(){try{await api("/api/multi-token/paper/start",{method:"POST",body:"{}"});await refreshPaperEngine()}catch(e){alert(e.message)}}
async function paperStop(){try{await api("/api/multi-token/paper/stop",{method:"POST",body:"{}"});await refreshPaperEngine()}catch(e){alert(e.message)}}
function setupNoxbotMenu() {
  const button = document.querySelector("#floatingMenuButton");
  const panel = document.querySelector("#floatingMenuPanel");
  const clock = document.querySelector("#noxClock");
  const setMenu = open => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Close Noxbot menu" : "Open Noxbot menu");
    button.textContent = open ? "×" : "✣";
  };
  button.addEventListener("click", () => setMenu(panel.hidden));
  panel.querySelectorAll("a").forEach(link => link.addEventListener("click", () => setMenu(false)));
  document.addEventListener("click", event => {
    if (!event.target.closest("#floatingMenuWrap")) setMenu(false);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") setMenu(false);
  });
  let manualThemeOverride = false;
  const themeButton = document.querySelector("#themeToggle");
  const themeLabel = document.querySelector("#themeToggleLabel");
  const applyTheme = () => {
    document.body.classList.toggle("day-mode", dayMode);
    themeLabel.textContent = dayMode ? "Switch to night mode" : "Switch to day mode";
    themeButton.setAttribute("aria-pressed", String(dayMode));
  };
  let dayMode = new Date().getHours() >= 7 && new Date().getHours() < 19;
  applyTheme();
  themeButton.addEventListener("click", () => {
    manualThemeOverride = true;
    dayMode = !dayMode;
    applyTheme();
  });
  const updateClock = () => {
    clock.textContent = new Date().toLocaleTimeString([], {hour:"2-digit",minute:"2-digit",second:"2-digit"});
    if (!manualThemeOverride) {
      const hour = new Date().getHours();
      dayMode = hour >= 7 && hour < 19;
      applyTheme();
    }
  };
  updateClock();
  setInterval(updateClock, 1000);
  document.querySelector("#menuLogout").addEventListener("click", () => {
    localStorage.removeItem("adminToken");
    token = null;
    location.reload();
  });
}


function drawSolChart(values){
 const canvas=$("#solPriceChart");if(!canvas)return;
 const rect=canvas.getBoundingClientRect();const width=Math.max(300,Math.floor(rect.width));const height=230;const ratio=window.devicePixelRatio||1;
 canvas.width=Math.floor(width*ratio);canvas.height=Math.floor(height*ratio);
 const ctx=canvas.getContext("2d");ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,width,height);
 if(!Array.isArray(values)||values.length<2){ctx.fillStyle="#94a3b8";ctx.font="13px system-ui";ctx.fillText("Collecting Jupiter price history — chart appears after two snapshots.",12,32);return;}
 const min=Math.min(...values),max=Math.max(...values),span=Math.max(max-min,Math.abs(max)*0.0001,1e-9);
 const pad={l:12,r:12,t:18,b:20};const x=i=>pad.l+i*(width-pad.l-pad.r)/(values.length-1);const y=v=>pad.t+(max-v)*(height-pad.t-pad.b)/span;
 ctx.strokeStyle="rgba(148,163,184,.18)";ctx.lineWidth=1;
 for(let i=0;i<4;i++){const gy=pad.t+i*(height-pad.t-pad.b)/3;ctx.beginPath();ctx.moveTo(pad.l,gy);ctx.lineTo(width-pad.r,gy);ctx.stroke();}
 ctx.beginPath();values.forEach((v,i)=>i?ctx.lineTo(x(i),y(v)):ctx.moveTo(x(i),y(v)));
 ctx.strokeStyle="#48f0b5";ctx.lineWidth=2.2;ctx.stroke();
 ctx.lineTo(x(values.length-1),height-pad.b);ctx.lineTo(x(0),height-pad.b);ctx.closePath();ctx.fillStyle="rgba(72,240,181,.08)";ctx.fill();
}
async function refreshMarketChart(){
 const status=$("#chartStatus");try{
  const d=await api("/api/market");const price=Number(d.solana?.usd);
  $("#solPrice").textContent=Number.isFinite(price)&&price>0?price.toLocaleString("en-US",{style:"currency",currency:"USD",maximumFractionDigits:4}):"—";
  const change=Number(d.solana?.usd_24h_change);$("#solChange").textContent=Number.isFinite(change)?change.toFixed(2)+"% · 24h":"—";
  const values=(d.prices||[]).map(Number).filter(v=>Number.isFinite(v)&&v>0);
  drawSolChart(values);status.textContent=values.length>1?values.length+" Jupiter snapshots · Neon":"History is accumulating in Neon; no synthetic candles are used.";
 }catch(e){status.textContent=e.message;drawSolChart([]);}
}
function renderQuickMarkets(rows){
 const host=$("#noxQuickMarkets");if(!host)return;host.replaceChildren();
 (rows||[]).slice(0,5).forEach(x=>{const chip=document.createElement("span");chip.className="market-bubble";const name=document.createElement("strong");name.textContent=String(x.symbol||"").toUpperCase();const price=document.createTextNode(x.priceUsd?Number(x.priceUsd).toLocaleString("en-US",{maximumSignificantDigits:5,style:"currency",currency:"USD"}):"Price n/a");chip.append(name,price);host.append(chip)});
 if(!host.children.length)host.textContent="Jupiter market data will appear after scan";
}

setInterval(()=>{if(token)refreshMarketChart()},30000);
setInterval(()=>{if(token)refreshPaperEngine()},15000);

$("#loginForm").addEventListener("submit",login);$("#logout").addEventListener("click",logout);$("#scanTokens").addEventListener("click",scanTokens);$("#paperStart").addEventListener("click",paperStart);$("#paperStop").addEventListener("click",paperStop);setupNoxbotMenu();if(token)showApp();