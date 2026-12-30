import { Pool, type Pool as PoolType } from "pg";

export function createPool(databaseUrl: string): PoolType {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 15,
  });
  // Without a listener, an error on an idle connection ends the process.
  pool.on("error", () => console.error("database_connection_error"));
  return pool;
}
