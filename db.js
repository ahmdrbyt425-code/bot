import pg from "pg";

const { Pool } = pg;
export const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DB_POOL_MAX || 5),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000
    })
  : null;

export async function checkMultiTokenSchema() {
  if (!pool) return { ready: false, reason: "DATABASE_URL is not configured" };
  try {
    const result = await pool.query(
      "SELECT to_regclass('public.multi_token_engine_state') AS engine_state, to_regclass('public.multi_token_positions') AS positions, to_regclass('public.multi_token_trades') AS trades, to_regclass('public.multi_token_decisions') AS decisions, to_regclass('public.jupiter_price_snapshots') AS jupiter_price_snapshots"
    );
    const row = result.rows[0];
    const ready = Object.values(row).every(Boolean);
    return { ready, reason: ready ? null : "Multi-token database migration has not been applied" };
  } catch (error) {
    return { ready: false, reason: "Database connection or schema check failed" };
  }
}
