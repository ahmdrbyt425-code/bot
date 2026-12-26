import test from "node:test";
import assert from "node:assert/strict";
import { getPreferredQuote, getTokenMarket } from "./multi-token-market.js";

const originalFetch = globalThis.fetch;

test("Jupiter is the primary quote provider", async () => {
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ outAmount: "12345", priceImpactPct: "0.001" }) };
  };
  try {
    const quote = await getPreferredQuote("inputMint", "outputMint", "1000000", "test-key");
    assert.equal(quote.provider, "jupiter");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^https:\/\/api\.jup\.ag\//);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Raydium is used only when the Jupiter quote fails", async () => {
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).startsWith("https://api.jup.ag/")) {
      return { ok: false, status: 503, text: async () => "temporarily unavailable" };
    }
    return {
      ok: true,
      json: async () => ({ success: true, id: "quote-id", data: { outputAmount: "9876", priceImpactPct: 0.002 } })
    };
  };
  try {
    const quote = await getPreferredQuote("inputMint", "outputMint", "1000000", "test-key");
    assert.equal(quote.provider, "raydium");
    assert.equal(quote.outAmount, "9876");
    assert.equal(calls.length, 2);
    assert.match(calls[1], /^https:\/\/transaction-v1\.raydium\.io\/compute\/swap-base-in/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("token decimals are sourced from exact verified Jupiter mint metadata", async () => {
  const mint = "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R";
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).startsWith("https://api.jup.ag/tokens/v2/search")) {
      return { ok: true, json: async () => [{ id: mint, symbol: "RAY", decimals: 6, isVerified: true }] };
    }
    return {
      ok: true,
      json: async () => [{
        chainId: "solana",
        baseToken: { address: mint, symbol: "RAY" },
        priceUsd: "1.25",
        liquidity: { usd: 100000 },
        volume: { h24: 200000 },
        priceChange: { h1: 1.2 },
        pairAddress: "pair-address"
      }]
    };
  };
  try {
    const market = await getTokenMarket("RAY", mint, "test-key");
    assert.equal(market.decimals, 6);
    assert.equal(market.priceUsd, 1.25);
    assert.match(calls[0], /^https:\/\/api\.jup\.ag\/tokens\/v2\/search/);
    assert.match(calls[1], /^https:\/\/api\.dexscreener\.com\/token-pairs/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("token market rejects a Jupiter mint-symbol mismatch", async () => {
  const mint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [{ id: mint, symbol: "FAKE", decimals: 6, isVerified: true }]
  });
  try {
    await assert.rejects(
      getTokenMarket("JUP", mint),
      /did not verify the configured JUP mint/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("token sell quote accepts an integer raw token amount", async () => {
  const mint = "So11111111111111111111111111111111111111112";
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ outAmount: "1000000", priceImpactPct: "0.001" }) };
  };
  try {
    const { getTokenSellQuote } = await import("./multi-token-market.js");
    const quote = await getTokenSellQuote({ mint, rawTokenAmount: "123456789" });
    assert.equal(quote.provider, "jupiter");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /amount=123456789/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("token sell quote rejects non-integer raw token amounts", async () => {
  const { getTokenSellQuote } = await import("./multi-token-market.js");
  await assert.rejects(getTokenSellQuote({
    mint: "So11111111111111111111111111111111111111112",
    rawTokenAmount: "12.5"
  }), /Invalid token amount/);
});
