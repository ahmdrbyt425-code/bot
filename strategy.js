export function estimateRoundTripCostSol(amountSol, networkFeeSol, slippageBps) {
  return networkFeeSol + (amountSol * 2 * slippageBps) / 10_000;
}

export function netProfitSol(exitAmountSol, entryAmountSol, roundTripCostSol) {
  return exitAmountSol - entryAmountSol - roundTripCostSol;
}

export function shouldClosePosition({
  netProfit,
  currentPrice,
  entryPrice,
  stopLossPct
}) {
  const stopLossTriggered = currentPrice <= entryPrice * (1 - stopLossPct / 100);
  return {
    close: netProfit > 0 || stopLossTriggered,
    reason: stopLossTriggered ? "stop-loss" : netProfit > 0 ? "net-profit" : "hold"
  };
}

export function isEntryOpportunity({
  change24hPct,
  amountSol,
  priceUsd,
  lastExitPriceUsd,
  networkFeeSol,
  slippageBps
}) {
  const roundTripCost = estimateRoundTripCostSol(amountSol, networkFeeSol, slippageBps);
  const expectedMove = amountSol * Math.abs(change24hPct) / 100;
  const reentryBlocked = lastExitPriceUsd != null &&
    priceUsd >= lastExitPriceUsd * (1 - (roundTripCost / amountSol));
  return {
     enter: Math.abs(change24hPct) >= 0.75 &&
      expectedMove > roundTripCost &&
      !reentryBlocked,
    roundTripCost,
    expectedMove
  };
}
