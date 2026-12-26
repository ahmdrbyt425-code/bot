import test from "node:test";
import assert from "node:assert/strict";
import {
  assertMultiTokenLiveGates,
  assertSafeSwapQuote,
  assertJupiterRoutePolicy,
  executeMultiTokenSwap
} from "./multi-token-execution.js";

const gatesOpen = {
  LIVE_TRADING_ENABLED: "true",
  LIVE_TRADING_RELEASE_APPROVED: "true",
  MULTI_TOKEN_LIVE_ENABLED: "true"
};

test("multi-token live executor remains build-locked even if every environment gate is true", () => {
  assert.throws(() => assertMultiTokenLiveGates({}), /disabled in this build/);
  assert.throws(() => assertMultiTokenLiveGates(gatesOpen), /disabled in this build/);
});

test("swap quote must match exact input and output mints and amount", () => {
  const quote = {
    inputMint: "USDC_MINT",
    outputMint: "TOKEN_MINT",
    inAmount: "1000000",
    outAmount: "2500000",
    priceImpactPct: "0.001"
  };
  assert.equal(assertSafeSwapQuote(quote, {
    inputMint: "USDC_MINT",
    outputMint: "TOKEN_MINT",
    inputAmount: "1000000",
    maxPriceImpactPct: 0.5
  }), true);
  assert.throws(() => assertSafeSwapQuote(quote, {
    inputMint: "WRONG_MINT",
    outputMint: "TOKEN_MINT",
    inputAmount: "1000000"
  }), /mint pair/);
  assert.throws(() => assertSafeSwapQuote(quote, {
    inputMint: "USDC_MINT",
    outputMint: "TOKEN_MINT",
    inputAmount: "1000001"
  }), /input amount/);
});

test("Jupiter route policy blocks Raydium liquidity even when returned by Jupiter", () => {
  const quote = {
    routePlan: [
      { swapInfo: { label: "Orca Whirlpool" } },
      { swapInfo: { label: "Raydium CLMM" } }
    ]
  };
  assert.throws(() => assertJupiterRoutePolicy(quote), /Raydium liquidity route/);
  assert.doesNotThrow(() => assertJupiterRoutePolicy({
    routePlan: [{ swapInfo: { label: "Orca Whirlpool" } }]
  }));
});

test("swap quote rejects empty output and excessive price impact", () => {
  const base = {
    inputMint: "USDC_MINT",
    outputMint: "TOKEN_MINT",
    inAmount: "1000000",
    outAmount: "2500000",
    priceImpactPct: "0.001"
  };
  assert.throws(() => assertSafeSwapQuote({ ...base, outAmount: "0" }, {
    inputMint: "USDC_MINT", outputMint: "TOKEN_MINT", inputAmount: "1000000"
  }), /invalid output/);
  assert.throws(() => assertSafeSwapQuote({ ...base, priceImpactPct: "0.02" }, {
    inputMint: "USDC_MINT", outputMint: "TOKEN_MINT", inputAmount: "1000000", maxPriceImpactPct: 0.5
  }), /Price impact/);
});

test("swap transaction execution is unavailable in this paper-only build", async () => {
  await assert.rejects(executeMultiTokenSwap(), /Live execution is disabled in this build/);
});
