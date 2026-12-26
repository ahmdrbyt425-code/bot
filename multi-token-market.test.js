import test from "node:test";
import assert from "node:assert/strict";
import { getJupiterQuote, getTokenMarket, getTokenSellQuote } from "./multi-token-market.js";

const originalFetch = globalThis.fetch;

test("Jupiter is the only quote provider", async () => {
  const calls = [];
  const inputMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const outputMint = "So11111111111111111111111111111111111111112";
  globalThis.fetch = async url => {
    calls.push(String(url));
    return { ok: true, json: async () => ({
      inputMint, outputMint, inAmount: "1000000", outAmount: "12345",
      priceImpactPct: "0.001", routePlan: [{ swapInfo: { label: "Orca Whirlpool" } }]
    }) };
  };
  try {
    const quote = await getJupiterQuote(inputMint, outputMint, "1000000", "test-key");
    assert.equal(quote.provider, "Jupiter");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^https:\/\/api\.jup\.ag\/swap\/v1\/quote/);
    assert.match(calls[0], /excludeDexes=Raydium/);
  } finally { globalThis.fetch = originalFetch; }
});

test("Jupiter outage fails closed and never calls Raydium or another DEX", async () => {
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return { ok: false, status: 503, text: async () => "temporarily unavailable" };
  };
  try {
    await assert.rejects(getJupiterQuote("inputMint", "outputMint", "1000000", "test-key"), /Jupiter API HTTP 503/);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^https:\/\/api\.jup\.ag\//);
  } finally { globalThis.fetch = originalFetch; }
});

test("token decimals, identity and price are sourced from Jupiter", async () => {
  const mint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).includes("/tokens/v2/search")) {
      return { ok: true, json: async () => [{
        id: mint, symbol: "JUP", name: "Jupiter", decimals: 6, isVerified: true,
        audit: { isSus: false }, liquidity: 100000,
        stats1h: { volume: 100000, priceChange: 1.2 },
        stats24h: { volume: 200000, priceChange: 2.1 },
        holderCount: 5000, organicScore: 80
      }] };
    }
    return { ok: true, json: async () => ({
      [mint]: { usdPrice: 1.25, decimals: 6, blockId: 12345, priceChange24h: 2.1 }
    }) };
  };
  try {
    const market = await getTokenMarket("JUP", mint, "test-key");
    assert.equal(market.decimals, 6);
    assert.equal(market.priceUsd, 1.25);
    assert.equal(market.isVerified, true);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^https:\/\/api\.jup\.ag\/tokens\/v2\/search/);
    assert.match(calls[1], /^https:\/\/api\.jup\.ag\/price\/v3/);
  } finally { globalThis.fetch = originalFetch; }
});

test("token market rejects a Jupiter mint-symbol mismatch without issuing a price request", async () => {
  const mint = "11111111111111111111111111111111";
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => [{ id: mint, symbol: "FAKE", decimals: 6, isVerified: true }] };
  };
  try {
    await assert.rejects(getTokenMarket("JUP", mint), /did not match configured JUP mint/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("token sell quote accepts only a positive integer raw amount", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return { ok: true, json: async () => ({
      inputMint: mint,
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      inAmount: "123456789", outAmount: "1000000", priceImpactPct: "0.001"
    }) };
  };
  try {
    const quote = await getTokenSellQuote({ mint, rawTokenAmount: "123456789" });
    assert.equal(quote.provider, "Jupiter");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /amount=123456789/);
  } finally { globalThis.fetch = originalFetch; }
  await assert.rejects(getTokenSellQuote({ mint, rawTokenAmount: "12.5" }), /Invalid token amount/);
});

test("Jupiter 429 activates a global cooldown without retrying or falling back", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: name => name.toLowerCase() === "retry-after" ? "1" : null },
      text: async () => "Too many requests"
    };
  };
  try {
    await assert.rejects(
      getJupiterQuote("inputMint", "outputMint", "1000000", "test-key"),
      /Jupiter rate limited \(429\)/
    );
    await assert.rejects(
      getJupiterQuote("inputMint", "outputMint", "1000000", "test-key"),
      /rate-limit cooldown active/
    );
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
