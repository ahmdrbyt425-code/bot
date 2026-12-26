import { TOKEN_SYMBOLS, analyzeToken, selectBestOpportunity } from "./multi-token.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_ENV = {
  RAY: "RAY_MINT",
  JUP: "JUP_MINT",
  BONK: "BONK_MINT",
  ORCA: "ORCA_MINT",
  PUMP: "PUMP_MINT"
};

async function readJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

async function jupiterQuote(inputMint, outputMint, amount, apiKey) {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(amount),
    slippageBps: "50",
    restrictIntermediateTokens: "true"
  });
  const headers = apiKey ? { "x-api-key": apiKey } : {};
  return readJson(`https://api.jup.ag/swap/v1/quote?${params}`, headers);
}

/**
 * Read-only market scanner. It requires explicit mint addresses from the
 * deployment environment, checks a real buy/sell quote round trip, and never
 * creates, signs, or submits a transaction.
 */
export async function scanMultiTokenMarket({ apiKey = "", usdcProbe = 1 } = {}) {
  const analyses = await Promise.all(TOKEN_SYMBOLS.map(async symbol => {
    const mint = process.env[TOKEN_ENV[symbol]]?.trim();
    if (!mint) return { symbol, eligible: false, reason: `${TOKEN_ENV[symbol]} is not configured` };
    try {
      const pairs = await readJson(`https://api.dexscreener.com/token-pairs/v1/solana/${encodeURIComponent(mint)}`);
      const pair = (Array.isArray(pairs) ? pairs : [])
        .filter(item => item.chainId === "solana" && item.baseToken?.address === mint)
        .sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
      if (!pair) return { symbol, mint, eligible: false, reason: "No Solana liquidity pair found" };

      const buy = await jupiterQuote(USDC_MINT, mint, Math.floor(usdcProbe * 1e6), apiKey);
      if (!buy.outAmount || Number(buy.outAmount) <= 0) {
        return { symbol, mint, eligible: false, reason: "Jupiter buy quote unavailable" };
      }
      const sell = await jupiterQuote(mint, USDC_MINT, buy.outAmount, apiKey);
      if (!sell.outAmount || Number(sell.outAmount) <= 0) {
        return { symbol, mint, eligible: false, reason: "Jupiter reverse quote unavailable" };
      }

      const returnedUsdc = Number(sell.outAmount) / 1e6;
      const roundTripCostPct = Math.max(0, (1 - returnedUsdc / usdcProbe) * 100);
      const impactPct = Math.max(
        Math.abs(Number(buy.priceImpactPct || 0) * 100),
        Math.abs(Number(sell.priceImpactPct || 0) * 100)
      );
      // Positive 1h momentum is a ranking signal only, not a prediction.
      const momentum1hPct = Number(pair.priceChange?.h1 || 0);
      const analysis = analyzeToken({
        symbol,
        mint,
        market: {
          liquidityUsd: Number(pair.liquidity?.usd || 0),
          volume24hUsd: Number(pair.volume?.h24 || 0),
          expectedMovePct: Math.max(0, momentum1hPct)
        },
        quote: { priceImpactPct: impactPct, roundTripCostPct }
      });
      return { ...analysis, priceUsd: Number(pair.priceUsd || 0), momentum1hPct, roundTripReturnUsdc: returnedUsdc };
    } catch (error) {
      return { symbol, mint, eligible: false, reason: error.message };
    }
  }));

  return {
    mode: "read-only-analysis",
    executionEnabled: false,
    scannedAt: new Date().toISOString(),
    probeUsdc: usdcProbe,
    analyses,
    bestOpportunity: selectBestOpportunity(analyses)
  };
}
