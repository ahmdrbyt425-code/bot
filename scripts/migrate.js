import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
const { Client } = pg;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migrationsDir = path.join(root, "migrations");
const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!connectionString) {
  console.error("Set DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL before running migrations.");
  process.exit(1);
}
const migrations = fs.readdirSync(migrationsDir)
  .filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
  .sort();
const client = new Client({ connectionString });
try {
  await client.connect();
  await client.query("BEGIN");
  for (const name of migrations) {
    const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
    await client.query(sql);
    console.log(`Applied ${name}`);
  }
  await client.query("COMMIT");
  console.log("Database migrations applied.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Migration failed:", error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
