import { TOKEN_SYMBOLS, analyzeToken, selectBestOpportunity } from "./multi-token.js";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_ENV = {
  RAY: "RAY_MINT",
  JUP: "JUP_MINT",
  BONK: "BONK_MINT",
  ORCA: "ORCA_MINT",
  PUMP: "PUMP_MINT"
};

async function readJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  return response.json();
}

export async function getJupiterQuote(inputMint, outputMint, amount, apiKey = "", slippageBps = 50) {
  const params = new URLSearchParams({
    inputMint, outputMint, amount: String(amount),
    slippageBps: String(slippageBps), restrictIntermediateTokens: "true"
  });
  const headers = apiKey ? { "x-api-key": apiKey } : {};
  return readJson(`https://api.jup.ag/swap/v1/quote?${params}`, headers);
}

function validMint(mint) {
  return typeof mint === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint);
}

export async function getTokenMarket(symbol, mint) {
  if (!TOKEN_SYMBOLS.includes(symbol) || !validMint(mint)) throw new Error("Unsupported token or invalid mint address");
  const pairs = await readJson(`https://api.dexscreener.com/token-pairs/v1/solana/${encodeURIComponent(mint)}`);
  const pair = (Array.isArray(pairs) ? pairs : [])
    .filter(item =>
      item.chainId === "solana" &&
      item.baseToken?.address === mint &&
      String(item.baseToken?.symbol || "").toUpperCase() === symbol
    )
    .sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
  if (!pair) throw new Error(`No verified ${symbol} market pair found for configured mint`);
  const decimals = Number(pair.baseToken?.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("Token decimals are missing or invalid");
  return {
    symbol, mint, decimals, priceUsd: Number(pair.priceUsd),
    liquidityUsd: Number(pair.liquidity?.usd || 0),
    volume24hUsd: Number(pair.volume?.h24 || 0),
    momentum1hPct: Number(pair.priceChange?.h1 || 0),
    pairAddress: pair.pairAddress || null
  };
}

export async function getTokenRoundTripQuote({ symbol, mint, usdcAmount, apiKey = "", slippageBps = 50 }) {
  const amount = Number(usdcAmount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("USDC amount must be positive");
  const market = await getTokenMarket(symbol, mint);
  const buy = await getJupiterQuote(USDC_MINT, mint, Math.floor(amount * 1e6), apiKey, slippageBps);
  if (!buy.outAmount || Number(buy.outAmount) <= 0) throw new Error("Jupiter buy quote is unavailable");
  const sell = await getJupiterQuote(mint, USDC_MINT, buy.outAmount, apiKey, slippageBps);
  if (!sell.outAmount || Number(sell.outAmount) <= 0) throw new Error("Jupiter reverse quote is unavailable");
  const returnedUsdc = Number(sell.outAmount) / 1e6;
  const roundTripCostPct = Math.max(0, (1 - returnedUsdc / amount) * 100);
  const impactPct = Math.max(
    Math.abs(Number(buy.priceImpactPct || 0) * 100),
    Math.abs(Number(sell.priceImpactPct || 0) * 100)
  );
  return { market, buy, sell, returnedUsdc, roundTripCostPct, impactPct };
}

export async function getTokenSellQuote({ mint, rawTokenAmount, apiKey = "", slippageBps = 50 }) {
  if (!validMint(mint)) throw new Error("Invalid token mint");
  const amount = String(rawTokenAmount);
  if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) throw new Error("Invalid token amount");
  return getJupiterQuote(mint, USDC_MINT, amount, apiKey, slippageBps);
}

/** Read-only analysis: no transaction is built, signed, or submitted. */
export async function scanMultiTokenMarket({ apiKey = "", usdcProbe = 1 } = {}) {
  const analyses = await Promise.all(TOKEN_SYMBOLS.map(async symbol => {
    const mint = process.env[TOKEN_ENV[symbol]]?.trim();
    if (!validMint(mint)) return { symbol, eligible: false, reason: `${TOKEN_ENV[symbol]} is missing or invalid` };
    try {
      const { market, returnedUsdc, roundTripCostPct, impactPct } =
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
        ...analysis, priceUsd: market.priceUsd, momentum1hPct: market.momentum1hPct,
        roundTripReturnUsdc: returnedUsdc, tokenDecimals: market.decimals
      };
    } catch (error) {
      return { symbol, mint, eligible: false, reason: error.message };
    }
  }));
  return {
    mode: "read-only-analysis", executionEnabled: false,
    scannedAt: new Date().toISOString(), probeUsdc: usdcProbe,
    analyses, bestOpportunity: selectBestOpportunity(analyses)
  };
}
