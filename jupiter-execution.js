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

async function claimOperation(pool, { idempotencyKey, wallet, inputMint, outputMint, amount }) {
  const inserted = await pool.query(
    `INSERT INTO public.jupiter_swap_operations
      (idempotency_key, wallet_public_key, input_mint, output_mint, raw_input_amount, status)
     VALUES ($1,$2,$3,$4,$5,'prepared')
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING idempotency_key`,
    [idempotencyKey, wallet, inputMint, outputMint, amount]
  );
  if (inserted.rows.length) return { claimed: true };

  const existing = await pool.query(
    `SELECT wallet_public_key, input_mint, output_mint, raw_input_amount::text,
            status, transaction_signature, expected_output_amount::text
       FROM public.jupiter_swap_operations WHERE idempotency_key = $1`,
    [idempotencyKey]
  );
  const row = existing.rows[0];
  if (!row) throw new Error("Could not verify the persisted idempotency record");
  if (row.wallet_public_key !== wallet || row.input_mint !== inputMint ||
      row.output_mint !== outputMint || row.raw_input_amount !== amount) {
    throw new Error("Idempotency key collision: request parameters do not match");
  }
  if (row.status === "confirmed" && row.transaction_signature) {
    return {
      claimed: false,
      result: {
        provider: "jupiter",
        signature: row.transaction_signature,
        inputMint,
        outputMint,
        inAmount: amount,
        outAmount: row.expected_output_amount,
        confirmed: true,
        reused: true
      }
    };
  }
  throw new Error(
    row.status === "submitted"
      ? "This idempotency key has a submitted transaction; reconcile its signature before retrying"
      : "This idempotency key is already reserved; automatic resubmission is blocked"
  );
}

/**
 * Jupiter-only executor. Every operation is durably claimed before requesting
 * a transaction. A submitted or ambiguous operation is never blindly replayed.
 * Tests must inject mocked fetch, signer, RPC and database adapters.
 */
export async function executeJupiterSwap({
  inputMint,
  outputMint,
  amount,
  apiKey,
  keypair,
  connection,
  pool,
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
  if (!pool?.query) throw new Error("Persistent idempotency database is required");
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200) {
    throw new Error("A unique idempotencyKey of 1-200 characters is required");
  }
  const wallet = keypair.publicKey.toBase58();
  const operationKey = `${wallet}:${idempotencyKey}`;
  if (inFlight.has(operationKey)) return inFlight.get(operationKey);

  const operation = (async () => {
    const claim = await claimOperation(pool, {
      idempotencyKey: operationKey,
      wallet,
      inputMint,
      outputMint,
      amount: rawAmount
    });
    if (!claim.claimed) return claim.result;

    const headers = { "x-api-key": apiKey };
    const safeSlippage = Math.max(1, Math.min(500, Number(slippageBps) || 50));
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: rawAmount,
      slippageBps: String(safeSlippage),
      restrictIntermediateTokens: "true"
    });
    const quote = await requestJson(fetchImpl, `${JUPITER_API}/quote?${params}`, { headers });
    if (!/^\\d+$/.test(String(quote.outAmount || "")) || BigInt(quote.outAmount) <= 0n) {
      throw new Error("Jupiter returned an invalid output amount");
    }

    const swap = await requestJson(fetchImpl, `${JUPITER_API}/swap`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: wallet,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true
      })
    });
    if (!swap.swapTransaction) throw new Error("Jupiter did not return a swap transaction");

    let signedBytes;
    const transactionBytes = Buffer.from(swap.swapTransaction, "base64");
    if (deserializeAndSign) {
      signedBytes = await deserializeAndSign(transactionBytes, keypair);
    } else {
      try {
        const tx = VersionedTransaction.deserialize(transactionBytes);
        tx.sign([keypair]);
        signedBytes = tx.serialize();
      } catch {
        const tx = Transaction.from(transactionBytes);
        tx.sign(keypair);
        signedBytes = tx.serialize();
      }
    }
    if (!signedBytes || !Buffer.from(signedBytes).length) {
      throw new Error("Transaction signing returned empty bytes");
    }

    const signature = await connection.sendRawTransaction(signedBytes, {
      skipPreflight: false,
      maxRetries: 2
    });
    if (typeof signature !== "string" || !signature) {
      throw new Error("Solana RPC did not return a transaction signature");
    }

    // Persist the signature before confirmation. If this write fails, the
    // prepared row still blocks automatic replay and requires manual reconciliation.
    await pool.query(
      `UPDATE public.jupiter_swap_operations
          SET status = 'submitted', transaction_signature = $2,
              expected_output_amount = $3, updated_at = now()
        WHERE idempotency_key = $1 AND status = 'prepared'`,
      [operationKey, signature, String(quote.outAmount)]
    );

    const confirmation = await connection.confirmTransaction(signature, "confirmed");
    if (!confirmation?.value || confirmation.value.err) {
      throw new Error("Solana transaction confirmation failed or is inconclusive; reconcile before retrying");
    }
    await pool.query(
      `UPDATE public.jupiter_swap_operations
          SET status = 'confirmed', confirmed_at = now(), updated_at = now()
        WHERE idempotency_key = $1 AND status = 'submitted' AND transaction_signature = $2`,
      [operationKey, signature]
    );
    return {
      provider: "jupiter",
      signature,
      inputMint,
      outputMint,
      inAmount: rawAmount,
      outAmount: String(quote.outAmount),
      confirmed: true
    };
  })();

  inFlight.set(operationKey, operation);
  try {
    return await operation;
  } finally {
    inFlight.delete(operationKey);
  }
}
