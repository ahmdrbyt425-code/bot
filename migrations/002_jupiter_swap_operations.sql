CREATE TABLE IF NOT EXISTS public.jupiter_swap_operations (
  idempotency_key text PRIMARY KEY,
  wallet_public_key text NOT NULL,
  input_mint text NOT NULL,
  output_mint text NOT NULL,
  raw_input_amount numeric(78,0) NOT NULL CHECK (raw_input_amount > 0),
  status text NOT NULL CHECK (status IN ('prepared','submitted','confirmed')),
  transaction_signature text UNIQUE,
  expected_output_amount numeric(78,0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE INDEX IF NOT EXISTS jupiter_swap_operations_status_idx
  ON public.jupiter_swap_operations(status, updated_at DESC);
