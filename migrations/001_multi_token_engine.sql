CREATE TABLE IF NOT EXISTS public.multi_token_engine_state (
  engine_id text PRIMARY KEY DEFAULT 'noxbot-core',
  mode text NOT NULL DEFAULT 'paper' CHECK (mode = 'paper'),
  running boolean NOT NULL DEFAULT false,
  starting_balance_usdc numeric(20,8) NOT NULL DEFAULT 100 CHECK (starting_balance_usdc >= 0),
  cash_balance_usdc numeric(20,8) NOT NULL DEFAULT 100 CHECK (cash_balance_usdc >= 0),
  reserve_pct numeric(5,2) NOT NULL DEFAULT 20 CHECK (reserve_pct >= 0 AND reserve_pct < 100),
  max_position_pct numeric(5,2) NOT NULL DEFAULT 70 CHECK (max_position_pct > 0 AND max_position_pct <= 100),
  max_daily_loss_pct numeric(5,2) NOT NULL DEFAULT 3 CHECK (max_daily_loss_pct > 0 AND max_daily_loss_pct <= 100),
  daily_start_equity_usdc numeric(20,8) NOT NULL DEFAULT 100,
  daily_realized_pnl_usdc numeric(20,8) NOT NULL DEFAULT 0,
  day_started_on date NOT NULL DEFAULT CURRENT_DATE,
  last_decision text,
  last_tick_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.multi_token_positions (
  position_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engine_id text NOT NULL REFERENCES public.multi_token_engine_state(engine_id),
  token_symbol text NOT NULL CHECK (token_symbol IN ('RAY','JUP','BONK','ORCA','PUMP')),
  token_mint text NOT NULL,
  token_decimals integer NOT NULL CHECK (token_decimals BETWEEN 0 AND 18),
  raw_token_amount numeric(50,0) NOT NULL CHECK (raw_token_amount > 0),
  invested_usdc numeric(20,8) NOT NULL CHECK (invested_usdc > 0),
  entry_price_usd numeric(30,12) NOT NULL CHECK (entry_price_usd > 0),
  entry_quote jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  exit_usdc numeric(20,8),
  realized_pnl_usdc numeric(20,8),
  close_reason text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS multi_token_one_open_position_idx
  ON public.multi_token_positions(engine_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS multi_token_positions_history_idx
  ON public.multi_token_positions(opened_at DESC);
CREATE TABLE IF NOT EXISTS public.multi_token_trades (
  trade_id bigserial PRIMARY KEY,
  position_id uuid NOT NULL REFERENCES public.multi_token_positions(position_id),
  event_type text NOT NULL CHECK (event_type IN ('PAPER_BUY','PAPER_SELL')),
  token_symbol text NOT NULL,
  token_mint text NOT NULL,
  usdc_amount numeric(20,8) NOT NULL,
  raw_token_amount numeric(50,0) NOT NULL,
  price_usd numeric(30,12),
  realized_pnl_usdc numeric(20,8),
  quote_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS multi_token_trades_created_idx
  ON public.multi_token_trades(created_at DESC);
CREATE TABLE IF NOT EXISTS public.multi_token_decisions (
  decision_id bigserial PRIMARY KEY,
  selected_symbol text,
  action text NOT NULL,
  decision_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS multi_token_decisions_created_idx
  ON public.multi_token_decisions(created_at DESC);

-- Jupiter Price API V3 snapshots power dashboard chart history.
CREATE TABLE IF NOT EXISTS public.jupiter_price_snapshots (
  mint text NOT NULL,
  price_usd numeric(30,12) NOT NULL CHECK (price_usd > 0),
  price_change_24h_pct numeric(12,6),
  block_id bigint NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mint, block_id)
);
CREATE INDEX IF NOT EXISTS jupiter_price_snapshots_observed_idx
  ON public.jupiter_price_snapshots(mint, observed_at DESC);
