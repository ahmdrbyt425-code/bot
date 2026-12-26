# Solana Trading Bot

A single-owner Solana trading dashboard with a Jupiter-only multi-asset paper engine for SOL/USDC, JUP, BONK, ORCA and PUMP.

## Jupiter-only data and execution

Every external market-data and swap integration in this application uses Jupiter:
- **Token identity, verification, audit flags, organic score, holders, liquidity and trading statistics:** Jupiter Tokens API V2.
- **Reference USD prices, price-change percentage and price block ID:** Jupiter Price API V3.
- **Executable buy/sell quotes:** Jupiter Swap API; signed swap construction and broadcast are disabled in this build.
- **No Raydium API, no Raydium fallback, and no third-party market-price fallback.** Jupiter quote requests explicitly exclude Raydium, Raydium CLMM and Raydium CPMM; returned route plans are checked and blocked if any Raydium-labelled venue appears. If Jupiter cannot return a compliant quote, the trade fails closed. Requests are serialized with a minimum gap, metadata and market responses are briefly cached, and HTTP 429 activates a cooldown instead of retrying in a burst.

The application uses Jupiter as its sole market-data and quote provider. This build is paper-only: it does not load a wallet private key, connect to a Solana RPC endpoint, build signed transactions, or broadcast swaps.

## Multi-token Core

- Five configured asset workers analyze independent mint addresses in parallel, including the canonical wrapped-SOL mint for the SOL/USDC pair.
- Tokens are identified by mint address, not ticker alone.
- A token is excluded if Jupiter does not verify the configured mint, flags it as suspicious, or does not return the required current market data.
- The engine compares Jupiter USDC-to-asset and asset-to-USDC quotes for round-trip friction, including SOL/USDC.
- Noxbot Core selects the highest-ranked eligible opportunity.
- The paper engine uses USDC accounting, dynamic sizing, a reserve, and database-backed position/trade/decision records. SOL is handled as wrapped SOL (WSOL) for Jupiter quotes.
- Paper trades are simulated from Jupiter quotes only. They never sign or broadcast a transaction.
- Historical momentum is a filter, not a forecast or evidence of future profitability.

## Jupiter APIs

- `GET https://api.jup.ag/tokens/v2/search?query={mint}`
- `GET https://api.jup.ag/price/v3?ids={mints}`
- `GET https://api.jup.ag/swap/v1/quote?...`
- Live swap transaction construction and broadcast are intentionally disabled in this build.

Set `JUPITER_API_KEY` in Render. Never put API keys, private keys or seed phrases in GitHub.

## Neon setup and price chart

The SOL chart is built from historical snapshots collected from Jupiter Price API V3 and stored in Neon; the dashboard displays real snapshots only and never fabricates chart history. Jupiter's Price API provides current prices and 24-hour change, not a historical candle series; the dashboard therefore shows a collection message until at least two snapshots exist. History begins accumulating after deployment and is not backfilled with third-party data.

Set:
- `DATABASE_URL`: pooled Neon connection string.
- `DATABASE_URL_UNPOOLED`: direct Neon connection string for migrations (optional at runtime).

Render runs the idempotent schema migration before starting the web service. For a manual migration, use the direct connection:

```bash
npm install
DATABASE_URL_UNPOOLED='postgresql://…' npm run db:migrate
```

## Environment and safety

- `TRADING_MODE=paper`
- `LIVE_TRADING_ENABLED=false`
- `LIVE_TRADING_RELEASE_APPROVED=false`
- Live swap routes are build-locked and always return a blocked response.
- `PAPER_INITIAL_USDC=100`
- `PAPER_ENGINE_INTERVAL_MS=15000`
- `JUPITER_PRICE_SNAPSHOT_INTERVAL_MS=30000`

Live execution is hard-disabled in the server build. A running paper engine does not sign, broadcast, or execute live swaps. The legacy synthetic SOL paper routes have been retired.

## Tests

```bash
npm test
```
