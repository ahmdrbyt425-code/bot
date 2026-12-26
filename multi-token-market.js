import { TOKEN_SYMBOLS, analyzeToken, selectBestOpportunity } from "./multi-token.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const TOKEN_ENV = {
  RAY: "RAY_MINT",
  JUP: "JUP_MINT",
  BONK: "BONK_MINT",
  ORCA: "ORCA_MINT",
  PUMP: "PUMP_MINT"
};
const metadataCache = new Map();
const TOKEN_CACHE_TTL_MS = 60_000;
const API_ROOT = "https://api.jup.ag";

async function readJupiterJson(url, apiKey = "") {
  const headers = apiKey ? { "x-api-key": apiKey } : {};
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Jupiter API HTTP ${response.status}: ${body.slice(0, 250)}`);
  }
  return response.json();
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
  const [metadata, priceResponse] = await Promise.all([
    getJupiterTokenMetadata(symbol, mint, apiKey),
    readJupiterJson(`${API_ROOT}/price/v3?ids=${encodeURIComponent(mint)}`, apiKey)
  ]);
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
  return {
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
}

export async function getTokenRoundTripQuote({
  symbol, mint, usdcAmount, apiKey = "", slippageBps = 50
}) {
  const amount = Number(usdcAmount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("USDC amount must be positive");
  const market = await getTokenMarket(symbol, mint, apiKey);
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
  const analyses = await Promise.all(TOKEN_SYMBOLS.map(async symbol => {
    // SOL is the canonical wrapped-SOL mint; do not allow an environment override.
    const mint = symbol === "SOL" ? SOL_MINT : process.env[TOKEN_ENV[symbol]]?.trim();
    if (!validMint(mint)) {
      return { symbol, eligible: false, reason: `${TOKEN_ENV[symbol] || "SOL_MINT"} is missing or invalid` };
    }
    try {
      const { market, buy, sell, returnedUsdc, roundTripCostPct, impactPct } =
        await getTokenRoundTripQuote({ symbol, mint, usdcAmount: usdcProbe, apiKey });
      const analysis = analyzeToken({
        symbol, mint,
        market: {
          liquidityUsd: market.liquidityUsd,
          volume24hUsd: market.volume24hUsd,
          momentum1hPct: market.momentum1hPct
        },
        quote: { priceImpactPct: impactPct, roundTripCostPct }
      });
      return {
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
      };
    } catch (error) {
      return { symbol, mint, eligible: false, reason: error.message };
    }
  }));
  return {
    mode: "read-only-analysis",
    executionEnabled: false,
    marketDataProvider: "Jupiter Tokens API V2 + Price API V3",
    quoteProvider: "Jupiter Swap API",
    scannedAt: new Date().toISOString(),
    probeUsdc: usdcProbe,
    analyses,
    bestOpportunity: selectBestOpportunity(analyses)
  };
}
