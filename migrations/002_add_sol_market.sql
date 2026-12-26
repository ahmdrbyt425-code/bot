-- Extend Noxbot Core paper engine support to the canonical SOL/USDC market.
-- Existing databases may already have applied migration 001, so this is a separate migration.
ALTER TABLE public.multi_token_positions
  DROP CONSTRAINT IF EXISTS multi_token_positions_token_symbol_check;

ALTER TABLE public.multi_token_positions
  ADD CONSTRAINT multi_token_positions_token_symbol_check
  CHECK (token_symbol IN ('SOL','RAY','JUP','BONK','ORCA','PUMP'));
