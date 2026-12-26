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
const migrations = ["001_multi_token_engine.sql", "002_add_sol_market.sql", "003_remove_ray_token.sql"];
const sqlFiles = migrations.map(name => fs.readFileSync(path.join(root, "migrations", name), "utf8"));
const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query("BEGIN");
  for (const sql of sqlFiles) await client.query(sql);
  await client.query("COMMIT");
  console.log("Noxbot Core database migrations applied.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Migration failed:", error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
