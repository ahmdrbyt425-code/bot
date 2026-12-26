import test from "node:test";
import assert from "node:assert/strict";
import { runPaperTick } from "./multi-token-paper.js";

class FakePool {
  constructor(overrides = {}) {
    this.state = {
      engine_id: "noxbot-core",
      running: true,
      day_started_on: new Date().toISOString().slice(0, 10),
      daily_start_equity_usdc: 100,
      daily_realized_pnl_usdc: 0,
      max_daily_loss_pct: 5,
      cash_balance_usdc: 100,
      reserve_pct: 20,
      max_position_pct: 70,
      ...overrides
    };
    this.position = null;
    this.trades = [];
    this.decisions = [];
    this.transactions = [];
  }

  async connect() {
    const pool = this;
    return {
      async query(sql, values = []) {
        const q = sql.replace(/\\s+/g, " ").trim();
        pool.transactions.push(q.split(" ")[0]);
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(q)) return { rows: [] };
        if (q.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [{}] };
        if (q.includes("FROM public.multi_token_engine_state") && q.includes("FOR UPDATE")) {
          return { rows: [{ ...pool.state }] };
        }
        if (q.includes("SELECT CURRENT_DATE")) return { rows: [{ today: pool.state.day_started_on }] };
        if (q.includes("FROM public.multi_token_positions") && q.includes("FOR UPDATE")) {
          return { rows: pool.position?.status === "open" ? [{ ...pool.position }] : [] };
        }
        if (q.startsWith("INSERT INTO public.multi_token_decisions")) {
          pool.decisions.push({ symbol: values[0], action: values[1], payload: values[2] });
          return { rows: [] };
        }
        if (q.startsWith("UPDATE public.multi_token_engine_state SET running = false")) {
          pool.state.running = false;
          pool.state.last_decision = values[1] || "stopped";
          return { rows: [] };
        }
        if (q.startsWith("UPDATE public.multi_token_engine_state SET last_decision =")) {
          pool.state.last_decision = values[1];
          return { rows: [] };
        }
        if (q.startsWith("UPDATE public.multi_token_positions SET status = 'closed'")) {
          pool.position = { ...pool.position, status: "closed", exit_usdc: values[1], realized_pnl_usdc: values[2], close_reason: values[3] };
          return { rows: [] };
        }
        if (q.startsWith("UPDATE public.multi_token_engine_state SET cash_balance_usdc = cash_balance_usdc +")) {
          pool.state.cash_balance_usdc += Number(values[1]);
          pool.state.daily_realized_pnl_usdc += Number(values[2]);
          pool.state.last_decision = values[3];
          return { rows: [] };
        }
        if (q.startsWith("INSERT INTO public.multi_token_trades")) {
          pool.trades.push({ event: q.includes("PAPER_SELL") ? "PAPER_SELL" : "PAPER_BUY", values });
          return { rows: [] };
        }
        if (q.startsWith("UPDATE public.multi_token_engine_state SET cash_balance_usdc = cash_balance_usdc -")) {
          pool.state.cash_balance_usdc -= Number(values[1]);
          pool.state.last_decision = values[2];
          return { rows: [] };
        }
        if (q.startsWith("INSERT INTO public.multi_token_positions")) {
          pool.position = {
            position_id: "sim-position-1",
            engine_id: values[0],
            token_symbol: values[1],
            token_mint: values[2],
            token_decimals: values[3],
            raw_token_amount: values[4],
            invested_usdc: values[5],
            entry_price_usd: values[6],
            status: "open"
          };
          return { rows: [{ ...pool.position }] };
        }
        throw new Error("Unexpected SQL in paper simulation: " + q);
      },
      release() {}
    };
  }
}

const opportunity = {
  symbol: "RAY",
  mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R",
  momentum1hPct: 1.2,
  eligible: true
};
const scanMarket = async () => ({ bestOpportunity: opportunity });
const quoteRoundTrip = async () => ({
  market: { decimals: 6, priceUsd: 1.25 },
  buy: { outAmount: "56000000", provider: "jupiter" },
  sell: { outAmount: "69000000", provider: "jupiter" },
  roundTripCostPct: 0.1
});

test("full paper lifecycle opens, holds, and closes a simulated position without live execution", async () => {
  const pool = new FakePool();
  const opened = await runPaperTick({ pool, scanMarket, quoteRoundTrip, quoteSell: async () => ({ outAmount: "70000000" }) });
  assert.equal(opened.action, "opened");
  assert.equal(opened.symbol, "RAY");
  assert.equal(pool.state.cash_balance_usdc, 30);
  assert.equal(pool.position.status, "open");
  assert.equal(pool.trades[0].event, "PAPER_BUY");

  const held = await runPaperTick({ pool, scanMarket, quoteRoundTrip, quoteSell: async () => ({ outAmount: "70000000" }) });
  assert.equal(held.action, "hold");
  assert.equal(pool.position.status, "open");

  const closed = await runPaperTick({ pool, scanMarket, quoteRoundTrip, quoteSell: async () => ({ outAmount: "70500000" }) });
  assert.equal(closed.action, "closed");
  assert.equal(closed.reason, "net-profit");
  assert.equal(pool.position.status, "closed");
  assert.equal(pool.state.cash_balance_usdc, 100.5);
  assert.equal(pool.state.daily_realized_pnl_usdc, 0.5);
  assert.deepEqual(pool.trades.map(t => t.event), ["PAPER_BUY", "PAPER_SELL"]);
});

test("paper engine stops at the daily loss limit and does not request quotes", async () => {
  const pool = new FakePool({ daily_realized_pnl_usdc: -5 });
  let quoteCalls = 0;
  const result = await runPaperTick({
    pool,
    scanMarket: async () => { quoteCalls++; return { bestOpportunity: opportunity }; },
    quoteRoundTrip: async () => { quoteCalls++; return {}; },
    quoteSell: async () => { quoteCalls++; return {}; }
  });
  assert.equal(result.action, "risk-stop");
  assert.equal(pool.state.running, false);
  assert.equal(quoteCalls, 0);
});

test("stopped paper engine is inert and makes no market or quote calls", async () => {
  const pool = new FakePool({ running: false });
  let calls = 0;
  const result = await runPaperTick({
    pool,
    scanMarket: async () => { calls++; return {}; },
    quoteRoundTrip: async () => { calls++; return {}; },
    quoteSell: async () => { calls++; return {}; }
  });
  assert.equal(result.action, "stopped");
  assert.equal(calls, 0);
});

test("invalid buy quote rolls back the simulated database transaction", async () => {
  const pool = new FakePool();
  await assert.rejects(runPaperTick({
    pool,
    scanMarket,
    quoteRoundTrip: async () => ({ market: { decimals: 6, priceUsd: 1 }, buy: { outAmount: "not-an-integer" }, roundTripCostPct: 0 }),
    quoteSell: async () => ({ outAmount: "1" })
  }), /Invalid token amount/);
  assert.equal(pool.position, null);
  assert.equal(pool.state.cash_balance_usdc, 100);
  assert.equal(pool.transactions.at(-1), "ROLLBACK");
});
