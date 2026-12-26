import test from "node:test";
import assert from "node:assert/strict";
import { getPreferredQuote } from "./multi-token-market.js";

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
