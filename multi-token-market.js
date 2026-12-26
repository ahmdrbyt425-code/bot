import { TOKEN_SYMBOLS, analyzeToken, selectBestOpportunity } from "./multi-token.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_ENV = {
  JUP: "JUP_MINT",
  BONK: "BONK_MINT",
  ORCA: "ORCA_MINT",
  PUMP: "PUMP_MINT"
};
const metadataCache = new Map();
const marketCache = new Map();
const TOKEN_CACHE_TTL_MS = 10 * 60_000;
const MARKET_CACHE_TTL_MS = 30_000;
const API_ROOT = "https://api.jup.ag";
const JUPITER_MIN_REQUEST_GAP_MS = Math.max(1000, Math.min(5000, Number(process.env.JUPITER_MIN_REQUEST_GAP_MS || 1200)));
let requestQueue = Promise.resolve();
let nextRequestAt = 0;
let rateLimitedUntil = 0;
let cachedScan = null;
let cachedScanAt = 0;
let inFlightScan = null;

function scheduleJupiterRequest(task) {
  const scheduled = requestQueue.then(async () => {
    const now = Date.now();
    if (rateLimitedUntil > now) {
      const seconds = Math.ceil((rateLimitedUntil - now) / 1000);
      throw new Error("Jupiter rate-limit cooldown active; retry in about " + seconds + "s");
    }
    const waitMs = Math.max(0, nextRequestAt - now);
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    nextRequestAt = Date.now() + JUPITER_MIN_REQUEST_GAP_MS;
    return task();
  });
  requestQueue = scheduled.catch(() => {});
  return scheduled;
}

async function readJupiterJson(url, apiKey = "") {
  return scheduleJupiterRequest(async () => {
    const headers = apiKey ? { "x-api-key": apiKey } : {};
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
    if (response.status === 429) {
      const retryAfter = Number(response.headers?.get?.("retry-after") || 0) * 1000;
      const cooldownMs = Math.max(60_000, Math.min(180_000, retryAfter || 60_000));
      rateLimitedUntil = Date.now() + cooldownMs;
      const body = await response.text();
      throw new Error("Jupiter rate limited (429); pausing requests for " + Math.ceil(cooldownMs / 1000) + "s: " + body.slice(0, 180));
    }
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Jupiter API HTTP ${response.status}: ${body.slice(0, 250)}`);
    }
    return response.json();
  });
}

function validMint(mint) {
  return typeof mint === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint);
}

function finiteNumber(...values) {
  for (const value of values) {
    const number = Number(value);
    if (value !== undefined && value !== null && Number.isFinite(number)) return number;
  }
  return null;
}

async function getJupiterTokenMetadata(symbol, mint, apiKey = "") {
  const cached = metadataCache.get(mint);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.symbol !== symbol) throw new Error("Jupiter token metadata symbol mismatch");
    return cached;
  }
  const url = `${API_ROOT}/tokens/v2/search?query=${encodeURIComponent(mint)}`;
  const results = await readJupiterJson(url, apiKey);
  const token = Array.isArray(results) ? results.find(item => item.id === mint) : null;
  if (!token || String(token.symbol || "").toUpperCase() !== symbol) {
    throw new Error(`Jupiter token metadata did not match configured ${symbol} mint`);
  }
  if (token.isVerified !== true) throw new Error(`Jupiter does not mark ${symbol} as verified`);
  if (token.audit?.isSus === true) throw new Error(`Jupiter flags ${symbol} as suspicious`);
  const decimals = Number(token.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Jupiter returned invalid decimals for ${symbol}`);
  }
  const metadata = { ...token, symbol, mint, decimals, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS };
  metadataCache.set(mint, metadata);
  return metadata;
}

export async function getJupiterQuote(inputMint, outputMint, amount, apiKey = "", slippageBps = 50) {
  const params = new URLSearchParams({
    inputMint, outputMint, amount: String(amount),
    slippageBps: String(slippageBps), restrictIntermediateTokens: "true",
    excludeDexes: "Raydium,Raydium CLMM,Raydium CPMM"
  });
  const quote = await readJupiterJson(`${API_ROOT}/swap/v1/quote?${params}`, apiKey);
  const routeLabels = (quote.routePlan || []).map(step => String(step.swapInfo?.label || ""));
  if (routeLabels.some(label => /^raydium/i.test(label))) {
    throw new Error("Jupiter selected a Raydium liquidity route; trade blocked by policy");
  }
  if (quote.inputMint !== inputMint || quote.outputMint !== outputMint ||
      String(quote.inAmount) !== String(amount) ||
      !/^[0-9]+$/.test(String(quote.outAmount || "")) || BigInt(quote.outAmount) <= 0n) {
    throw new Error("Jupiter returned an invalid or mismatched swap quote");
  }
  return { ...quote, provider: "Jupiter" };
}

export async function getTokenMarket(symbol, mint, apiKey = "") {
  if (!TOKEN_SYMBOLS.includes(symbol) || !validMint(mint)) {
    throw new Error("Unsupported token or invalid mint address");
  }
  const cached = marketCache.get(mint);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const metadata = await getJupiterTokenMetadata(symbol, mint, apiKey);
  const priceResponse = await readJupiterJson(`${API_ROOT}/price/v3?ids=${encodeURIComponent(mint)}`, apiKey);
  const price = priceResponse?.[mint];
  if (!price || !Number.isFinite(Number(price.usdPrice)) || Number(price.usdPrice) <= 0) {
    throw new Error(`Jupiter Price API did not return a trusted current USD price for ${symbol}`);
  }
  const stats1h = metadata.stats1h || {};
  const stats24h = metadata.stats24h || {};
  const liquidityUsd = finiteNumber(price.liquidity, metadata.liquidity);
  const volume24hUsd = finiteNumber(
    stats24h.volume,
    stats24h.volumeUsd,
    Number.isFinite(Number(stats24h.buyVolume)) && Number.isFinite(Number(stats24h.sellVolume))
      ? Number(stats24h.buyVolume) + Number(stats24h.sellVolume) : null
  );
  const momentum1hPct = finiteNumber(stats1h.priceChange, stats1h.priceChangePct);
  const priceChange24hPct = finiteNumber(price.priceChange24h, stats24h.priceChange);
  if (liquidityUsd === null || volume24hUsd === null || momentum1hPct === null) {
    throw new Error(`Jupiter did not provide complete liquidity, 24h volume and 1h momentum data for ${symbol}`);
  }
  const value = {
    symbol, mint, name: metadata.name, decimals: Number(price.decimals ?? metadata.decimals),
    priceUsd: Number(price.usdPrice), blockId: price.blockId,
    priceCreatedAt: price.createdAt || null,
    priceChange24hPct,
    liquidityUsd, volume24hUsd, momentum1hPct,
    holderCount: Number(metadata.holderCount || 0),
    organicScore: Number(metadata.organicScore || 0),
    isVerified: metadata.isVerified === true,
    audit: metadata.audit || {}
  };
  marketCache.set(mint, { value, expiresAt: Date.now() + MARKET_CACHE_TTL_MS });
  return value;
}

export async function getTokenRoundTripQuote({
  symbol, mint, usdcAmount, apiKey = "", slippageBps = 50, market: suppliedMarket = null
}) {
  const amount = Number(usdcAmount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("USDC amount must be positive");
  const market = suppliedMarket || await getTokenMarket(symbol, mint, apiKey);
  const buy = await getJupiterQuote(USDC_MINT, mint, Math.floor(amount * 1e6), apiKey, slippageBps);
  const sell = await getJupiterQuote(mint, USDC_MINT, buy.outAmount, apiKey, slippageBps);
  const returnedUsdc = Number(sell.outAmount) / 1e6;
  const roundTripCostPct = Math.max(0, (1 - returnedUsdc / amount) * 100);
  const impactPct = Math.max(
    Math.abs(Number(buy.priceImpactPct || 0) * 100),
    Math.abs(Number(sell.priceImpactPct || 0) * 100)
  );
  return { market, buy, sell, returnedUsdc, roundTripCostPct, impactPct };
}

export async function getTokenSellQuote({
  mint, rawTokenAmount, apiKey = "", slippageBps = 50
}) {
  if (!validMint(mint)) throw new Error("Invalid token mint");
  const amount = String(rawTokenAmount);
  if (!/^[0-9]+$/.test(amount) || BigInt(amount) <= 0n) throw new Error("Invalid token amount");
  return getJupiterQuote(mint, USDC_MINT, amount, apiKey, slippageBps);
}

/** Read-only analysis. All token metadata, reference prices and executable
 * quotes are retrieved from Jupiter APIs only. */
export async function scanMultiTokenMarket({ apiKey = "", usdcProbe = 1 } = {}) {
  if (cachedScan && Date.now() - cachedScanAt < MARKET_CACHE_TTL_MS) {
    return { ...cachedScan, cacheHit: true };
  }
  if (inFlightScan) return inFlightScan;

  inFlightScan = (async () => {
    const analyses = [];
    for (const symbol of TOKEN_SYMBOLS) {
      const mint = symbol === "SOL" ? SOL_MINT : process.env[TOKEN_ENV[symbol]]?.trim();
      if (!validMint(mint)) {
        analyses.push({ symbol, eligible: false, reason: (TOKEN_ENV[symbol] || "SOL_MINT") + " is missing or invalid" });
        continue;
      }
      try {
        // Fundamentals first: do not spend quote requests on assets already
        // below liquidity, volume, or momentum thresholds.
        const market = await getTokenMarket(symbol, mint, apiKey);
        const preliminary = analyzeToken({
          symbol, mint,
          market: {
            liquidityUsd: market.liquidityUsd,
            volume24hUsd: market.volume24hUsd,
            momentum1hPct: market.momentum1hPct
          },
          quote: { priceImpactPct: 0, roundTripCostPct: 0 }
        });
        if (!preliminary.eligible) {
          analyses.push({ ...preliminary, mint, name: market.name, priceUsd: market.priceUsd, priceChange24hPct: market.priceChange24hPct, priceBlockId: market.blockId, priceCreatedAt: market.priceCreatedAt, tokenDecimals: market.decimals });
          continue;
        }
        const { buy, sell, returnedUsdc, roundTripCostPct, impactPct } =
          await getTokenRoundTripQuote({ symbol, mint, usdcAmount: usdcProbe, apiKey, market });
        const analysis = analyzeToken({
          symbol, mint,
          market: {
            liquidityUsd: market.liquidityUsd,
            volume24hUsd: market.volume24hUsd,
            momentum1hPct: market.momentum1hPct
          },
          quote: { priceImpactPct: impactPct, roundTripCostPct }
        });
        analyses.push({
          ...analysis,
          name: market.name,
          priceUsd: market.priceUsd,
          priceChange24hPct: market.priceChange24hPct,
          priceBlockId: market.blockId,
          priceCreatedAt: market.priceCreatedAt,
          momentum1hPct: market.momentum1hPct,
          holderCount: market.holderCount,
          organicScore: market.organicScore,
          audit: market.audit,
          roundTripReturnUsdc: returnedUsdc,
          tokenDecimals: market.decimals,
          buyProvider: buy.provider,
          sellProvider: sell.provider
        });
      } catch (error) {
        analyses.push({ symbol, mint, eligible: false, reason: error.message });
        if (/rate limited \(429\)|rate-limit cooldown/i.test(error.message)) {
          for (const remaining of TOKEN_SYMBOLS.slice(TOKEN_SYMBOLS.indexOf(symbol) + 1)) {
            const remainingMint = remaining === "SOL" ? SOL_MINT : process.env[TOKEN_ENV[remaining]]?.trim();
            analyses.push({ symbol: remaining, mint: remainingMint, eligible: false, reason: "Jupiter rate-limit cooldown active; scan paused fail-closed" });
          }
          break;
        }
      }
    }
    const result = {
      mode: "read-only-analysis",
      executionEnabled: false,
      marketDataProvider: "Jupiter Tokens API V2 + Price API V3",
      quoteProvider: "Jupiter Swap API",
      scannedAt: new Date().toISOString(),
      probeUsdc: usdcProbe,
      analyses,
      bestOpportunity: selectBestOpportunity(analyses)
    };
    cachedScan = result;
    cachedScanAt = Date.now();
    return result;
  })().finally(() => { inFlightScan = null; });
  return inFlightScan;
}
