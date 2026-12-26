export const TOKEN_SYMBOLS = ["SOL", "RAY", "JUP", "BONK", "ORCA", "PUMP"];

export function analyzeToken({
  symbol, mint, market, quote,
  minLiquidityUsd = 25000,
  minVolume24hUsd = 25000,
  maxImpactPct = 0.5,
  minSignalAfterCostsPct = 0.15
}) {
  if (!TOKEN_SYMBOLS.includes(symbol)) return { symbol, eligible: false, reason: "Unsupported token" };
  if (!mint) return { symbol, eligible: false, reason: "Mint address is not configured" };
  if (!market || !quote) return { symbol, eligible: false, reason: "Market data or Jupiter quote unavailable" };
  const liquidityUsd = Number(market.liquidityUsd);
  const volume24hUsd = Number(market.volume24hUsd);
  const impactPct = Number(quote.priceImpactPct);
  const momentum1hPct = Number(market.momentum1hPct);
  const roundTripCostPct = Number(quote.roundTripCostPct);
  if (![liquidityUsd, volume24hUsd, impactPct, momentum1hPct, roundTripCostPct].every(Number.isFinite)) {
    return { symbol, eligible: false, reason: "Incomplete numeric market/quote data" };
  }
  if (liquidityUsd < minLiquidityUsd) return { symbol, eligible: false, reason: "Liquidity below threshold" };
  if (volume24hUsd < minVolume24hUsd) return { symbol, eligible: false, reason: "24h volume below threshold" };
  if (impactPct > maxImpactPct) return { symbol, eligible: false, reason: "Price impact above threshold" };
  // Historical momentum is only a filter/ranking signal, never a forecast.
  const signalAfterCostsPct = momentum1hPct - roundTripCostPct;
  if (momentum1hPct <= 0 || signalAfterCostsPct < minSignalAfterCostsPct) {
    return { symbol, eligible: false, reason: "Historical momentum does not clear the quote-cost filter", signalAfterCostsPct };
  }
  const liquidityScore = Math.min(1, liquidityUsd / (minLiquidityUsd * 10));
  const volumeScore = Math.min(1, volume24hUsd / (minVolume24hUsd * 20));
  const impactPenalty = Math.min(1, impactPct / maxImpactPct);
  const score = signalAfterCostsPct * (0.5 + 0.25 * liquidityScore + 0.25 * volumeScore) * (1 - 0.5 * impactPenalty);
  return {
    symbol, mint, eligible: true, score, signalAfterCostsPct,
    momentum1hPct, roundTripCostPct, liquidityUsd, volume24hUsd, impactPct
  };
}

export function selectBestOpportunity(analyses) {
  return analyses.filter(item => item.eligible && Number.isFinite(item.score))
    .sort((a, b) => b.score - a.score)[0] || null;
}

export function allocateDynamicUsdc({ availableUsdc, reservePct = 20, maxPositionPct = 70, opportunity }) {
  const balance = Number(availableUsdc);
  const reserve = Number(reservePct);
  const cap = Number(maxPositionPct);
  if (!Number.isFinite(balance) || balance <= 0 || !opportunity?.eligible) return 0;
  if (![reserve, cap].every(Number.isFinite) || reserve < 0 || reserve >= 100 || cap <= 0 || cap > 100) return 0;
  const deployable = balance * (1 - reserve / 100);
  return Math.max(0, Math.min(deployable, balance * cap / 100));
}
