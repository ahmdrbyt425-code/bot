import { allocateDynamicUsdc } from "./multi-token.js";

const ENGINE_ID = "noxbot-core";

function boundedEnv(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

export function paperExitDecision({ investedUsdc, exitUsdc, stopLossPct = 2, minProfitPct = 0.35 }) {
  const invested = Number(investedUsdc);
  const proceeds = Number(exitUsdc);
  if (![invested, proceeds].every(Number.isFinite) || invested <= 0 || proceeds < 0) {
    return { close: false, reason: "invalid-valuation" };
  }
  const pnl = proceeds - invested;
  if (proceeds <= invested * (1 - stopLossPct / 100)) return { close: true, reason: "stop-loss", pnlUsdc: pnl };
  if (proceeds >= invested * (1 + minProfitPct / 100)) return { close: true, reason: "net-profit", pnlUsdc: pnl };
  return { close: false, reason: "hold", pnlUsdc: pnl };
}

export async function getPaperStatus(pool) {
  const state = await pool.query("SELECT * FROM public.multi_token_engine_state WHERE engine_id = $1", [ENGINE_ID]);
  const positions = await pool.query(
    "SELECT * FROM public.multi_token_positions WHERE engine_id = $1 AND status = 'open' ORDER BY opened_at DESC LIMIT 1",
    [ENGINE_ID]
  );
  const trades = await pool.query("SELECT * FROM public.multi_token_trades ORDER BY created_at DESC LIMIT 30");
  const latest = await pool.query("SELECT decision_payload, created_at FROM public.multi_token_decisions ORDER BY created_at DESC LIMIT 1");
  return { state: state.rows[0] || null, position: positions.rows[0] || null, trades: trades.rows, latestAnalysis: latest.rows[0]?.decision_payload || null, latestAnalysisAt: latest.rows[0]?.created_at || null };
}

export async function startPaperEngine(pool, initialBalanceUsdc = 100) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO public.multi_token_engine_state (engine_id, starting_balance_usdc, cash_balance_usdc, daily_start_equity_usdc) VALUES ($1,$2,$2,$2) ON CONFLICT (engine_id) DO NOTHING",
      [ENGINE_ID, initialBalanceUsdc]
    );
    const result = await client.query(
      "UPDATE public.multi_token_engine_state SET running = true, updated_at = now(), last_decision = 'Paper engine started; live execution is not part of this engine' WHERE engine_id = $1 RETURNING *",
      [ENGINE_ID]
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function stopPaperEngine(pool) {
  const result = await pool.query(
    "UPDATE public.multi_token_engine_state SET running = false, updated_at = now(), last_decision = 'Paper engine stopped' WHERE engine_id = $1 RETURNING *",
    [ENGINE_ID]
  );
  return result.rows[0] || null;
}

/**
 * One serialized paper-only tick. Quotes are fetched from Jupiter but never signed
 * or broadcast. Database transactions and a partial unique index enforce one
 * open position for the whole Noxbot Core engine.
 */
export async function runPaperTick({ pool, apiKey, scanMarket, quoteRoundTrip, quoteSell }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ENGINE_ID]);
    const stateResult = await client.query(
      "SELECT * FROM public.multi_token_engine_state WHERE engine_id = $1 FOR UPDATE",
      [ENGINE_ID]
    );
    const state = stateResult.rows[0];
    if (!state || !state.running) {
      await client.query("COMMIT");
      return { action: "stopped" };
    }

    const today = await client.query("SELECT CURRENT_DATE AS today");
    if (String(state.day_started_on).slice(0,10) !== String(today.rows[0].today).slice(0,10)) {
      await client.query(
        "UPDATE public.multi_token_engine_state SET day_started_on = CURRENT_DATE, daily_start_equity_usdc = cash_balance_usdc + COALESCE((SELECT invested_usdc FROM public.multi_token_positions WHERE engine_id = $1 AND status = 'open' LIMIT 1), 0), daily_realized_pnl_usdc = 0 WHERE engine_id = $1",
        [ENGINE_ID]
      );
      state.daily_realized_pnl_usdc = 0;
    }
    const dailyLossLimit = Number(state.daily_start_equity_usdc) * Number(state.max_daily_loss_pct) / 100;
    if (Number(state.daily_realized_pnl_usdc) <= -dailyLossLimit) {
      await client.query(
        "UPDATE public.multi_token_engine_state SET running = false, last_decision = 'Stopped: daily realized loss limit reached', last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
        [ENGINE_ID]
      );
      await client.query("COMMIT");
      return { action: "risk-stop", reason: "daily-loss-limit" };
    }

    const positionResult = await client.query(
      "SELECT * FROM public.multi_token_positions WHERE engine_id = $1 AND status = 'open' FOR UPDATE",
      [ENGINE_ID]
    );
    const position = positionResult.rows[0];

    if (position) {
      const quote = await quoteSell({
        mint: position.token_mint,
        rawTokenAmount: String(position.raw_token_amount),
        apiKey
      });
      const exitUsdc = Number(quote.outAmount) / 1e6;
      if (!Number.isFinite(exitUsdc) || exitUsdc <= 0) throw new Error("Invalid Jupiter sell quote");
      const decision = paperExitDecision({
        investedUsdc: Number(position.invested_usdc),
        exitUsdc,
        stopLossPct: boundedEnv("PAPER_STOP_LOSS_PCT", 2, 0.1, 50),
        minProfitPct: boundedEnv("PAPER_MIN_PROFIT_PCT", 0.35, 0.05, 20)
      });
      if (!decision.close) {
        // Keep Jupiter market snapshots fresh while an existing paper position is held.
        try {
          const marketScan = await scanMarket({ apiKey, usdcProbe: 1 });
          await client.query(
            "INSERT INTO public.multi_token_decisions (selected_symbol,action,decision_payload) VALUES ($1,'market-scan',$2::jsonb)",
            [marketScan.bestOpportunity?.symbol || null, JSON.stringify(marketScan)]
          );
        } catch {}
        await client.query(
          "UPDATE public.multi_token_engine_state SET last_decision = $2, last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
          [ENGINE_ID, `Holding ${position.token_symbol}: current quoted exit is below take-profit and above stop-loss thresholds`]
        );
        await client.query("COMMIT");
        return { action: "hold", symbol: position.token_symbol, exitUsdc, unrealizedPnlUsdc: decision.pnlUsdc };
      }
      await client.query(
        "UPDATE public.multi_token_positions SET status = 'closed', exit_usdc = $2, realized_pnl_usdc = $3, close_reason = $4, closed_at = now() WHERE position_id = $1",
        [position.position_id, exitUsdc, decision.pnlUsdc, decision.reason]
      );
      await client.query(
        "UPDATE public.multi_token_engine_state SET cash_balance_usdc = cash_balance_usdc + $2, daily_realized_pnl_usdc = daily_realized_pnl_usdc + $3, last_decision = $4, last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
        [ENGINE_ID, exitUsdc, decision.pnlUsdc, `Paper ${decision.reason} closed ${position.token_symbol}`]
      );
      await client.query(
        "INSERT INTO public.multi_token_trades (position_id,event_type,token_symbol,token_mint,usdc_amount,raw_token_amount,price_usd,realized_pnl_usdc,quote_snapshot) VALUES ($1,'PAPER_SELL',$2,$3,$4,$5,$6,$7,$8::jsonb)",
        [position.position_id, position.token_symbol, position.token_mint, exitUsdc, String(position.raw_token_amount), position.entry_price_usd, decision.pnlUsdc, JSON.stringify(quote)]
      );
      await client.query("COMMIT");
      return { action: "closed", symbol: position.token_symbol, exitUsdc, pnlUsdc: decision.pnlUsdc, reason: decision.reason };
    }

    const scan = await scanMarket({ apiKey, usdcProbe: 1 });
    const best = scan.bestOpportunity;
    await client.query(
      "INSERT INTO public.multi_token_decisions (selected_symbol,action,decision_payload) VALUES ($1,$2,$3::jsonb)",
      [best?.symbol || null, best ? "candidate-found" : "no-opportunity", JSON.stringify(scan)]
    );
    if (!best) {
      await client.query(
        "UPDATE public.multi_token_engine_state SET last_decision = 'No eligible token after liquidity, impact, momentum and round-trip quote-cost filters', last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
        [ENGINE_ID]
      );
      await client.query("COMMIT");
      return { action: "no-opportunity" };
    }

    const cash = Number(state.cash_balance_usdc);
    const rawAllocation = allocateDynamicUsdc({
      availableUsdc: cash,
      reservePct: Number(state.reserve_pct),
      maxPositionPct: Number(state.max_position_pct),
      opportunity: best
    });
    // USDC has six decimals; round down so the cash ledger never over-allocates.
    const amountUsdc = Math.floor(rawAllocation * 1e6) / 1e6;
    if (amountUsdc < 1) {
      await client.query(
        "UPDATE public.multi_token_engine_state SET last_decision = 'Available deployable USDC is below the minimum $1 probe size', last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
        [ENGINE_ID]
      );
      await client.query("COMMIT");
      return { action: "insufficient-cash" };
    }

    const mint = best.mint;
    const roundTrip = await quoteRoundTrip({
      symbol: best.symbol, mint, usdcAmount: amountUsdc, apiKey
    });
    const signalAfterCostsPct = Number(best.momentum1hPct) - Number(roundTrip.roundTripCostPct);
    if (signalAfterCostsPct < boundedEnv("PAPER_MIN_SIGNAL_AFTER_COSTS_PCT", 0.15, 0.05, 10)) {
      await client.query(
        "UPDATE public.multi_token_engine_state SET last_decision = $2, last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
        [ENGINE_ID, `Skipped ${best.symbol}: sized quote costs erase the historical momentum filter`]
      );
      await client.query("COMMIT");
      return { action: "cost-filtered", symbol: best.symbol, signalAfterCostsPct };
    }

    const rawTokenAmount = String(roundTrip.buy.outAmount);
    const tokenAmount = Number(rawTokenAmount);
    if (!/^\d+$/.test(rawTokenAmount) || !Number.isFinite(tokenAmount) || tokenAmount <= 0) {
      throw new Error("Invalid token amount in Jupiter buy quote");
    }
    const entryPriceUsd = Number(roundTrip.market.priceUsd);
    if (!Number.isFinite(entryPriceUsd) || entryPriceUsd <= 0) throw new Error("Invalid market price");
    const inserted = await client.query(
      "INSERT INTO public.multi_token_positions (engine_id,token_symbol,token_mint,token_decimals,raw_token_amount,invested_usdc,entry_price_usd,entry_quote) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING *",
      [ENGINE_ID, best.symbol, mint, roundTrip.market.decimals, rawTokenAmount, amountUsdc, entryPriceUsd, JSON.stringify(roundTrip.buy)]
    );
    const opened = inserted.rows[0];
    await client.query(
      "UPDATE public.multi_token_engine_state SET cash_balance_usdc = cash_balance_usdc - $2, last_decision = $3, last_tick_at = now(), updated_at = now() WHERE engine_id = $1",
      [ENGINE_ID, amountUsdc, `Paper position opened: ${best.symbol}; no on-chain transaction was sent`]
    );
    await client.query(
      "INSERT INTO public.multi_token_trades (position_id,event_type,token_symbol,token_mint,usdc_amount,raw_token_amount,price_usd,quote_snapshot) VALUES ($1,'PAPER_BUY',$2,$3,$4,$5,$6,$7::jsonb)",
      [opened.position_id, best.symbol, mint, amountUsdc, rawTokenAmount, entryPriceUsd, JSON.stringify(roundTrip.buy)]
    );
    await client.query("COMMIT");
    return { action: "opened", symbol: best.symbol, amountUsdc, tokenDecimals: roundTrip.market.decimals };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
