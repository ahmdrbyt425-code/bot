import {
  PublicKey,
  Transaction,
  VersionedTransaction
} from "@solana/web3.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const RAYDIUM_API = "https://transaction-v1.raydium.io";
const JUPITER_API = "https://api.jup.ag/swap/v1";

async function readJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  return response.json();
}

export function assertMultiTokenLiveGates(env = process.env) {
  const required = [
    "LIVE_TRADING_ENABLED",
    "LIVE_TRADING_RELEASE_APPROVED",
    "MULTI_TOKEN_LIVE_ENABLED"
  ];
  const closed = required.filter(key => env[key] !== "true");
  if (closed.length) throw new Error(`Multi-token live execution locked: ${closed.join(", ")}`);
}

export function assertSafeSwapQuote(quote, {
  inputMint,
  outputMint,
  inputAmount,
  maxPriceImpactPct = 0.5
}) {
  if (!quote || quote.inputMint !== inputMint || quote.outputMint !== outputMint) {
    throw new Error("Swap quote mint pair does not match the requested pair");
  }
  if (String(quote.inAmount ?? quote.inputAmount) !== String(inputAmount)) {
    throw new Error("Swap quote input amount does not match the requested amount");
  }
  if (!/^\d+$/.test(String(quote.outAmount ?? quote.outputAmount)) ||
      BigInt(quote.outAmount ?? quote.outputAmount) <= 0n) {
    throw new Error("Swap quote has an invalid output amount");
  }
  const impact = Number(quote.priceImpactPct || 0);
  if (!Number.isFinite(impact) || Math.abs(impact) * 100 > maxPriceImpactPct) {
    throw new Error(`Price impact exceeds configured limit (${impact}%)`);
  }
  return true;
}

async function getWalletInputBalance(connection, owner, inputMint) {
  if (inputMint === SOL_MINT) return BigInt(await connection.getBalance(owner));
  const accounts = await connection.getParsedTokenAccountsByOwner(owner, {
    mint: new PublicKey(inputMint)
  });
  return accounts.value.reduce((total, item) => {
    const raw = item.account.data.parsed.info.tokenAmount.amount;
    return total + BigInt(raw);
  }, 0n);
}

async function getJupiterQuote(inputMint, outputMint, inputAmount, apiKey, slippageBps) {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(inputAmount),
    slippageBps: String(slippageBps),
    restrictIntermediateTokens: "true"
  });
  const headers = apiKey ? { "x-api-key": apiKey } : {};
  const quote = await readJson(`${JUPITER_API}/quote?${params}`, { headers });
  return { provider: "jupiter", quote };
}

async function getRaydiumQuote(inputMint, outputMint, inputAmount, slippageBps) {
  const params = new URLSearchParams({
    inputMint,
    outputMint,
    amount: String(inputAmount),
    slippageBps: String(slippageBps),
    txVersion: "V0"
  });
  const quote = await readJson(`${RAYDIUM_API}/compute/swap-base-in?${params}`);
  if (!quote.success || !quote.data) throw new Error(quote.msg || "Raydium quote failed");
  return { provider: "raydium", quote };
}

async function buildUnsignedTransactions({ provider, quote, owner, apiKey }) {
  if (provider === "jupiter") {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers["x-api-key"] = apiKey;
    const built = await readJson(`${JUPITER_API}/swap`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: owner.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        dynamicSlippage: true
      })
    });
    if (!built.swapTransaction) throw new Error("Jupiter did not return a swap transaction");
    return [built.swapTransaction];
  }

  const built = await readJson(`${RAYDIUM_API}/transaction/swap-base-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      wallet: owner.toBase58(),
      swapResponse: quote,
      txVersion: "V0",
      computeUnitPriceMicroLamports: String(process.env.RAYDIUM_PRIORITY_FEE_MICROLAMPORTS || "50000"),
      wrapSol: quote.data?.inputMint === SOL_MINT,
      unwrapSol: quote.data?.outputMint === SOL_MINT
    })
  });
  if (!built.success || !built.data) throw new Error(built.msg || "Raydium transaction build failed");
  const txs = Array.isArray(built.data) ? built.data : [built.data];
  const encoded = txs.map(item => item.transaction).filter(Boolean);
  if (encoded.length !== 1 || encoded.length !== txs.length) {
    throw new Error("Raydium returned multiple or incomplete transactions; execution is blocked to prevent partial swaps");
  }
  return encoded;
}

/**
 * Executes one explicitly authorized token/USDC swap. The caller must hold a
 * database/advisory lock and persist the returned signature before advancing
 * the engine state. This function never enables any deployment gate itself.
 */
export async function executeMultiTokenSwap({
  connection,
  keypair,
  inputMint,
  outputMint = USDC_MINT,
  inputAmountRaw,
  apiKey = process.env.JUPITER_API_KEY || "",
  slippageBps = 50,
  maxPriceImpactPct = 0.5,
  maxInputAmountRaw,
  minSolReserve = Number(process.env.MULTI_TOKEN_MIN_SOL_RESERVE || "0.01"),
  env = process.env
}) {
  assertMultiTokenLiveGates(env);
  if (!connection || !keypair?.publicKey) throw new Error("RPC connection and signing wallet are required");
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(inputMint) ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(outputMint)) {
    throw new Error("Invalid swap mint address");
  }
  if (!/^\d+$/.test(String(inputAmountRaw)) || BigInt(inputAmountRaw) <= 0n) {
    throw new Error("Input amount must be a positive raw integer");
  }
  if (maxInputAmountRaw == null || BigInt(inputAmountRaw) > BigInt(maxInputAmountRaw)) {
    throw new Error("Input amount exceeds the caller's approved per-trade budget");
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 500) {
    throw new Error("Slippage must be between 1 and 500 basis points");
  }

  const balance = await getWalletInputBalance(connection, keypair.publicKey, inputMint);
  if (balance < BigInt(inputAmountRaw)) throw new Error("Insufficient input-token balance");
  const nativeSolLamports = BigInt(await connection.getBalance(keypair.publicKey));
  const reserveLamports = BigInt(Math.ceil(minSolReserve * 1e9));
  if (inputMint === SOL_MINT) {
    if (nativeSolLamports - BigInt(inputAmountRaw) < reserveLamports) {
      throw new Error("Swap would consume the protected SOL network-fee reserve");
    }
  } else if (nativeSolLamports < reserveLamports) {
    throw new Error("Wallet does not have the protected SOL network-fee reserve");
  }

  let selected;
  let jupiterError;
  try {
    selected = await getJupiterQuote(inputMint, outputMint, inputAmountRaw, apiKey, slippageBps);
  } catch (error) {
    jupiterError = error;
    selected = await getRaydiumQuote(inputMint, outputMint, inputAmountRaw, slippageBps);
  }

  const normalized = selected.provider === "jupiter"
    ? selected.quote
    : {
        inputMint: selected.quote.data.inputMint,
        outputMint: selected.quote.data.outputMint,
        inputAmount: selected.quote.data.inputAmount,
        outputAmount: selected.quote.data.outputAmount,
        priceImpactPct: selected.quote.data.priceImpactPct
      };
  assertSafeSwapQuote(normalized, {
    inputMint,
    outputMint,
    inputAmount: inputAmountRaw,
    maxPriceImpactPct
  });

  const encodedTransactions = await buildUnsignedTransactions({
    provider: selected.provider,
    quote: selected.quote,
    owner: keypair.publicKey,
    apiKey
  });
  const signatures = [];
  for (const encoded of encodedTransactions) {
    const bytes = Buffer.from(encoded, "base64");
    let signedBytes;
    try {
      const tx = VersionedTransaction.deserialize(bytes);
      const payer = tx.message.staticAccountKeys[0]?.toBase58();
      if (payer !== keypair.publicKey.toBase58()) throw new Error("Unexpected transaction fee payer");
      tx.sign([keypair]);
      signedBytes = tx.serialize();
    } catch (error) {
      if (error.message === "Unexpected transaction fee payer") throw error;
      const tx = Transaction.from(bytes);
      if (tx.feePayer && !tx.feePayer.equals(keypair.publicKey)) {
        throw new Error("Unexpected legacy transaction fee payer");
      }
      tx.sign(keypair);
      signedBytes = tx.serialize();
    }
    const signature = await connection.sendRawTransaction(signedBytes, {
      skipPreflight: false,
      maxRetries: 2
    });
    const confirmation = await connection.confirmTransaction(signature, "confirmed");
    if (confirmation.value?.err) throw new Error(`Swap transaction failed: ${JSON.stringify(confirmation.value.err)}`);
    signatures.push(signature);
  }
  return {
    ok: true,
    provider: selected.provider,
    signature: signatures[0],
    signatures,
    inputMint,
    outputMint,
    inputAmountRaw: String(inputAmountRaw),
    outputAmountRaw: String(normalized.outAmount ?? normalized.outputAmount),
    fallbackReason: jupiterError?.message || null
  };
}
