import test from "node:test";
import assert from "node:assert/strict";
import { TOKEN_SYMBOLS, analyzeToken, selectBestOpportunity, allocateDynamicUsdc } from "../multi-token.js";

test("the market scanner tracks only the approved Jupiter assets", () => {
  assert.deepEqual(TOKEN_SYMBOLS, ["SOL", "JUP", "BONK", "ORCA", "PUMP"]);
});

test("analyzeToken rejects incomplete or non-finite market data", () => {
  const result = analyzeToken({
    symbol: "SOL", mint: "So11111111111111111111111111111111111111112",
    market: { liquidityUsd: 500000, volume24hUsd: 1000000, momentum1hPct: 1 },
    quote: { priceImpactPct: Number.NaN, roundTripCostPct: 0.1 }
  });
  assert.equal(result.eligible, false);
  assert.match(result.reason, /numeric/);
});

test("analyzeToken admits a candidate only after liquidity, impact and quote-cost filters", () => {
  const result = analyzeToken({
    symbol: "SOL", mint: "So11111111111111111111111111111111111111112",
    market: { liquidityUsd: 500000, volume24hUsd: 1000000, momentum1hPct: 1 },
    quote: { priceImpactPct: 0.1, roundTripCostPct: 0.2 }
  });
  assert.equal(result.eligible, true);
  assert.ok(result.score > 0);
});

test("selectBestOpportunity returns the highest eligible score only", () => {
  const best = selectBestOpportunity([
    { symbol: "JUP", eligible: true, score: 1 },
    { symbol: "SOL", eligible: true, score: 2 },
    { symbol: "BONK", eligible: false, score: 99 }
  ]);
  assert.equal(best.symbol, "SOL");
});

test("allocation respects reserve and position caps", () => {
  const opportunity = { eligible: true };
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 70, opportunity }), 70);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 10, opportunity }), 10);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 70, opportunity: { eligible: false } }), 0);
});
