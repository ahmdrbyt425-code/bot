import test from "node:test";
import assert from "node:assert/strict";
import { executeJupiterSwap } from "./jupiter-execution.js";

const ASSETS = [
  { symbol: "SOL", mint: "So11111111111111111111111111111111111111112" },
  { symbol: "RAY", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCaF8Yx8n3xB5e3w7" },
  { symbol: "ORCA", mint: "orcaEKTdK7LKz57vaAYr2Wzj8xQz9Z6VYJx8p8p8p8p" },
  { symbol: "PUMP", mint: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8Y4n4p8" }
];

test("unified Jupiter swap lifecycle is simulated for all six assets", async () => {
  const sent = [];
  const calls = [];
  const keypair = { publicKey: { toBase58: () => "MockWallet111111111111111111111111111111111" } };
  const connection = {
    sendRawTransaction: async bytes => {
      sent.push(bytes.toString());
      return `mock-signature-${sent.length}`;
    },
    confirmTransaction: async signature => ({ value: { err: null }, signature })
  };
  for (const asset of ASSETS) {
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET" });
      if (String(url).includes("/quote?")) {
        return { ok: true, json: async () => ({ outAmount: "987654", routePlan: [] }) };
      }
      return { ok: true, json: async () => ({ swapTransaction: Buffer.from("mock-transaction").toString("base64") }) };
    };
    const result = await executeJupiterSwap({
      inputMint: "USDC_MINT_FOR_TEST",
      outputMint: asset.mint,
      amount: "1000000",
      apiKey: "test-only-key",
      keypair,
      connection,
      liveEnabled: true,
      releaseApproved: true,
      idempotencyKey: `sim-${asset.symbol}`,
      fetchImpl,
      deserializeAndSign: async bytes => Buffer.from(`signed:${bytes.toString()}`)
    });
    assert.equal(result.provider, "jupiter");
    assert.equal(result.confirmed, true);
    assert.equal(result.outputMint, asset.mint);
  }
  assert.equal(sent.length, 6);
  assert.equal(calls.filter(call => call.url.includes("api.jup.ag/swap/v1/quote")).length, 6);
  assert.equal(calls.filter(call => call.url === "https://api.jup.ag/swap/v1/swap").length, 6);
  assert.ok(calls.every(call => call.url.startsWith("https://api.jup.ag/")));
});

test("unified Jupiter executor blocks unless both live gates are explicitly open", async () => {
  await assert.rejects(executeJupiterSwap({
    inputMint: "a", outputMint: "b", amount: "1", apiKey: "test",
    keypair: { publicKey: { toBase58: () => "mock" } },
    connection: { sendRawTransaction() {}, confirmTransaction() {} },
    liveEnabled: true, releaseApproved: false, idempotencyKey: "blocked"
  }), /safety gates are closed/);
});
