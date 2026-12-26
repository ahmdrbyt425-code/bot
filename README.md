# Solana Trading Bot

Solana trading dashboard with paper mode, Render deployment configuration, and a read-only multi-token opportunity scanner for RAY, JUP, BONK, ORCA, and PUMP.

## Current multi-token scanner

- The dashboard's **Scan tokens** action calls `GET /api/multi-token/analysis`.
- DexScreener supplies liquidity, volume, and recent market movement.
- Jupiter supplies a buy quote and a reverse sell quote for a small USDC probe.
- The scanner subtracts the quoted round-trip cost before ranking candidates.
- The one-hour momentum value is a ranking signal, not a price prediction or profit guarantee.
- The scanner is read-only: it does not sign or submit transactions.

Set the verified Solana mint address for each asset in Render. Never rely on a ticker symbol alone.

## Safety model

- Paper mode is the default.
- Real trading is blocked unless **both** `LIVE_TRADING_ENABLED=true` and `LIVE_TRADING_RELEASE_APPROVED=true` are explicitly set in the deployment environment.
- Both live gates default to `false` in `render.yaml`.
- A fresh explicit `/api/live/unlock` confirmation is required after every server restart.
- The private key is read only from `SOLANA_PRIVATE_KEY`; it is never returned by the API.
- The live gate is not evidence that the strategy is profitable. Keep both flags false until security, accounting, and paper-performance tests are independently passed.
- Solana uses network fees paid in SOL. Configure `maxGasSol` as a guardrail.

## Render environment variables

Set these in the Render dashboard:

```text
ADMIN_PASS=<your long admin password>
JUPITER_API_KEY=<your Jupiter API key>
SOLANA_RPC_URL=<your RPC URL>
TRADING_MODE=paper
SESSION_LIMIT=20
SOLANA_PRIVATE_KEY=<base58 or JSON-array private key>

RAY_MINT=<verified RAY mint address>
JUP_MINT=<verified JUP mint address>
BONK_MINT=<verified BONK mint address>
ORCA_MINT=<verified ORCA mint address>
PUMP_MINT=<verified PUMP mint address>

LIVE_TRADING_ENABLED=false
LIVE_TRADING_RELEASE_APPROVED=false
```

Do not commit `.env`, API keys, private keys, or wallet seed phrases.

## Tests

```bash
npm test
```

## Run locally

```bash
npm install
cp .env.example .env
npm start
```

Open `http://localhost:10000`.
