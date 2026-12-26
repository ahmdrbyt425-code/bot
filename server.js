import "dotenv/config";
import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  Transaction,
  VersionedTransaction,
  clusterApiUrl
} from "@solana/web3.js";
import bs58 from "bs58";
import { estimateRoundTripCostSol, isEntryOpportunity, netProfitSol, shouldClosePosition } from "./strategy.js";
import { scanMultiTokenMarket, getTokenRoundTripQuote, getTokenSellQuote } from "./multi-token-market.js";
import { pool, checkMultiTokenSchema } from "./db.js";
import { getPaperStatus, startPaperEngine, stopPaperEngine, runPaperTick } from "./multi-token-paper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_MINT = "So11111111111111111111111111111111111111112";

const adminPass = process.env.ADMIN_PASS || "";
const liveGateOpen = () => process.env.LIVE_TRADING_ENABLED === "true" && process.env.LIVE_TRADING_RELEASE_APPROVED === "true";
const jupiterKey = process.env.JUPITER_API_KEY || "";
const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl("mainnet-beta");
const connection = new Connection(rpcUrl, "confirmed");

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
  if (!token || !sessions.has(token)) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function loadKeypair() {
  const raw = process.env.SOLANA_PRIVATE_KEY || process.env.PRIVATE_KEY || "";
  if (!raw) return null;
  try {
    let secret;
    if (raw.trim().startsWith("[")) secret = Uint8Array.from(JSON.parse(raw));
    else secret = bs58.decode(raw.trim());
    return Keypair.fromSecretKey(secret);
  } catch {
    return null;
  }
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
  const response = await fetch(`https://api.jup.ag/swap/v1/quote?${params}`, { headers });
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

async function executeJupiterSwap(inputMint, outputMint, amountUi) {
  if (!jupiterKey) throw new Error("JUPITER_API_KEY is missing");
  const keypair = loadKeypair();
  if (!keypair) throw new Error("SOLANA_PRIVATE_KEY is missing or invalid");
  if (inputMint === SOL_MINT) {
    const lamports = await connection.getBalance(keypair.publicKey);
    const solBalance = lamports / 1e9;
    const positionLimit = solBalance * (state.maxPositionPct / 100);
    if (Number(amountUi) > positionLimit) {
      throw new Error(`Trade amount exceeds ${state.maxPositionPct}% position limit`);
    }
    if (state.maxGasSol > solBalance) {
      throw new Error("Network fee budget exceeds available SOL");
    }
  }
  const { quote } = await getQuote(inputMint, outputMint, amountUi);
  if (Number(quote.priceImpactPct || 0) > 1) {
    throw new Error(`Price impact too high: ${quote.priceImpactPct}%`);
  }
  const headers = { "Content-Type": "application/json", "x-api-key": jupiterKey };
  const response = await fetch("https://api.jup.ag/swap/v1/swap", {
    method: "POST",
    headers,
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: keypair.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      dynamicSlippage: true
    })
  });
  if (!response.ok) throw new Error(`Jupiter swap ${response.status}: ${await response.text()}`);
  const swap = await response.json();
  if (!swap.swapTransaction) throw new Error("Jupiter did not return a transaction");
  const txBytes = Buffer.from(swap.swapTransaction, "base64");
  let signedBytes;
  try {
    const tx = VersionedTransaction.deserialize(txBytes);
    tx.sign([keypair]);
    signedBytes = tx.serialize();
  } catch {
    const tx = Transaction.from(txBytes);
    tx.sign(keypair);
    signedBytes = tx.serialize();
  }
  const signature = await connection.sendRawTransaction(signedBytes, {
    skipPreflight: false,
    maxRetries: 2
  });
  await connection.confirmTransaction(signature, "confirmed");
  return signature;
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mode: state.mode, paper: state.mode === "paper", multiTokenPaperReady: multiTokenDbStatus.ready, multiTokenPaperReason: multiTokenDbStatus.reason });
});

app.post("/api/login", (req, res) => {
  if (!adminPass) return res.status(503).json({ error: "ADMIN_PASS is not configured" });
  if (!safeEqual(String(req.body.password || ""), adminPass)) {
    return res.status(401).json({ error: "Invalid password" });
  }
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now());
  res.json({ token });
});

app.post("/api/logout", auth, (req, res) => {
  sessions.delete(req.headers.authorization.replace(/^Bearer /, ""));
  res.json({ ok: true });
});

app.get("/api/status", auth, (_req, res) => {
  const keypair = loadKeypair();
  res.json({
    ...state,
    liveReady: Boolean(keypair && jupiterKey),
    wallet: keypair ? keypair.publicKey.toBase58() : null,
    sessionLimitReached: state.sessionTrades >= state.sessionLimit
  });
});

app.post("/api/settings", auth, (req, res) => {
  const b = req.body || {};
  if (b.mode === "live" && (!liveGateOpen() || !state.liveUnlocked)) {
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

app.post("/api/live/unlock", auth, (req, res) => {
  if (!liveGateOpen()) return res.status(423).json({ error: "Live trading is locked by deployment safety gates" });
  if (String(req.body.confirmation || "").toUpperCase() !== "ENABLE LIVE TRADING") {
    return res.status(400).json({ error: 'Type "ENABLE LIVE TRADING" to continue' });
  }
  const keypair = loadKeypair();
  if (!keypair) return res.status(400).json({ error: "SOLANA_PRIVATE_KEY is missing or invalid" });
  if (!jupiterKey) return res.status(400).json({ error: "JUPITER_API_KEY is missing" });
  state.liveUnlocked = true;
  writeState();
  res.json({ ok: true, wallet: keypair.publicKey.toBase58() });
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
  if (state.mode === "live" && (!liveGateOpen() || !state.liveUnlocked)) {
    return res.status(403).json({ error: "Live mode is locked" });
  }
  if (state.sessionTrades >= state.sessionLimit) {
    return res.status(400).json({ error: "Session trade limit reached. Manually convert to USDC." });
  }
  state.running = true;
  if (!state.sessionStartTime) state.sessionStartTime = new Date().toISOString();
  state.dailyStartBalance = state.mode === "paper" ? state.paperBalance : state.paperBalance;
  writeState();
  res.json({ ok: true, running: true });
});

app.post("/api/stop", auth, (_req, res) => {
  state.running = false;
  writeState();
  res.json({ ok: true, running: false });
});

app.post("/api/paper/trade", auth, (req, res) => {
  if (state.mode !== "paper") return res.status(400).json({ error: "Switch to paper mode first" });
  if (!state.running) return res.status(400).json({ error: "Trading session is stopped" });
  if (state.sessionTrades >= state.sessionLimit) return res.status(400).json({ error: "Session limit reached" });
  if (!riskAllowed()) return res.status(400).json({ error: state.lastDecision });
  const market = latestMarket || { priceUsd: 100, change24hPct: 0 };

  if (!state.position) {
    const amount = Math.max(
      0.001,
      Math.min(Number(req.body.amountUi || state.amountUi), state.paperSol * (state.maxPositionPct / 100))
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
      return res.status(400).json({ error: state.lastDecision });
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
    const trade = {
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      mode: "paper",
      pair: "SOL-USDC",
      amount,
      resultAmount: null,
      profit: null,
      changeBps: 0,
      priceUsd: market.priceUsd,
      source: market.source || "derived"
    };
    state.trades.unshift(trade);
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
      return res.json({ ok: true, trade: null, decision: state.lastDecision });
    }
    state.paperSol += resultAmount;
    state.paperUsdc += netProfit * market.priceUsd;
    state.paperBalance = state.paperUsdc + state.paperSol * market.priceUsd;
    state.lastExitPriceUsd = market.priceUsd;
    state.lastDecision = close.reason === "stop-loss"
      ? "Paper stop-loss closed the position"
      : "Paper position closed at positive net profit";
    const trade = {
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      mode: "paper",
      pair: "SOL-USDC",
      amount: position.amount,
      resultAmount,
      profit: netProfit * market.priceUsd,
      changeBps,
      priceUsd: market.priceUsd,
      source: market.source || "derived"
    };
    state.trades.unshift(trade);
    state.position = null;
  }
  state.trades = state.trades.slice(0, 500);
  writeState();
  res.json({ ok: true, trade });
});

app.post("/api/live/swap", auth, async (req, res) => {
  if (!liveGateOpen() || state.mode !== "live" || !state.liveUnlocked) {
    return res.status(403).json({ error: "Live trading is not unlocked" });
  }
  if (!state.running) return res.status(400).json({ error: "Trading session is stopped" });
  if (state.sessionTrades >= state.sessionLimit) return res.status(400).json({ error: "Session limit reached" });
  try {
    const market = latestMarket || await fetchLatestMarket();
    if (!state.position) {
      const amount = Number(req.body.amountUi || state.amountUi);
      const opportunity = isEntryOpportunity({
        change24hPct: market?.change24hPct || 0,
        amountSol: amount,
        priceUsd: market?.priceUsd || 0,
        lastExitPriceUsd: state.lastExitPriceUsd,
        networkFeeSol: state.maxGasSol,
        slippageBps: state.slippageBps
      });
      if (!state.allowEntries || !opportunity.enter) {
        throw new Error(opportunity.enter ? "Live entries disabled" : "No real entry opportunity after fees and slippage");
      }
      const { quote } = await getQuote(SOL_MINT, USDC_MINT, amount);
      const signature = await executeJupiterSwap(SOL_MINT, USDC_MINT, amount);
      state.position = {
        amount,
        entryUsdc: Number(quote.outAmount) / 1e6,
        entryPrice: market?.priceUsd || Number(quote.outAmount) / 1e6,
        entryTime: new Date().toISOString(),
        roundTripCost: opportunity.roundTripCost
      };
      state.sessionTrades += 1;
      state.totalTrades += 1;
      state.trades.unshift({
        id: crypto.randomUUID(), time: new Date().toISOString(), mode: "live",
        pair: "SOL-USDC", amount, signature, profit: null
      });
      state.lastDecision = `Live position opened: ${signature}`;
    } else {
      const position = state.position;
      const { quote } = await getQuote(USDC_MINT, SOL_MINT, position.entryUsdc);
      const outAmount = Number(quote.outAmount) / 1e9;
      const netProfit = netProfitSol(outAmount, position.amount, position.roundTripCost);
      const close = shouldClosePosition({
        netProfit,
        currentPrice: market?.priceUsd || position.entryPrice,
        entryPrice: position.entryPrice,
        stopLossPct: state.stopLossPct
      });
      if (!close.close) throw new Error("No positive net profit and stop loss is clear");
      const signature = await executeJupiterSwap(USDC_MINT, SOL_MINT, position.entryUsdc);
      state.lastExitPriceUsd = market?.priceUsd || position.entryPrice;
      state.trades.unshift({
        id: crypto.randomUUID(), time: new Date().toISOString(), mode: "live",
        pair: "USDC-SOL", amount: position.entryUsdc, signature, profit: netProfit
      });
      state.lastDecision = close.reason === "stop-loss"
        ? `Live stop-loss closed: ${signature}`
        : `Live net-profit closed: ${signature}`;
      state.position = null;
    }
    state.trades = state.trades.slice(0, 500);
    if (state.sessionTrades >= state.sessionLimit) state.running = false;
    writeState();
    res.json({ ok: true, position: state.position, trades: state.trades.slice(0, 1) });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/convert-usdc", auth, async (req, res) => {
  if (state.mode !== "live") {
    state.running = false;
    state.sessionTrades = 0;
    state.sessionStartTime = null;
    state.lastDecision = "Paper session settled; no real funds moved";
    writeState();
    return res.json({ ok: true, mode: "paper", note: "Paper session ended; no real funds moved." });
  }
  if (!liveGateOpen() || !state.liveUnlocked) return res.status(403).json({ error: "Live mode is locked" });

  const keypair = loadKeypair();
  if (!keypair) return res.status(400).json({ error: "SOLANA_PRIVATE_KEY is missing" });
  const inputMint = req.body.inputMint || SOL_MINT;
  const amountUi = req.body.amountUi;

  try {
    if (!amountUi) throw new Error("amountUi is required for a manual conversion");
    const { quote } = await getQuote(inputMint, USDC_MINT, amountUi);
    const headers = { "Content-Type": "application/json" };
    if (jupiterKey) headers["x-api-key"] = jupiterKey;
    const swapResponse = await fetch("https://api.jup.ag/swap/v1/swap", {
      method: "POST",
      headers,
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: keypair.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        dynamicSlippage: true
      })
    });
    if (!swapResponse.ok) throw new Error(`Jupiter swap ${swapResponse.status}: ${await swapResponse.text()}`);
    const swap = await swapResponse.json();
    const txBytes = Buffer.from(swap.swapTransaction, "base64");
    let signedBytes;
    try {
      const tx = VersionedTransaction.deserialize(txBytes);
      tx.sign([keypair]);
      signedBytes = tx.serialize();
    } catch {
      const tx = Transaction.from(txBytes);
      tx.sign(keypair);
      signedBytes = tx.serialize();
    }
    const signature = await connection.sendRawTransaction(signedBytes, { skipPreflight: false, maxRetries: 2 });
    await connection.confirmTransaction(signature, "confirmed");
    state.running = false;
    state.sessionTrades = 0;
    state.sessionStartTime = null;
    writeState();
    res.json({ ok: true, signature, sessionTradesReset: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});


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
      pool, apiKey: jupiterKey, scanMarket: scanMultiTokenMarket,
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
      pool, apiKey: jupiterKey, scanMarket: scanMultiTokenMarket,
      quoteRoundTrip: getTokenRoundTripQuote, quoteSell: getTokenSellQuote
    });
  } catch (error) {
    console.error("Multi-token paper tick failed:", error.message);
  } finally {
    multiTokenPaperTickBusy = false;
  }
}, Math.max(5000, Number(process.env.PAPER_ENGINE_INTERVAL_MS || 15000)));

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
