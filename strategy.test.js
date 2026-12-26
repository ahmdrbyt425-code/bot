import test from "node:test";
import assert from "node:assert/strict";
import {
  estimateRoundTripCostSol,
  isEntryOpportunity,
  netProfitSol,
  shouldClosePosition
} from "./strategy.js";

test("round-trip costs include both slippage legs and the fee reserve", () => {
  assert.equal(estimateRoundTripCostSol(1, 0.001, 10), 0.003);
});

test("a position closes at the first positive net result after costs", () => {
  assert.ok(Math.abs(netProfitSol(1.002, 1, 0.001) - 0.001) < 1e-12);
  assert.deepEqual(shouldClosePosition({
    netProfit: 0.001,
    currentPrice: 100,
    entryPrice: 100,
    stopLossPct: 1
  }), { close: true, reason: "net-profit" });
});

test("a position remains open while net profit is not positive and stop loss is clear", () => {
  assert.deepEqual(shouldClosePosition({
    netProfit: 0,
    currentPrice: 100.5,
    entryPrice: 100,
    stopLossPct: 1
  }), { close: false, reason: "hold" });
});

test("stop loss closes a losing position", () => {
  assert.deepEqual(shouldClosePosition({
    netProfit: -0.02,
    currentPrice: 98,
    entryPrice: 100,
    stopLossPct: 1
  }), { close: true, reason: "stop-loss" });
});

test("entry is skipped when costs exceed the estimated move or re-entry is too soon", () => {
  const base = {
    change24hPct: -0.2,
    amountSol: 1,
    priceUsd: 100,
    lastExitPriceUsd: null,
    networkFeeSol: 0.001,
    slippageBps: 10
  };
  assert.equal(isEntryOpportunity(base).enter, false);
  assert.equal(isEntryOpportunity({
    ...base,
    change24hPct: -2,
    lastExitPriceUsd: 100
  }).enter, false);
  assert.equal(isEntryOpportunity({
    ...base,
    change24hPct: -2,
    priceUsd: 97,
    lastExitPriceUsd: 100
  }).enter, true);
});
