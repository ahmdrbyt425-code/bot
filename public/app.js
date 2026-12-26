let token=localStorage.getItem("adminToken");
const $=s=>document.querySelector(s);
const api=async(path,options={})=>{const r=await fetch(path,{...options,headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`,...(options.headers||{})}});const d=await r.json();if(!r.ok)throw new Error(d.error||"Request failed");return d};
function showApp(){ $("#login").classList.add("hidden");$("#app").classList.remove("hidden");refreshCore();scanTokens();refreshPaperEngine(); }
async function login(e){e.preventDefault();try{const d=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:$("#password").value})}).then(r=>r.json());if(!d.token)throw new Error(d.error||"Login failed");token=d.token;localStorage.setItem("adminToken",token);showApp()}catch(x){$("#loginError").textContent=x.message}}
function logout(){localStorage.removeItem("adminToken");token=null;location.reload()}
async function refreshCore(){try{const h=await fetch("/api/health").then(r=>r.json());$("#systemStatus").textContent=h.multiTokenPaperReady?"Neon database ready · Jupiter market services configured":"Database: "+(h.multiTokenPaperReason||"not ready");await refreshPaperEngine()}catch(e){$("#systemStatus").textContent=e.message}}
async function scanTokens(){const target=$("#tokenScan");$("#scanState").textContent="Querying Jupiter…";target.innerHTML='<div class="signal muted">Loading token verification, prices and executable quote analysis…</div>';try{const d=await api("/api/multi-token/analysis");const rows=d.analyses||[];renderNoxGlobalBubbles(rows);renderQuickMarkets(rows);$("#assetCount").textContent=rows.length;$("#bestCandidate").textContent=d.bestOpportunity?.symbol||"None";target.innerHTML=rows.map(x=>{const ok=Boolean(x.eligible);const details=ok?`Signal after quote costs: ${Number(x.signalAfterCostsPct||0).toFixed(3)}% · momentum: ${Number(x.momentum1hPct||0).toFixed(3)}% · impact: ${Number(x.impactPct||0).toFixed(3)}%`:String(x.reason||"Filtered");return `<div class="signal"><div class="signal-top"><strong>${escapeHtml(x.symbol)}</strong><span class="${ok?"good":"muted"}">${ok?"Eligible for paper evaluation":"Filtered"}</span></div><div class="muted mt-2">${escapeHtml(details)}</div></div>`}).join("")||'<div class="signal muted">No market results returned.</div>';$("#scanState").textContent="Jupiter scan complete · "+new Date().toLocaleTimeString()}catch(e){target.innerHTML=`<div class="signal warn">${escapeHtml(e.message)}</div>`;$("#scanState").textContent="Scan unavailable"}}

function escapeHtml(v){return String(v??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))}
async function refreshPaperEngine(){try{const d=await api("/api/multi-token/paper/status");const s=d.state;$("#engineState").textContent=s?.running?"Running":"Paused";$("#paperEngineStatus").textContent=s?.running?"Running · paper only":"Paused · paper only";$("#paperCash").textContent=s?"$"+Number(s.cash_balance_usdc).toFixed(2):"—";$("#paperPosition").textContent=d.position?d.position.token_symbol+" · $"+Number(d.position.invested_usdc).toFixed(2):"No open position";$("#paperEngineMessage").textContent=s?.last_decision||"No paper decisions yet.";const trades=d.trades||[];$("#paperTradeCount").textContent=trades.length;$("#paperTrades").innerHTML=trades.slice(0,6).map(t=>`<div class="signal"><div class="signal-top"><strong>${escapeHtml(t.event_type)} · ${escapeHtml(t.token_symbol)}</strong><span class="muted">${new Date(t.created_at).toLocaleString()}</span></div><div class="muted mt-1">USDC amount: ${Number(t.usdc_amount).toFixed(3)}</div></div>`).join("")||'<div class="muted">No paper events yet.</div>'}catch(e){$("#engineState").textContent="Unavailable";$("#paperEngineStatus").textContent="Database unavailable";$("#paperEngineMessage").textContent=e.message;$("#systemStatus").textContent=e.message}}
async function paperStart(){try{await api("/api/multi-token/paper/start",{method:"POST",body:"{}"});await refreshPaperEngine()}catch(e){alert(e.message)}}
async function paperStop(){try{await api("/api/multi-token/paper/stop",{method:"POST",body:"{}"});await refreshPaperEngine()}catch(e){alert(e.message)}}
function setupNoxbotMenu(){
 const wrap=$("#floatingMenuWrap"),button=$("#floatingMenuButton"),panel=$("#floatingMenuPanel");
 let manualThemeOverride=false,dayMode=false;
 const setOriginal=(open)=>{if(!panel||!button)return;panel.hidden=!open;button.setAttribute("aria-expanded",String(open));button.setAttribute("aria-label",open?"Close market menu":"Open market menu");button.textContent=open?"×":"✣";};
 if(button&&panel){
  button.addEventListener("click",()=>setOriginal(panel.hidden));
  document.addEventListener("click",e=>{if(!e.target.closest("#floatingMenuWrap"))setOriginal(false)});
 }
 document.addEventListener("keydown",e=>{if(e.key==="Escape")setOriginal(false)});
 const themeButton=$("#themeToggle"),themeLabel=$("#themeToggleLabel");
 const applyTheme=()=>{document.body.classList.toggle("day-mode",dayMode);if(themeLabel)themeLabel.textContent=dayMode?"Switch to night mode":"Switch to day mode";if(themeButton)themeButton.setAttribute("aria-pressed",String(dayMode));};
 dayMode=(new Date().getHours()>=7&&new Date().getHours()<19);
 applyTheme();
 if(themeButton)themeButton.addEventListener("click",()=>{manualThemeOverride=true;dayMode=!dayMode;applyTheme()});
 const updateClock=()=>{$("#noxClock").textContent=new Date().toLocaleTimeString("en-GB",{timeZone:"UTC",hour12:false})+" UTC";};
 updateClock();setInterval(updateClock,1000);
}

function renderQuickMarkets(rows){
 const host=$("#noxQuickMarkets");if(!host)return;host.replaceChildren();
 (rows||[]).slice(0,3).forEach(x=>{const chip=document.createElement("span");chip.className="market-bubble";const name=document.createElement("strong");name.textContent=String(x.symbol||"").toUpperCase();const price=document.createTextNode(x.priceUsd?Number(x.priceUsd).toLocaleString("en-US",{maximumSignificantDigits:5,style:"currency",currency:"USD"}):"Price n/a");chip.append(name,price);host.append(chip)});
 if(!host.children.length)host.textContent="Jupiter market data will appear after scan";
}

function renderNoxGlobalBubbles(rows){
 const host=$("#noxGlobalBubbles");if(!host)return;host.replaceChildren();
 const usable=(rows||[]).filter(x=>x&&x.symbol).slice(0,10);
 if(!usable.length){host.innerHTML='<span class="nox-global-muted">Jupiter scan has not returned assets yet.</span>';return;}
 for(const x of usable){
  const change=Number(x.priceChange24hPct||0),price=Number(x.priceUsd||0);
  const bubble=document.createElement("div");bubble.className="nox-global-bubble";
  const volume=Math.max(0,Number(x.volume24hUsd||0));bubble.style.flexGrow=String(Math.max(1,Math.min(5,Math.log10(volume+1))));
  const symbol=document.createElement("strong");symbol.textContent=String(x.symbol).toUpperCase();
  const priceEl=document.createElement("span");priceEl.textContent=price?price.toLocaleString("en-US",{maximumSignificantDigits:7,style:"currency",currency:"USD"}):"Price n/a";
  const move=document.createElement("em");move.className=change>=0?"up":"down";move.textContent=(change>=0?"+":"")+change.toFixed(2)+"%";
  bubble.append(symbol,priceEl,move);host.append(bubble);
 }
 $("#noxGlobalBubblesFoot").textContent="Jupiter market scan · 24h change · bubble size reflects reported volume";
}
$("#loginForm").addEventListener("submit",login);$("#logout").addEventListener("click",logout);$("#scanTokens").addEventListener("click",scanTokens);$("#refreshCore").addEventListener("click",refreshCore);$("#paperStart").addEventListener("click",paperStart);$("#paperStop").addEventListener("click",paperStop);setupNoxbotMenu();if(token)showApp();