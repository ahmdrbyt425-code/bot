let token = localStorage.getItem("adminToken");

const api = async (path, options = {}) => {
  const res = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(options.headers || {}) }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
};

async function login(event) {
  event.preventDefault();
  try {
    const data = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: document.querySelector("#password").value })
    }).then(r => r.json());
    if (!data.token) throw new Error(data.error || "Login failed");
    token = data.token;
    localStorage.setItem("adminToken", token);
    showApp();
  } catch (error) {
    document.querySelector("#loginError").textContent = error.message;
  }
}

function showApp() {
  document.querySelector("#login").classList.add("hidden");
  document.querySelector("#app").classList.remove("hidden");
  refresh();
  loadMarket();
  refreshPaperEngine();
  setInterval(refreshPaperEngine, 15000);
}

async function refresh() {
  try {
    const s = await api("/api/status");
    document.querySelector("#mode").value = s.mode;
    document.querySelector("#modeBadge").textContent = s.mode.toUpperCase();
    document.querySelector("#modeBadge").className = s.mode === "live"
      ? "rounded-full px-3 py-1 text-xs bg-red-500/20 text-red-300"
      : "rounded-full px-3 py-1 text-xs bg-yellow-500/20 text-yellow-300";
    document.querySelector("#amount").value = s.amountUi;
    document.querySelector("#slippage").value = s.slippageBps;
    document.querySelector("#sessionLimit").value = s.sessionLimit;
    document.querySelector("#maxLoss").value = s.maxDailyLossPct;
    document.querySelector("#maxGas").value = s.maxGasSol;
    document.querySelector("#autoUsdc").checked = s.autoConvertToUsdc;
    document.querySelector("#sessionTrades").textContent = `${s.sessionTrades} / ${s.sessionLimit}`;
    document.querySelector("#paperBalance").textContent = `$${Number(s.paperBalance).toLocaleString(undefined, {maximumFractionDigits:2})}`;
    document.querySelector("#runningStatus").textContent = s.running ? "Running" : "Stopped";
    document.querySelector("#runningStatus").className = s.running ? "text-xl font-bold mt-2 text-green-400" : "text-xl font-bold mt-2 text-red-400";
    if (s.lastDecision) document.querySelector("#marketState").textContent = s.lastDecision;
    document.querySelector("#walletInfo").textContent = s.wallet ? `Wallet: ${s.wallet}` : "Live wallet not configured";
    document.querySelector("#trades").innerHTML = s.trades.map(t => `
      <tr class="border-t border-gray-800">
        <td class="py-3 text-gray-400">${new Date(t.time).toLocaleString()}</td>
        <td>${t.mode}</td><td>${t.pair || "-"}</td>
        <td>${t.amount}</td>
        <td class="${t.profit == null ? "text-gray-400" : t.profit >= 0 ? "text-green-400" : "text-red-400"}">${t.profit == null ? (t.signature ? "confirmed" : "-") : `$${t.profit.toFixed(4)}`}</td>
      </tr>`).join("");
  } catch (error) {
    if (error.message === "Unauthorized") {
      localStorage.removeItem("adminToken");
      token = null;
      document.querySelector("#app").classList.add("hidden");
      document.querySelector("#login").classList.remove("hidden");
    } else alert(error.message);
  }
}

async function saveSettings() {
  try {
    await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        mode: document.querySelector("#mode").value,
        amountUi: document.querySelector("#amount").value,
        slippageBps: Number(document.querySelector("#slippage").value),
        sessionLimit: Number(document.querySelector("#sessionLimit").value),
        maxDailyLossPct: Number(document.querySelector("#maxLoss").value),
        maxGasSol: Number(document.querySelector("#maxGas").value),
        autoConvertToUsdc: document.querySelector("#autoUsdc").checked
      })
    });
    await refresh();
  } catch (error) { alert(error.message); }
}

async function start() { try { await api("/api/start", { method:"POST", body:"{}" }); await refresh(); } catch (e) { alert(e.message); } }
async function stop() { try { await api("/api/stop", { method:"POST", body:"{}" }); await refresh(); } catch (e) { alert(e.message); } }

async function runTrade() {
  try {
    const s = await api("/api/status");
    if (s.mode === "paper") await api("/api/paper/trade", { method:"POST", body: JSON.stringify({ amountUi:s.amountUi }) });
    else await api("/api/live/swap", { method:"POST", body: JSON.stringify({ amountUi:s.amountUi }) });
    await refresh();
  } catch (e) { alert(e.message); }
}

async function convert() {
  const amount = document.querySelector("#convertAmount").value;
  if (!amount) return alert("Enter the SOL amount to convert");
  if (!confirm(`Confirm conversion of ${amount} SOL to USDC?`)) return;
  try {
    const result = await api("/api/convert-usdc", { method:"POST", body:JSON.stringify({ inputMint:"So11111111111111111111111111111111111111112", amountUi:amount }) });
    alert(result.signature ? `Converted. Signature: ${result.signature}` : result.note);
    await refresh();
  } catch (e) { alert(e.message); }
}

async function unlock() {
  try {
    await api("/api/live/unlock", { method:"POST", body:JSON.stringify({ confirmation:document.querySelector("#unlockText").value }) });
    alert("Live wallet unlocked");
    await refresh();
  } catch (e) { alert(e.message); }
}

async function loadMarket() {
  try {
    const market = await api("/api/market");
    const sol = market.solana;
    document.querySelector("#solPrice").textContent = `$${sol.usd.toFixed(2)}`;
    const change = sol.usd_24h_change || 0;
    const el = document.querySelector("#solChange");
    el.textContent = `${change >= 0 ? "+" : ""}${change.toFixed(2)}% 24h`;
    el.className = change >= 0 ? "text-sm mt-1 text-green-400" : "text-sm mt-1 text-red-400";
    document.querySelector("#marketState").textContent = `Jupiter Price API · ${Math.abs(change) > 5 ? "High volatility" : "Normal volatility"} · ${market.chartHistoryPoints || 0} history points`;
    drawChart(market.prices || []);
  } catch (e) {
    document.querySelector("#marketState").textContent = "Market feed unavailable";
  }
}

function escapeHtml(value) { return String(value ?? '').replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]); }

async function scanTokens() {
  const target = document.querySelector("#tokenScan");
  target.textContent = "Fetching Jupiter market data and round-trip quotes…";
  try {
    const result = await api("/api/multi-token/analysis");
    target.innerHTML = result.analyses.map(item => {
      const status = item.eligible ? "Eligible for paper evaluation" : (item.reason || "Not eligible");
      const detail = item.eligible
        ? `Historical signal after quote costs (not a forecast): ${Number(item.signalAfterCostsPct).toFixed(3)}% · 1h momentum: ${Number(item.momentum1hPct).toFixed(3)}% · impact: ${Number(item.impactPct).toFixed(3)}% · quotes: ${escapeHtml(item.buyProvider || "n/a")} / ${escapeHtml(item.sellProvider || "n/a")}`
        : "";
      return `<div class="border-t border-gray-800 py-2"><div class="flex justify-between"><strong>${item.symbol}</strong><span class="${item.eligible ? "text-green-400" : "text-gray-400"}">${escapeHtml(status)}</span></div><div class="text-xs text-gray-400 mt-1">${escapeHtml(detail || item.reason || "")}</div></div>`;
    }).join("");
    if (result.bestOpportunity) {
      target.innerHTML += `<p class="text-green-400 mt-3">Top candidate: ${result.bestOpportunity.symbol} · score ${Number(result.bestOpportunity.score).toFixed(3)}</p>`;
    } else {
      target.innerHTML += '<p class="text-yellow-300 mt-3">No token currently passes the configured filters.</p>';
    }
  } catch (error) {
    target.textContent = error.message;
  }
}

async function refreshPaperEngine() {
  const status = document.querySelector("#paperEngineStatus");
  try {
    const data = await api("/api/multi-token/paper/status");
    const engine = data.state;
    status.textContent = engine ? (engine.running ? "Running · paper only" : "Stopped · paper only") : "Not initialized";
    document.querySelector("#paperCash").textContent = engine ? "$" + Number(engine.cash_balance_usdc).toFixed(2) : "--";
    document.querySelector("#paperPosition").textContent = data.position ? data.position.token_symbol + " · $" + Number(data.position.invested_usdc).toFixed(2) : "None";
    document.querySelector("#paperEngineMessage").textContent = engine?.last_decision || "No paper decisions yet.";
    document.querySelector("#paperTrades").innerHTML = (data.trades || []).slice(0, 5).map(trade =>
      `<div class="border-t border-gray-800 py-2">${escapeHtml(trade.event_type)} · ${escapeHtml(trade.token_symbol)} · ${Number(trade.usdc_amount).toFixed(2)} · ${new Date(trade.created_at).toLocaleString()}</div>`
    ).join("") || "No paper trades yet.";
  } catch (error) {
    status.textContent = error.message;
  }
}

async function startPaperEngineUi() {
  try {
    await api("/api/multi-token/paper/start", { method:"POST", body:"{}" });
    await refreshPaperEngine();
  } catch (error) { alert(error.message); }
}

async function stopPaperEngineUi() {
  try {
    await api("/api/multi-token/paper/stop", { method:"POST", body:"{}" });
    await refreshPaperEngine();
  } catch (error) { alert(error.message); }
}

function drawChart(prices) {
  const canvas = document.querySelector("#chart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * dpr;
  canvas.height = canvas.clientHeight * dpr;
  ctx.scale(dpr,dpr);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  ctx.clearRect(0,0,w,h);
  ctx.strokeStyle = "#263244"; ctx.lineWidth = 1;
  for (let i=0;i<6;i++){ctx.beginPath();ctx.moveTo(0,i*h/5);ctx.lineTo(w,i*h/5);ctx.stroke();}
  if (!Array.isArray(prices) || prices.length < 2) {
    ctx.fillStyle = "#9ca3af";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Collecting Jupiter price history…", w / 2, h / 2);
    return;
  }
  const points = prices;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 1;
  ctx.beginPath();
  points.forEach((p,i)=>{
    const x=i*w/(points.length-1);
    const y=h-20-((p-min)/range)*(h-40);
    i ? ctx.lineTo(x,y) : ctx.moveTo(x,y);
  });
  ctx.strokeStyle="#22c55e"; ctx.lineWidth=2; ctx.stroke();
}


function setupNoxbotMenu() {
  const button = document.querySelector("#floatingMenuButton");
  const panel = document.querySelector("#floatingMenuPanel");
  const clock = document.querySelector("#noxClock");
  let manualThemeOverride = false;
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
  const updateClockAndTheme = () => {
    const now = new Date();
    clock.textContent = now.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit",second:"2-digit"});
    // Match Noxbot's automatic day/night behavior to the device's local time.
    if (!manualThemeOverride) document.body.classList.toggle("day-mode", now.getHours() >= 7 && now.getHours() < 19);
  };
  updateClockAndTheme();
  setInterval(updateClockAndTheme, 1000);
  document.querySelector("#themeToggle").addEventListener("click", () => {
    manualThemeOverride = true;
    document.body.classList.toggle("day-mode");
  });
  document.querySelector("#menuLogout").addEventListener("click", () => {
    localStorage.removeItem("adminToken");
    token = null;
    location.reload();
  });
}

document.querySelector("#loginForm").addEventListener("submit", login);
document.querySelector("#logout").addEventListener("click", () => { localStorage.removeItem("adminToken"); location.reload(); });
document.querySelector("#save").addEventListener("click", saveSettings);
document.querySelector("#start").addEventListener("click", start);
document.querySelector("#stop").addEventListener("click", stop);
document.querySelector("#manualTrade").addEventListener("click", runTrade);
document.querySelector("#convert").addEventListener("click", convert);
document.querySelector("#unlock").addEventListener("click", unlock);
document.querySelector("#refresh").addEventListener("click", () => { refresh(); loadMarket(); });
document.querySelector("#scanTokens").addEventListener("click", scanTokens);
document.querySelector("#paperStart").addEventListener("click", startPaperEngineUi);
document.querySelector("#paperStop").addEventListener("click", stopPaperEngineUi);
setupNoxbotMenu();

if (token) showApp();
