import { readFile } from "node:fs/promises";
import path from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { createPool } from "../../src/db/pool.ts";
import type { Pool } from "pg";

export interface TestDb {
  pool: Pool;
  stop: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer("postgres:16-alpine")
    .withDatabase("gmail_poc")
    .withUsername("gmail_poc")
    .withPassword("gmail_poc")
    .start();

  const pool = createPool(container.getConnectionUri());
  const sql = await readFile(path.resolve(process.cwd(), "migrations/001_init.sql"), "utf8");
  await pool.query(sql);

  return {
    pool,
    stop: async () => {
      await pool.end();
      await container.stop();
    },
  };
}

export async function resetTables(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE mailbox_message, scan_run, mailbox_connection RESTART IDENTITY CASCADE");
}
