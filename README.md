# Solana Trading Bot

A single-owner Solana trading dashboard with a multi-token paper engine for RAY, JUP, BONK, ORCA and PUMP.

## Jupiter-only data and execution

Every external market-data and swap integration in this application uses Jupiter:
- **Token identity, verification, audit flags, organic score, holders, liquidity and trading statistics:** Jupiter Tokens API V2.
- **Reference USD prices, price-change percentage and price block ID:** Jupiter Price API V3.
- **Executable buy/sell quotes and swap transactions:** Jupiter Swap API.
- **No Raydium integration, no Raydium fallback, and no third-party market-price fallback.** If Jupiter cannot return reliable data or an executable quote, the affected analysis or trade fails closed.

Jupiter's Swap routing aggregates available Solana liquidity venues internally. The application does not call Raydium APIs or select Raydium as a separate provider.

## Multi-token Core

- Five configured token workers analyze independent mint addresses in parallel.
- Tokens are identified by mint address, not ticker alone.
- A token is excluded if Jupiter does not verify the configured mint, flags it as suspicious, or does not return the required current market data.
- The engine compares Jupiter USDC-to-token and token-to-USDC quotes for round-trip friction.
- Noxbot Core selects the highest-ranked eligible opportunity.
- The paper engine uses USDC accounting, dynamic sizing, a reserve, and database-backed position/trade/decision records.
- Paper trades are simulated from Jupiter quotes only. They never sign or broadcast a transaction.
- Historical momentum is a filter, not a forecast or evidence of future profitability.

## Jupiter APIs

- `GET https://api.jup.ag/tokens/v2/search?query={mint}`
- `GET https://api.jup.ag/price/v3?ids={mints}`
- `GET https://api.jup.ag/swap/v1/quote?...`
- `POST https://api.jup.ag/swap/v1/swap`

Set `JUPITER_API_KEY` in Render. Never put API keys, private keys or seed phrases in GitHub.

## Neon setup

Set:
- `DATABASE_URL`: pooled Neon connection string.
- `DATABASE_URL_UNPOOLED`: direct Neon connection string for migrations (optional at runtime).

Apply the schema migration once using the direct connection:

```bash
npm install
DATABASE_URL_UNPOOLED='postgresql://…' npm run db:migrate
```

## Environment and safety

- `TRADING_MODE=paper`
- `LIVE_TRADING_ENABLED=false`
- `LIVE_TRADING_RELEASE_APPROVED=false`
- `MULTI_TOKEN_LIVE_ENABLED=false`
- `PAPER_INITIAL_USDC=100`
- `PAPER_ENGINE_INTERVAL_MS=15000`

All three live gates are independent and must remain closed until the full integration, database accounting, risk controls and test suite are verified. A running paper engine does not execute live swaps.

## Tests

```bash
npm test
```
