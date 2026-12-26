import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { estimateRoundTripCostSol, isEntryOpportunity, netProfitSol, shouldClosePosition } from "./strategy.js";
import { scanMultiTokenMarket, getTokenRoundTripQuote, getTokenSellQuote } from "./multi-token-market.js";
import { pool, checkMultiTokenSchema } from "./db.js";
import { getPaperStatus, startPaperEngine, stopPaperEngine, runPaperTick } from "./multi-token-paper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_MINT = "So11111111111111111111111111111111111111112";

const adminPass = process.env.ADMIN_PASS || "";
const liveGateOpen = () => false; // Build-level fail-closed lock: live execution is not enabled in this release.
const jupiterKey = process.env.JUPITER_API_KEY || "";

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const stateFile = path.join(dataDir, "state.json");

const defaultState = {
  mode: process.env.TRADING_MODE === "live" ? "paper" : "paper",
  liveEnabled: false,
  liveUnlocked: false,
  running: false,
  allowEntries: true,
  sessionLimit: Number(process.env.SESSION_LIMIT || 20),
  sessionTrades: 0,
  totalTrades: 0,
  pair: "SOL-USDC",
  inputMint: SOL_MINT,
  outputMint: USDC_MINT,
  amountUi: "0.05",
  slippageBps: 50,
  maxDailyLossPct: 3,
  stopLossPct: 1,
  maxPositionPct: 10,
  maxGasSol: 0.001,
  autoConvertToUsdc: true,
  paperBalance: 1000,
  paperUsdc: 100,
  paperSol: 1,
  dailyStartBalance: 1000,
  sessionStartTime: null,
  lastMarketCheck: null,
  lastDecision: "Waiting for market data",
  lastPriceUsd: null,
  position: null,
  lastExitPriceUsd: null,
  trades: []
};

function readState() {
  try {
    return { ...defaultState, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) };
  } catch {
    return { ...defaultState };
  }
}
function writeState() {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
let state = readState();
// A process restart always requires an explicit live unlock after both deployment gates pass.
state.liveUnlocked = false;
state.running = false;

const sessions = new Map();
function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function auth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer /, "");
  const expiresAt = token ? sessions.get(token) : null;
  if (!token || !expiresAt || expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: "Unauthorized or session expired" });
  }
  next();
}
const loginAttempts = new Map();
function loginRateLimit(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const current = loginAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (current.resetAt <= now) { current.count = 0; current.resetAt = now + 15 * 60 * 1000; }
  current.count += 1;
  loginAttempts.set(key, current);
  if (current.count > 8) return res.status(429).json({ error: "Too many login attempts. Try again in 15 minutes." });
  return next();
}

async function getQuote(inputMint, outputMint, amountUi) {
  const decimals = inputMint === SOL_MINT ? 9 : inputMint === USDC_MINT ? 6 : 6;
  const amount = Math.floor(Number(amountUi) * 10 ** decimals).toString();
  if (!Number.isFinite(Number(amountUi)) || Number(amountUi) <= 0) throw new Error("Invalid amount");
  const headers = {};
  if (jupiterKey) headers["x-api-key"] = jupiterKey;
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    slippageBps: String(state.slippageBps),
    restrictIntermediateTokens: "true",
    excludeDexes: "Raydium,Raydium CLMM,Raydium CPMM"
  });
  const response = await fetch(`https://api.jup.ag/swap/v1/quote?${params}`, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`Jupiter quote ${response.status}: ${await response.text()}`);
  const quote = await response.json();
  const routeLabels = (quote.routePlan || []).map(step => String(step.swapInfo?.label || ""));
  if (routeLabels.some(label => /^raydium/i.test(label))) {
    throw new Error("Jupiter selected a Raydium liquidity route; trade blocked by policy");
  }
  return { quote, decimals, amount };
}

let latestMarket = null;

// Collect Jupiter-only price snapshots for the rolling dashboard chart.
setInterval(() => {
  fetchLatestMarket().catch(error => {
    state.lastDecision = `Jupiter price snapshot failed: ${error.message}`;
  });
}, Math.max(15000, Number(process.env.JUPITER_PRICE_SNAPSHOT_INTERVAL_MS || 30000)));

async function fetchLatestMarket() {
  try {
    const headers = jupiterKey ? { "x-api-key": jupiterKey } : {};
    const response = await fetch(
      `https://api.jup.ag/price/v3?ids=${SOL_MINT}`,
      { headers, signal: AbortSignal.timeout(12000) }
    );
    if (!response.ok) throw new Error(`Jupiter Price API ${response.status}: ${await response.text()}`);
    const data = await response.json();
    const sol = data?.[SOL_MINT];
    if (!sol || !Number.isFinite(Number(sol.usdPrice)) || Number(sol.usdPrice) <= 0) {
      throw new Error("Jupiter Price API did not return a trusted SOL/USD price");
    }
    latestMarket = {
      priceUsd: Number(sol.usdPrice),
      change24hPct: Number(sol.priceChange24h || 0),
      prices: [],
      blockId: sol.blockId,
      createdAt: sol.createdAt || null,
      source: "Jupiter Price API V3"
    };
    if (pool && Number.isSafeInteger(Number(sol.blockId))) {
      await pool.query(
        "INSERT INTO public.jupiter_price_snapshots (mint,price_usd,price_change_24h_pct,block_id) VALUES ($1,$2,$3,$4) ON CONFLICT (mint,block_id) DO NOTHING",
        [SOL_MINT, latestMarket.priceUsd, latestMarket.change24hPct, Number(sol.blockId)]
      );
    }
    return latestMarket;
  } catch (error) {
    state.lastDecision = `Jupiter market data unavailable: ${error.message}`;
    return null;
  }
}

function riskAllowed() {
  if (!state.running) return false;
  if (state.sessionTrades >= state.sessionLimit) {
    state.running = false;
    state.lastDecision = "Session limit reached; conversion to USDC is required";
    writeState();
    return false;
  }
  const lossPct = ((state.dailyStartBalance - state.paperBalance) / state.dailyStartBalance) * 100;
  if (lossPct >= state.maxDailyLossPct) {
    state.running = false;
    state.lastDecision = "Stopped: maximum daily loss reached";
    writeState();
    return false;
  }
  if (state.maxGasSol < 0.000005) {
    state.running = false;
    state.lastDecision = "Stopped: network fee budget is below the Solana minimum";
    writeState();
    return false;
  }
  return true;
}

async function executeJupiterSwap() {
  throw new Error("Live execution is disabled in this build.");
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mode: "paper", paper: true, liveExecutionEnabled: false, liveRoutesLocked: true, marketDataProvider: "Jupiter", swapProvider: "Jupiter", raydiumEnabled: false, multiTokenPaperReady: multiTokenDbStatus.ready, multiTokenPaperReason: multiTokenDbStatus.reason });
});

app.post("/api/login", loginRateLimit, (req, res) => {
  if (!adminPass) return res.status(503).json({ error: "ADMIN_PASS is not configured" });
  if (!safeEqual(String(req.body.password || ""), adminPass)) {
    return res.status(401).json({ error: "Invalid password" });
  }
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
  res.json({ token });
});

app.post("/api/logout", auth, (req, res) => {
  sessions.delete(req.headers.authorization.replace(/^Bearer /, ""));
  res.json({ ok: true });
});

app.get("/api/status", auth, (_req, res) => {
  res.json({
    ...state,
    liveReady: false,
    liveExecutionEnabled: false,
    wallet: null,
    sessionLimitReached: state.sessionTrades >= state.sessionLimit
  });
});

app.post("/api/settings", auth, (req, res) => {
  const b = req.body || {};
  if (b.mode === "live") {
    return res.status(403).json({ error: "Live mode requires liveUnlocked=true via the unlock action" });
  }
  const allowed = ["amountUi", "slippageBps", "maxDailyLossPct", "stopLossPct", "maxPositionPct", "maxGasSol", "sessionLimit", "autoConvertToUsdc", "allowEntries", "mode"];
  for (const key of allowed) {
    if (b[key] !== undefined) state[key] = b[key];
  }
  state.sessionLimit = Math.max(1, Math.min(1000, Number(state.sessionLimit)));
  state.slippageBps = Math.max(1, Math.min(500, Number(state.slippageBps)));
  state.maxDailyLossPct = Math.max(0.1, Math.min(100, Number(state.maxDailyLossPct)));
  state.stopLossPct = Math.max(0.1, Math.min(100, Number(state.stopLossPct)));
  state.maxPositionPct = Math.max(0.1, Math.min(100, Number(state.maxPositionPct)));
  state.maxGasSol = Math.max(0, Number(state.maxGasSol));
  state.running = false;
  state.sessionTrades = 0;
  writeState();
  res.json({ ok: true, ...state });
});

app.post("/api/live/unlock", auth, (_req, res) => {
  return res.status(423).json({ error: "Live trading is disabled in this build. Paper mode only." });
});

app.post("/api/quote", auth, async (req, res) => {
  try {
    const inputMint = req.body.inputMint || state.inputMint;
    const outputMint = req.body.outputMint || state.outputMint;
    const amountUi = req.body.amountUi || state.amountUi;
    const { quote, decimals, amount } = await getQuote(inputMint, outputMint, amountUi);
    res.json({ quote, amount, decimals, inputMint, outputMint });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/start", auth, (_req, res) => {
  return res.status(410).json({ error: "Legacy single-token engine retired. Use the database-backed multi-token paper engine." });
});

app.post("/api/stop", auth, (_req, res) => {
  state.running = false;
  writeState();
  res.json({ ok: true, running: false });
});

app.post("/api/paper/trade", auth, (_req, res) => {
  return res.status(410).json({ error: "Legacy synthetic paper trading retired. Use the Jupiter-quote-backed paper engine." });
});

app.post("/api/live/swap", auth, (_req, res) => {
  return res.status(423).json({ error: "Live swaps are disabled in this build." });
});

app.post("/api/convert-usdc", auth, (_req, res) => {
  return res.status(410).json({ error: "Legacy conversion route retired. No live transactions are enabled." });
});

async function scanAndPersistJupiterMarket(args = {}) {
  const result = await scanMultiTokenMarket(args);
  if (pool && Array.isArray(result.analyses)) {
    const rows = result.analyses.filter(item =>
      item.mint && item.priceBlockId !== undefined && item.priceBlockId !== null &&
      Number.isFinite(Number(item.priceUsd)) && Number(item.priceUsd) > 0 &&
      Number.isSafeInteger(Number(item.priceBlockId))
    );
    await Promise.all(rows.map(item => pool.query(
      "INSERT INTO public.jupiter_price_snapshots (mint,price_usd,price_change_24h_pct,block_id) VALUES ($1,$2,$3,$4) ON CONFLICT (mint,block_id) DO NOTHING",
      [item.mint, Number(item.priceUsd), Number.isFinite(Number(item.priceChange24hPct)) ? Number(item.priceChange24hPct) : null, Number(item.priceBlockId)]
    )));
  }
  return result;
}

app.get("/api/multi-token/paper/status", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try { res.json(await getPaperStatus(pool)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/start", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try {
    const initial = Math.max(10, Math.min(1000000, Number(process.env.PAPER_INITIAL_USDC || 100)));
    const engine = await startPaperEngine(pool, initial);
    res.json({ ok: true, engine, executionEnabled: false });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/stop", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try { res.json({ ok: true, engine: await stopPaperEngine(pool) }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/tick", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try {
    const result = await runPaperTick({
      pool, apiKey: jupiterKey, scanMarket: scanAndPersistJupiterMarket,
      quoteRoundTrip: getTokenRoundTripQuote, quoteSell: getTokenSellQuote
    });
    res.json({ ok: true, result, executionEnabled: false });
  } catch (error) { res.status(502).json({ error: error.message, executionEnabled: false }); }
});

app.get("/api/multi-token/analysis", auth, async (_req, res) => {
  try {
    const result = await scanAndPersistJupiterMarket({ apiKey: jupiterKey, usdcProbe: 1 });
    if (pool) await pool.query("INSERT INTO public.multi_token_decisions (selected_symbol,action,decision_payload) VALUES ($1,'manual-scan',$2::jsonb)", [result.bestOpportunity?.symbol || null, JSON.stringify(result)]);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message, executionEnabled: false });
  }
});

app.get("/api/market", auth, async (_req, res) => {
  try {
    const market = await fetchLatestMarket();
    if (!market) throw new Error(state.lastDecision || "Jupiter price unavailable");
    let prices = [];
    if (pool) {
      const history = await pool.query(
        "SELECT price_usd FROM public.jupiter_price_snapshots WHERE mint = $1 AND observed_at >= now() - interval '24 hours' ORDER BY observed_at ASC",
        [SOL_MINT]
      );
      prices = history.rows.map(row => Number(row.price_usd)).filter(value => Number.isFinite(value) && value > 0);
    }
    res.json({
      solana: {
        usd: market.priceUsd,
        usd_24h_change: market.change24hPct,
        block_id: market.blockId,
        created_at: market.createdAt
      },
      prices,
      source: "Jupiter Price API V3",
      chartHistoryAvailable: prices.length > 1,
      chartHistoryPoints: prices.length
    });
  } catch (error) {
    res.status(502).json({ error: error.message, source: "Jupiter Price API V3 only" });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

setInterval(async () => {
  if (!state.running) return;
  if (state.sessionTrades >= state.sessionLimit) {
    state.running = false;
    state.lastDecision = "Session limit reached; conversion to USDC is required";
    writeState();
    return;
  }

  const market = await fetchLatestMarket();
  if (!market) return;
  state.lastMarketCheck = new Date().toISOString();
  state.lastPriceUsd = market.priceUsd;

  if (!riskAllowed()) return;

  if (state.mode === "paper") {
    if (!state.position) {
      const amount = Math.max(
        0.001,
        Math.min(Number(state.amountUi), state.paperSol * (state.maxPositionPct / 100))
      );
      const opportunity = isEntryOpportunity({
        change24hPct: market.change24hPct,
        amountSol: amount,
        priceUsd: market.priceUsd,
        lastExitPriceUsd: state.lastExitPriceUsd,
        networkFeeSol: state.maxGasSol,
        slippageBps: state.slippageBps
      });
      if (!state.allowEntries || !opportunity.enter) {
        state.lastDecision = opportunity.enter ? "Entries disabled" : "No real entry opportunity after fees and slippage";
        writeState();
        return;
      }
      state.paperSol = Math.max(0, state.paperSol - amount);
      state.position = {
        amount,
        entryPrice: market.priceUsd,
        entryTime: new Date().toISOString(),
        roundTripCost: opportunity.roundTripCost
      };
      state.sessionTrades += 1;
      state.totalTrades += 1;
      state.lastDecision = "Paper position opened; waiting for positive net profit";
      state.trades.unshift({
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        mode: "paper",
        pair: "SOL-USDC",
        amount,
        resultAmount: null,
        profit: null,
        changeBps: 0,
        priceUsd: market.priceUsd,
        source: market.source
      });
    } else {
      const position = state.position;
      const changeBps = Math.max(-80, Math.min(80, Math.round(market.change24hPct * 8)));
      const resultAmount = position.amount * (1 + changeBps / 10000);
      const netProfit = netProfitSol(resultAmount, position.amount, position.roundTripCost);
      const close = shouldClosePosition({
        netProfit,
        currentPrice: market.priceUsd,
        entryPrice: position.entryPrice,
        stopLossPct: state.stopLossPct
      });
      if (!close.close) {
        state.lastDecision = "Paper position held: net profit is not positive and stop loss is clear";
        writeState();
        return;
      }
      state.paperSol += resultAmount;
      state.paperUsdc += netProfit * market.priceUsd;
      state.paperBalance = state.paperUsdc + state.paperSol * market.priceUsd;
      state.lastExitPriceUsd = market.priceUsd;
      state.lastDecision = close.reason === "stop-loss"
        ? "Paper stop-loss closed the position"
        : "Paper position closed at positive net profit";
      state.trades.unshift({
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        mode: "paper",
        pair: "SOL-USDC",
        amount: position.amount,
        resultAmount,
        profit: netProfit * market.priceUsd,
        changeBps,
        priceUsd: market.priceUsd,
        source: market.source
      });
      state.position = null;
    }
    state.trades = state.trades.slice(0, 500);
    if (state.sessionTrades >= state.sessionLimit) {
      state.running = false;
      state.lastDecision = "Session limit reached; manually convert to USDC";
    }
    writeState();
    return;
  }

  if (state.mode === "live" && state.liveUnlocked) {
    try {
      if (!state.position) {
        const amount = Number(state.amountUi);
        const opportunity = isEntryOpportunity({
          change24hPct: market.change24hPct,
          amountSol: amount,
          priceUsd: market.priceUsd,
          lastExitPriceUsd: state.lastExitPriceUsd,
          networkFeeSol: state.maxGasSol,
          slippageBps: state.slippageBps
        });
        if (!state.allowEntries || !opportunity.enter) {
          state.lastDecision = opportunity.enter ? "Live entries disabled" : "Live entry skipped: fees or slippage exceed expected profit";
          writeState();
          return;
        }
        const { quote } = await getQuote(SOL_MINT, USDC_MINT, amount);
        const signature = await executeJupiterSwap(SOL_MINT, USDC_MINT, amount);
        state.position = {
          amount,
          entryUsdc: Number(quote.outAmount) / 1e6,
          entryPrice: market.priceUsd,
          entryTime: new Date().toISOString(),
          roundTripCost: opportunity.roundTripCost
        };
        state.sessionTrades += 1;
        state.totalTrades += 1;
        state.lastDecision = `Live position opened: ${signature}`;
        state.trades.unshift({
          id: crypto.randomUUID(),
          time: new Date().toISOString(),
          mode: "live",
          pair: "SOL-USDC",
          amount,
          signature,
          profit: null
        });
      } else {
        const position = state.position;
        const { quote } = await getQuote(USDC_MINT, SOL_MINT, position.entryUsdc);
        const outAmount = Number(quote.outAmount) / 1e9;
        const netProfit = netProfitSol(outAmount, position.amount, position.roundTripCost);
        const close = shouldClosePosition({
          netProfit,
          currentPrice: market.priceUsd,
          entryPrice: position.entryPrice,
          stopLossPct: state.stopLossPct
        });
        if (!close.close) {
          state.lastDecision = "Live position held: net profit is not positive and stop loss is clear";
          writeState();
          return;
        }
        const signature = await executeJupiterSwap(USDC_MINT, SOL_MINT, position.entryUsdc);
        state.lastExitPriceUsd = market.priceUsd;
        state.lastDecision = close.reason === "stop-loss"
          ? `Live stop-loss closed: ${signature}`
          : `Live net-profit closed: ${signature}`;
        state.trades.unshift({
          id: crypto.randomUUID(),
          time: new Date().toISOString(),
          mode: "live",
          pair: "USDC-SOL",
          amount: position.entryUsdc,
          signature,
          profit: netProfit
        });
        state.position = null;
      }
      state.trades = state.trades.slice(0, 500);
      if (state.sessionTrades >= state.sessionLimit) {
        state.running = false;
        state.lastDecision = "Session limit reached; manually convert to USDC";
      }
      writeState();
    } catch (error) {
      state.lastDecision = `Live trade blocked: ${error.message}`;
      writeState();
    }
  }
}, Number(process.env.TRADING_INTERVAL_MS || 15000));

let multiTokenPaperTickBusy = false;
setInterval(async () => {
  if (!pool || !multiTokenDbStatus.ready || multiTokenPaperTickBusy) return;
  multiTokenPaperTickBusy = true;
  try {
    const snapshot = await getPaperStatus(pool);
    if (!snapshot.state?.running) return;
    await runPaperTick({
      pool, apiKey: jupiterKey, scanMarket: scanAndPersistJupiterMarket,
      quoteRoundTrip: getTokenRoundTripQuote, quoteSell: getTokenSellQuote
    });
  } catch (error) {
    console.error("Multi-token paper tick failed:", error.message);
  } finally {
    multiTokenPaperTickBusy = false;
  }
}, Math.max(60000, Number(process.env.PAPER_ENGINE_INTERVAL_MS || 60000)));

const port = Number(process.env.PORT || 10000);
async function boot() {
  multiTokenDbStatus = await checkMultiTokenSchema();
  if (!multiTokenDbStatus.ready) console.warn("Multi-token paper engine unavailable:", multiTokenDbStatus.reason);
  app.listen(port, "0.0.0.0", () => console.log(`Trading bot listening on port ${port}`));
}
let multiTokenDbStatus = { ready: false, reason: "Database check has not run" };
boot().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});

  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try { res.json(await getPaperStatus(pool)); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/start", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try {
    const initial = Math.max(10, Math.min(1000000, Number(process.env.PAPER_INITIAL_USDC || 100)));
    const engine = await startPaperEngine(pool, initial);
    res.json({ ok: true, engine, executionEnabled: false });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/stop", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try { res.json({ ok: true, engine: await stopPaperEngine(pool) }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});

app.post("/api/multi-token/paper/tick", auth, async (_req, res) => {
  if (!pool || !multiTokenDbStatus.ready) return res.status(503).json({ error: multiTokenDbStatus.reason || "Database is not ready" });
  try {
    const result = await runPaperTick({
      pool, apiKey: jupiterKey, scanMarket: scanAndPersistJupiterMarket,
      quoteRoundTrip: getTokenRoundTripQuote, quoteSell: getTokenSellQuote
    });
    res.json({ ok: true, result, executionEnabled: false });
  } catch (error) { res.status(502).json({ error: error.message, executionEnabled: false }); }
});

app.get("/api/multi-token/analysis", auth, async (_req, res) => {
  try {
    const result = await scanMultiTokenMarket({ apiKey: jupiterKey, usdcProbe: 1 });
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error.message, executionEnabled: false });
  }
});

app.get("/api/market", auth, async (_req, res) => {
  try {
    const market = await fetchLatestMarket();
    if (!market) throw new Error(state.lastDecision || "Jupiter price unavailable");
    let prices = [];
    if (pool) {
      const history = await pool.query(
        "SELECT price_usd FROM public.jupiter_price_snapshots WHERE mint = $1 AND observed_at >= now() - interval '24 hours' ORDER BY observed_at ASC",
        [SOL_MINT]
      );
      prices = history.rows.map(row => Number(row.price_usd)).filter(value => Number.isFinite(value) && value > 0);
    }
    res.json({
      solana: {
        usd: market.priceUsd,
        usd_24h_change: market.change24hPct,
        block_id: market.blockId,
        created_at: market.createdAt
      },
      prices,
      source: "Jupiter Price API V3",
      chartHistoryAvailable: prices.length > 1,
      chartHistoryPoints: prices.length
    });
  } catch (error) {
    res.status(502).json({ error: error.message, source: "Jupiter Price API V3 only" });
  }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

setInterval(async () => {
  if (!state.running) return;
  if (state.sessionTrades >= state.sessionLimit) {
    state.running = false;
    state.lastDecision = "Session limit reached; conversion to USDC is required";
    writeState();
    return;
  }

  const market = await fetchLatestMarket();
  if (!market) return;
  state.lastMarketCheck = new Date().toISOString();
  state.lastPriceUsd = market.priceUsd;

  if (!riskAllowed()) return;

  if (state.mode === "paper") {
    if (!state.position) {
      const amount = Math.max(
        0.001,
        Math.min(Number(state.amountUi), state.paperSol * (state.maxPositionPct / 100))
      );
      const opportunity = isEntryOpportunity({
        change24hPct: market.change24hPct,
        amountSol: amount,
        priceUsd: market.priceUsd,
        lastExitPriceUsd: state.lastExitPriceUsd,
        networkFeeSol: state.maxGasSol,
        slippageBps: state.slippageBps
      });
      if (!state.allowEntries || !opportunity.enter) {
        state.lastDecision = opportunity.enter ? "Entries disabled" : "No real entry opportunity after fees and slippage";
        writeState();
        return;
      }
      state.paperSol = Math.max(0, state.paperSol - amount);
      state.position = {
        amount,
        entryPrice: market.priceUsd,
        entryTime: new Date().toISOString(),
        roundTripCost: opportunity.roundTripCost
      };
      state.sessionTrades += 1;
      state.totalTrades += 1;
      state.lastDecision = "Paper position opened; waiting for positive net profit";
      state.trades.unshift({
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        mode: "paper",
        pair: "SOL-USDC",
        amount,
        resultAmount: null,
        profit: null,
        changeBps: 0,
        priceUsd: market.priceUsd,
        source: market.source
      });
    } else {
      const position = state.position;
      const changeBps = Math.max(-80, Math.min(80, Math.round(market.change24hPct * 8)));
      const resultAmount = position.amount * (1 + changeBps / 10000);
      const netProfit = netProfitSol(resultAmount, position.amount, position.roundTripCost);
      const close = shouldClosePosition({
        netProfit,
        currentPrice: market.priceUsd,
        entryPrice: position.entryPrice,
        stopLossPct: state.stopLossPct
      });
      if (!close.close) {
        state.lastDecision = "Paper position held: net profit is not positive and stop loss is clear";
        writeState();
        return;
      }
      state.paperSol += resultAmount;
      state.paperUsdc += netProfit * market.priceUsd;
      state.paperBalance = state.paperUsdc + state.paperSol * market.priceUsd;
      state.lastExitPriceUsd = market.priceUsd;
      state.lastDecision = close.reason === "stop-loss"
        ? "Paper stop-loss closed the position"
        : "Paper position closed at positive net profit";
      state.trades.unshift({
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        mode: "paper",
        pair: "SOL-USDC",
        amount: position.amount,
        resultAmount,
        profit: netProfit * market.priceUsd,
        changeBps,
        priceUsd: market.priceUsd,
        source: market.source
      });
      state.position = null;
    }
    state.trades = state.trades.slice(0, 500);
    if (state.sessionTrades >= state.sessionLimit) {
      state.running = false;
      state.lastDecision = "Session limit reached; manually convert to USDC";
    }
    writeState();
    return;
  }

  if (state.mode === "live" && state.liveUnlocked) {
    try {
      if (!state.position) {
        const amount = Number(state.amountUi);
        const opportunity = isEntryOpportunity({
          change24hPct: market.change24hPct,
          amountSol: amount,
          priceUsd: market.priceUsd,
          lastExitPriceUsd: state.lastExitPriceUsd,
          networkFeeSol: state.maxGasSol,
          slippageBps: state.slippageBps
        });
        if (!state.allowEntries || !opportunity.enter) {
          state.lastDecision = opportunity.enter ? "Live entries disabled" : "Live entry skipped: fees or slippage exceed expected profit";
          writeState();
          return;
        }
        const { quote } = await getQuote(SOL_MINT, USDC_MINT, amount);
        const signature = await executeJupiterSwap(SOL_MINT, USDC_MINT, amount);
        state.position = {
          amount,
          entryUsdc: Number(quote.outAmount) / 1e6,
          entryPrice: market.priceUsd,
          entryTime: new Date().toISOString(),
          roundTripCost: opportunity.roundTripCost
        };
        state.sessionTrades += 1;
        state.totalTrades += 1;
        state.lastDecision = `Live position opened: ${signature}`;
        state.trades.unshift({
          id: crypto.randomUUID(),
          time: new Date().toISOString(),
          mode: "live",
          pair: "SOL-USDC",
          amount,
          signature,
          profit: null
        });
      } else {
        const position = state.position;
        const { quote } = await getQuote(USDC_MINT, SOL_MINT, position.entryUsdc);
        const outAmount = Number(quote.outAmount) / 1e9;
        const netProfit = netProfitSol(outAmount, position.amount, position.roundTripCost);
        const close = shouldClosePosition({
          netProfit,
          currentPrice: market.priceUsd,
          entryPrice: position.entryPrice,
          stopLossPct: state.stopLossPct
        });
        if (!close.close) {
          state.lastDecision = "Live position held: net profit is not positive and stop loss is clear";
          writeState();
          return;
        }
        const signature = await executeJupiterSwap(USDC_MINT, SOL_MINT, position.entryUsdc);
        state.lastExitPriceUsd = market.priceUsd;
        state.lastDecision = close.reason === "stop-loss"
          ? `Live stop-loss closed: ${signature}`
          : `Live net-profit closed: ${signature}`;
        state.trades.unshift({
          id: crypto.randomUUID(),
          time: new Date().toISOString(),
          mode: "live",
          pair: "USDC-SOL",
          amount: position.entryUsdc,
          signature,
          profit: netProfit
        });
        state.position = null;
      }
      state.trades = state.trades.slice(0, 500);
      if (state.sessionTrades >= state.sessionLimit) {
        state.running = false;
        state.lastDecision = "Session limit reached; manually convert to USDC";
      }
      writeState();
    } catch (error) {
      state.lastDecision = `Live trade blocked: ${error.message}`;
      writeState();
    }
  }
}, Number(process.env.TRADING_INTERVAL_MS || 15000));

let multiTokenPaperTickBusy = false;
setInterval(async () => {
  if (!pool || !multiTokenDbStatus.ready || multiTokenPaperTickBusy) return;
  multiTokenPaperTickBusy = true;
  try {
    const snapshot = await getPaperStatus(pool);
    if (!snapshot.state?.running) return;
    await runPaperTick({
      pool, apiKey: jupiterKey, scanMarket: scanAndPersistJupiterMarket,
      quoteRoundTrip: getTokenRoundTripQuote, quoteSell: getTokenSellQuote
    });
  } catch (error) {
    console.error("Multi-token paper tick failed:", error.message);
  } finally {
    multiTokenPaperTickBusy = false;
  }
}, Math.max(60000, Number(process.env.PAPER_ENGINE_INTERVAL_MS || 60000)));

const port = Number(process.env.PORT || 10000);
async function boot() {
  multiTokenDbStatus = await checkMultiTokenSchema();
  if (!multiTokenDbStatus.ready) console.warn("Multi-token paper engine unavailable:", multiTokenDbStatus.reason);
  app.listen(port, "0.0.0.0", () => console.log(`Trading bot listening on port ${port}`));
}
let multiTokenDbStatus = { ready: false, reason: "Database check has not run" };
boot().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});
