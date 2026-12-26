import test from "node:test";
import assert from "node:assert/strict";
import { analyzeToken, selectBestOpportunity, allocateDynamicUsdc } from "./multi-token.js";

const base = {
  mint: "configured-mint",
  market: { liquidityUsd: 100000, volume24hUsd: 500000, expectedMovePct: 1.2 },
  quote: { priceImpactPct: 0.1, roundTripCostPct: 0.3 }
};

test("worker rejects unknown symbols and missing mint addresses", () => {
  assert.equal(analyzeToken({ symbol: "FAKE", ...base }).eligible, false);
  assert.match(analyzeToken({ symbol: "RAY", ...base, mint: "" }).reason, /Mint/);
});

test("worker rejects an opportunity whose expected move does not cover round-trip costs", () => {
  const result = analyzeToken({ symbol: "RAY", ...base, market: { ...base.market, expectedMovePct: 0.2 } });
  assert.equal(result.eligible, false);
});

test("core selects the eligible opportunity with the highest score", () => {
  const a = analyzeToken({ symbol: "RAY", ...base });
  const b = analyzeToken({ symbol: "JUP", ...base, market: { ...base.market, expectedMovePct: 2 } });
  assert.equal(selectBestOpportunity([a, b]).symbol, "JUP");
});

test("dynamic allocation preserves the reserve and obeys the position cap", () => {
  const opportunity = { eligible: true };
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, reservePct: 20, maxPositionPct: 70, opportunity }), 70);
  assert.equal(allocateDynamicUsdc({ availableUsdc: 100, opportunity: null }), 0);
});
