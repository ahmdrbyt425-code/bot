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

function makePool() {
  const records = new Map();
  return {
    records,
    async query(sql, params) {
      if (sql.includes("INSERT INTO public.jupiter_swap_operations")) {
        const [key, wallet, inputMint, outputMint, amount] = params;
        if (records.has(key)) return { rows: [] };
        records.set(key, {
          wallet_public_key: wallet, input_mint: inputMint, output_mint: outputMint,
          raw_input_amount: amount, status: "prepared",
          transaction_signature: null, expected_output_amount: null
        });
        return { rows: [{ idempotency_key: key }] };
      }
      if (sql.includes("SELECT wallet_public_key")) {
        const row = records.get(params[0]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.includes("SET status = 'submitted'")) {
        const row = records.get(params[0]);
        if (row?.status === "prepared") {
          row.status = "submitted";
          row.transaction_signature = params[1];
          row.expected_output_amount = params[2];
        }
        return { rows: [] };
      }
      if (sql.includes("SET status = 'confirmed'")) {
        const row = records.get(params[0]);
        if (row?.status === "submitted" && row.transaction_signature === params[1]) row.status = "confirmed";
        return { rows: [] };
      }
      throw new Error("Unexpected test SQL");
    }
  };
}

test("one mocked Jupiter lifecycle covers all six assets with durable deduplication", async () => {
  const sent = [];
  const calls = [];
  const pool = makePool();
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
    const args = {
      inputMint: "USDC_MINT_FOR_TEST",
      outputMint: asset.mint,
      amount: "1000000",
      apiKey: "test-only-key",
      keypair,
      connection,
      pool,
      liveEnabled: true,
      releaseApproved: true,
      idempotencyKey: `sim-${asset.symbol}`,
      fetchImpl,
      deserializeAndSign: async bytes => Buffer.from(`signed:${bytes.toString()}`)
    };
    const result = await executeJupiterSwap(args);
    assert.equal(result.provider, "jupiter");
    assert.equal(result.confirmed, true);
    assert.equal(result.outputMint, asset.mint);

    const replay = await executeJupiterSwap(args);
    assert.equal(replay.reused, true);
    assert.equal(replay.signature, result.signature);
  }

  assert.equal(sent.length, 6);
  assert.equal(calls.filter(call => call.url.includes("api.jup.ag/swap/v1/quote")).length, 6);
  assert.equal(calls.filter(call => call.url === "https://api.jup.ag/swap/v1/swap").length, 6);
  assert.ok(calls.every(call => call.url.startsWith("https://api.jup.ag/")));
  assert.equal([...pool.records.values()].filter(row => row.status === "confirmed").length, 6);
});

test("executor blocks unless both live gates are explicitly open", async () => {
  await assert.rejects(executeJupiterSwap({
    inputMint: "a", outputMint: "b", amount: "1", apiKey: "test",
    keypair: { publicKey: { toBase58: () => "mock" } },
    connection: { sendRawTransaction() {}, confirmTransaction() {} },
    liveEnabled: true, releaseApproved: false, idempotencyKey: "blocked"
  }), /safety gates are closed/);
});

test("executor refuses to run without durable idempotency storage", async () => {
  await assert.rejects(executeJupiterSwap({
    inputMint: "a", outputMint: "b", amount: "1", apiKey: "test",
    keypair: { publicKey: { toBase58: () => "mock" } },
    connection: { sendRawTransaction() {}, confirmTransaction() {} },
    pool: null, liveEnabled: true, releaseApproved: true, idempotencyKey: "no-db"
  }), /Persistent idempotency database is required/);
});

test("a submitted operation cannot be blindly resent", async () => {
  const pool = makePool();
  pool.records.set("MockWallet111111111111111111111111111111111:stuck", {
    wallet_public_key: "MockWallet111111111111111111111111111111111",
    input_mint: "in", output_mint: "out", raw_input_amount: "10",
    status: "submitted", transaction_signature: "existing-signature",
    expected_output_amount: "11"
  });
  await assert.rejects(executeJupiterSwap({
    inputMint: "in", outputMint: "out", amount: "10", apiKey: "test",
    keypair: { publicKey: { toBase58: () => "MockWallet111111111111111111111111111111111" } },
    connection: { sendRawTransaction() {}, confirmTransaction() {} },
    pool, liveEnabled: true, releaseApproved: true, idempotencyKey: "stuck"
  }), /reconcile its signature before retrying/);
});
