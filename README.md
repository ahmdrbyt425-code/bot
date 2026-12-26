# Solana Trading Bot

Solana dashboard with an independent multi-token paper engine for RAY, JUP, BONK, ORCA, and PUMP.

## Multi-token Core

- Five token workers analyze separate, explicitly configured Solana mints in parallel.
- DexScreener provides market liquidity, volume, and recent one-hour momentum.
- Jupiter provides primary buy/sell quotes; Raydium Trade API is the quote-only fallback when Jupiter fails. The scanner measures round-trip friction.
- Noxbot Core selects the highest-ranked eligible token.
- The paper engine uses USDC accounting, dynamic sizing, a 20% reserve, a 70% maximum position cap, and one open position globally.
- Positions, quote snapshots, trades, and decisions are persisted in Neon Postgres.
- Paper trades are simulated from quotes only. The paper engine never signs or broadcasts a Solana transaction.
- One-hour momentum is historical data, not a forecast or evidence of future profitability.

## Neon setup

In Render, set:
- `DATABASE_URL`: pooled Neon connection string for the application.
- `DATABASE_URL_UNPOOLED`: direct Neon connection string for schema migrations (optional at runtime).
- `JUPITER_API_KEY` and `RAY_MINT`, `JUP_MINT`, `BONK_MINT`, `ORCA_MINT`, `PUMP_MINT`.

Apply the additive schema migration once, using a direct (non-pooler) connection:

```bash
npm install
DATABASE_URL_UNPOOLED='postgresql://…' npm run db:migrate
```

The migration creates only `multi_token_*` tables and does not alter existing Noxbot pool or account tables. The application reports the paper engine unavailable until all four tables exist.

Default paper settings:
- Initial simulation balance: `PAPER_INITIAL_USDC=100`
- Reserve: 20%
- Maximum single position: 70% of available cash
- Stop loss: `PAPER_STOP_LOSS_PCT=2`
- Minimum net quote profit to close: `PAPER_MIN_PROFIT_PCT=0.35`
- Tick interval: `PAPER_ENGINE_INTERVAL_MS=15000`

## Safety gates

- The multi-token paper engine is separate from the existing SOL bot.
- No live token execution has been implemented in this branch.
- The existing live endpoints remain locked unless both `LIVE_TRADING_ENABLED=true` and `LIVE_TRADING_RELEASE_APPROVED=true` are set.
- Both flags remain `false` in `render.yaml`.
- Never put private keys, seed phrases, or API keys in GitHub.

## Tests

```bash
npm test
```

## Local run

```bash
npm install
cp .env.example .env
npm run db:migrate
npm start
```
