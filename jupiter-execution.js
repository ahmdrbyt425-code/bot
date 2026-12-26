import { VersionedTransaction, Transaction } from "@solana/web3.js";

const JUPITER_API = "https://api.jup.ag/swap/v1";
const inFlight = new Map();

function assertAmount(amount) {
  const value = String(amount);
  if (!/^\\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new Error("Amount must be a positive integer in raw token units");
  }
  return value;
}

async function requestJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, options);
  if (!response.ok) throw new Error(`Jupiter request failed: HTTP ${response.status}`);
  return response.json();
}

/**
 * Shared Jupiter-only swap executor. Live execution is fail-closed and requires
 * both deployment gates. Tests inject transaction signing and RPC dependencies;
 * no test should broadcast to mainnet. The in-process map coalesces concurrent
 * requests only; production must persist idempotency and reconciliation in the DB.
 */
export async function executeJupiterSwap({
  inputMint,
  outputMint,
  amount,
  apiKey,
  keypair,
  connection,
  liveEnabled = false,
  releaseApproved = false,
  slippageBps = 50,
  idempotencyKey,
  fetchImpl = fetch,
  deserializeAndSign
}) {
  if (liveEnabled !== true || releaseApproved !== true) {
    throw new Error("Live execution blocked: deployment safety gates are closed");
  }
  if (!inputMint || !outputMint || inputMint === outputMint) throw new Error("Invalid swap mints");
  const rawAmount = assertAmount(amount);
  if (!apiKey) throw new Error("JUPITER_API_KEY is missing");
  if (!keypair?.publicKey || !connection?.sendRawTransaction || !connection?.confirmTransaction) {
    throw new Error("Wallet signer or Solana RPC connection is unavailable");
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    throw new Error("A unique idempotencyKey is required");
  }
  if (inFlight.has(idempotencyKey)) return inFlight.get(idempotencyKey);

  const operation = (async () => {
    const headers = { "x-api-key": apiKey };
    const params = new URLSearchParams({
      inputMint, outputMint, amount: rawAmount,
      slippageBps: String(Math.max(1, Math.min(500, Number(slippageBps) || 50))),
      restrictIntermediateTokens: "true"
    });
    const quote = await requestJson(fetchImpl, `${JUPITER_API}/quote?${params}`, { headers });
    if (!quote.outAmount || BigInt(quote.outAmount) <= 0n) throw new Error("Jupiter returned an invalid output amount");

    const swap = await requestJson(fetchImpl, `${JUPITER_API}/swap`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: keypair.publicKey.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true
      })
    });
    if (!swap.swapTransaction) throw new Error("Jupiter did not return a swap transaction");

    let signedBytes;
    if (deserializeAndSign) {
      signedBytes = await deserializeAndSign(Buffer.from(swap.swapTransaction, "base64"), keypair);
    } else {
      const bytes = Buffer.from(swap.swapTransaction, "base64");
      try {
        const tx = VersionedTransaction.deserialize(bytes);
        tx.sign([keypair]);
        signedBytes = tx.serialize();
      } catch {
        const tx = Transaction.from(bytes);
        tx.sign(keypair);
        signedBytes = tx.serialize();
      }
    }
    const signature = await connection.sendRawTransaction(signedBytes, {
      skipPreflight: false,
      maxRetries: 2
    });
    const confirmation = await connection.confirmTransaction(signature, "confirmed");
    if (confirmation?.value?.err) throw new Error("Solana transaction confirmation failed");
    return { provider: "jupiter", signature, inputMint, outputMint, inAmount: rawAmount, outAmount: String(quote.outAmount), confirmed: true };
  })();

  inFlight.set(idempotencyKey, operation);
  try {
    return await operation;
  } finally {
    inFlight.delete(idempotencyKey);
  }
}
