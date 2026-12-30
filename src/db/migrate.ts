import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { createPool } from "./pool.ts";

async function migrate(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrationDir = path.resolve(process.cwd(), "migrations");
    const entries = await readdir(migrationDir);
    const files = entries.filter((entry) => entry.endsWith(".sql")).sort();
    for (const file of files) {
      const already = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [file]);
      if (already.rowCount && already.rowCount > 0) {
        continue;
      }
      const sql = await readFile(path.join(migrationDir, file), "utf8");
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations(filename) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`applied ${file}`);
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error) => {
  console.error("migration failed");
  console.error(error instanceof Error ? error.message : "unknown_error");
  process.exitCode = 1;
});
