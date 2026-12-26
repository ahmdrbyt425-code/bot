export const TOKEN_SYMBOLS = ["RAY", "JUP", "BONK", "ORCA", "PUMP"];

/**
 * Each worker evaluates one configured mint. Market data and executable quotes
 * are injected by the caller so workers cannot submit transactions.
 */
export function analyzeToken({ symbol, mint, market, quote, minLiquidityUsd = 25000, maxImpactPct = 0.5 }) {
  if (!TOKEN_SYMBOLS.includes(symbol)) return { symbol, eligible: false, reason: "Unsupported token" };
  if (!mint) return { symbol, eligible: false, reason: "Mint address is not configured" };
  if (!market || !quote) return { symbol, eligible: false, reason: "Market data or Jupiter quote unavailable" };
  const liquidityUsd = Number(market.liquidityUsd);
  const volume24hUsd = Number(market.volume24hUsd);
  const impactPct = Number(quote.priceImpactPct);
  const expectedMovePct = Number(market.expectedMovePct);
  const roundTripCostPct = Number(quote.roundTripCostPct);
  if (![liquidityUsd, volume24hUsd, impactPct, expectedMovePct, roundTripCostPct].every(Number.isFinite)) {
    return { symbol, eligible: false, reason: "Incomplete numeric market/quote data" };
  }
  if (liquidityUsd < minLiquidityUsd) return { symbol, eligible: false, reason: "Liquidity below threshold" };
  if (impactPct > maxImpactPct) return { symbol, eligible: false, reason: "Price impact above threshold" };
  const netEdgePct = expectedMovePct - roundTripCostPct;
  if (netEdgePct <= 0) return { symbol, eligible: false, reason: "No positive expected edge after round-trip costs", netEdgePct };
  const liquidityScore = Math.min(1, liquidityUsd / (minLiquidityUsd * 10));
  const volumeScore = Math.min(1, volume24hUsd / (minLiquidityUsd * 20));
  const impactPenalty = Math.max(0, impactPct / maxImpactPct);
  const score = netEdgePct * (0.5 + 0.25 * liquidityScore + 0.25 * volumeScore) * (1 - 0.5 * impactPenalty);
  return { symbol, mint, eligible: true, netEdgePct, score, expectedMovePct, roundTripCostPct, liquidityUsd, volume24hUsd, impactPct };
}

export function selectBestOpportunity(analyses) {
  const eligible = analyses.filter(item => item.eligible && Number.isFinite(item.score));
  eligible.sort((a, b) => b.score - a.score);
  return eligible[0] || null;
}

export function allocateDynamicUsdc({ availableUsdc, reservePct = 20, maxPositionPct = 70, opportunity }) {
  const balance = Number(availableUsdc);
  if (!Number.isFinite(balance) || balance <= 0 || !opportunity?.eligible) return 0;
  const deployable = balance * (1 - reservePct / 100);
  return Math.max(0, Math.min(deployable, balance * maxPositionPct / 100));
}
