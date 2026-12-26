import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
const { Client } = pg;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("Set DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL before running migrations.");
  process.exit(1);
}
const sql = fs.readFileSync(path.join(root, "migrations", "001_multi_token_engine.sql"), "utf8");
const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query("BEGIN");
  await client.query(sql);
  await client.query("COMMIT");
  console.log("Multi-token paper engine migration applied.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Migration failed:", error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
