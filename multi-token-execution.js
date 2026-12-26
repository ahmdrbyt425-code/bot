export function assertMultiTokenLiveGates(_env = process.env) {
  throw new Error("Live execution is disabled in this build. Paper mode only.");
}

export function assertJupiterRoutePolicy(quote) {
  const routeLabels = (quote?.routePlan || []).map(step => String(step.swapInfo?.label || ""));
  if (routeLabels.some(label => /^raydium/i.test(label))) {
    throw new Error("Jupiter selected a Raydium liquidity route; trade blocked by policy");
  }
  return true;
}

export function assertSafeSwapQuote(quote, {
  inputMint,
  outputMint,
  inputAmount,
  maxPriceImpactPct = 0.5
}) {
  if (!quote || quote.inputMint !== inputMint || quote.outputMint !== outputMint) {
    throw new Error("Jupiter quote mint pair does not match the requested pair");
  }
  if (String(quote.inAmount) !== String(inputAmount)) {
    throw new Error("Jupiter quote input amount does not match the requested amount");
  }
  if (!/^[0-9]+$/.test(String(quote.outAmount)) || BigInt(quote.outAmount) <= 0n) {
    throw new Error("Jupiter quote has an invalid output amount");
  }
  const impact = Number(quote.priceImpactPct || 0);
  if (!Number.isFinite(impact) || Math.abs(impact) * 100 > maxPriceImpactPct) {
    throw new Error(`Jupiter Price impact exceeds configured limit (${impact}%)`);
  }
  return true;
}

export async function executeMultiTokenSwap() {
  throw new Error("Live execution is disabled in this build. Paper mode only.");
}
