import test from "node:test";
import assert from "node:assert/strict";
import { analyzeToken, selectBestOpportunity, allocateDynamicUsdc } from "./multi-token.js";
import { paperExitDecision } from "./multi-token-paper.js";

const base = {
  mint: "ConfiguredMint1111111111111111111111111111",
  market: { liquidityUsd: 100000, volume24hUsd: 500000, momentum1hPct: 1.2 },
  quote: { priceImpactPct: 0.1, roundTripCostPct: 0.3 }
};

test("rejects unknown symbols and missing mint addresses", () => {
  assert.equal(analyzeToken({ symbol: "FAKE", ...base }).eligible, false);
  assert.match(analyzeToken({ symbol: "JUP", ...base, mint: "" }).reason, /Mint/);
});

test("rejects insufficient liquidity, volume, and excessive price impact", () => {
  assert.equal(analyzeToken({ symbol: "JUP", ...base, market: { ...base.market, liquidityUsd: 10 } }).eligible, false);
  assert.equal(analyzeToken({ symbol: "JUP", ...base, market: { ...base.market, volume24hUsd: 10 } }).eligible, false);
  assert.equal(analyzeToken({ symbol: "JUP", ...base, quote: { ...base.quote, priceImpactPct: 1 } }).eligible, false);
});

test("historical momentum must clear quote costs and is not treated as a forecast", () => {
  const weak = analyzeToken({ symbol: "JUP", ...base, market: { ...base.market, momentum1hPct: 0.2 } });
  assert.equal(weak.eligible, false);
  const good = analyzeToken({ symbol: "JUP", ...base });
  assert.equal(good.eligible, true);
  assert.equal("expectedMovePct" in good, false);
});

test("core selects the eligible candidate with the highest score", () => {
  const a = analyzeToken({ symbol: "JUP", ...base });
  const b = analyzeToken({ symbol: "JUP", ...base, market: { ...base.market, momentum1hPct: 2 } });
  assert.equal(selectBestOpportunity([a, b]).symbol, "JUP");
});

test("dynamic allocation preserves the reserve and obeys the position cap", () => {
  const opportunity = { eligible: true };
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 70, opportunity }), 70);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 100, opportunity }), 80);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, opportunity: null }), 0);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 100, opportunity }), 0);
});

test("paper engine closes only at configured net-profit or stop-loss thresholds", () => {
  assert.equal(paperExitDecision({ investedUsdc: 70, exitUsdc: 70.1 }).close, false);
  assert.equal(paperExitDecision({ investedUsdc: 70, exitUsdc: 70.5 }).reason, "net-profit");
  assert.equal(paperExitDecision({ investedUsdc: 70, exitUsdc: 68, stopLossPct: 2 }).reason, "stop-loss");
});
