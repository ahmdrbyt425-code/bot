# Solana Trading Bot

Solana trading dashboard with paper mode and Render deployment configuration.

## Safety model

- Paper mode is the default.
- Real trading remains locked until `/api/live/unlock` is authorized with a confirmation phrase.
- The private key is read only from `SOLANA_PRIVATE_KEY`; it is never returned by the API.
- No endpoint transfers funds to an arbitrary external address.
- A session stops automatically when `SESSION_LIMIT` is reached.
- Convert the current session to USDC requires a manual action.
- Solana is not covered by gas; it uses network fees paid in SOL. Configure `maxGasSol` as a guardrail.

## Render environment variables

Set these in the Render dashboard:

```text
ADMIN_PASS=<your long admin password>
JUPITER_API_KEY=<your Jupiter API key>
SOLANA_RPC_URL=<your RPC URL>
TRADING_MODE=paper
SESSION_LIMIT=20
SOLANA_PRIVATE_KEY=<base58 or JSON-array private key>
```

Do not commit `.env` or private-key values.

## Run locally

```bash
npm install
cp .env.example .env
npm start
```

Open `http://localhost:10000`.
