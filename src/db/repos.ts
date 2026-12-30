import type { Pool, PoolClient } from "pg";
import type { ConnectionStatus, MailboxConnection, ScanTrigger } from "../types.ts";

function mapConnection(row: {
  id: string;
  auth0_user_id: string;
  email: string;
  connected_account_id: string | null;
  status: ConnectionStatus;
  refresh_token_cipher: Buffer | null;
  watermark: Date | null;
}): MailboxConnection {
  return {
    id: row.id,
    auth0UserId: row.auth0_user_id,
    email: row.email,
    connectedAccountId: row.connected_account_id,
    status: row.status,
    refreshTokenCipher: row.refresh_token_cipher,
    watermark: row.watermark,
  };
}

export async function getConnectionById(pool: Pool, id: string): Promise<MailboxConnection | null> {
  const result = await pool.query(
    `SELECT id, auth0_user_id, email, connected_account_id, status, refresh_token_cipher, watermark
     FROM mailbox_connection
     WHERE id = $1`,
    [id],
  );
  if (!result.rows[0]) {
    return null;
  }
  return mapConnection(result.rows[0]);
}

export async function getConnectionByUserAndEmail(
  pool: Pool,
  auth0UserId: string,
  email: string,
): Promise<MailboxConnection | null> {
  const result = await pool.query(
    `SELECT id, auth0_user_id, email, connected_account_id, status, refresh_token_cipher, watermark
     FROM mailbox_connection
     WHERE auth0_user_id = $1 AND email = $2`,
    [auth0UserId, email],
  );
  if (!result.rows[0]) {
    return null;
  }
  return mapConnection(result.rows[0]);
}

export async function listActiveConnections(pool: Pool): Promise<MailboxConnection[]> {
  const result = await pool.query(
    `SELECT id, auth0_user_id, email, connected_account_id, status, refresh_token_cipher, watermark
     FROM mailbox_connection
     WHERE status = 'active'
     ORDER BY created_at ASC`,
  );
  return result.rows.map(mapConnection);
}

export async function setConnectionStatus(
  pool: Pool,
  id: string,
  status: ConnectionStatus,
): Promise<void> {
  await pool.query(
    `UPDATE mailbox_connection
     SET status = $2, updated_at = now()
     WHERE id = $1`,
    [id, status],
  );
}

export async function upsertConnection(
  pool: Pool,
  input: {
    id: string;
    auth0UserId: string;
    email: string;
    connectedAccountId: string | null;
    status: ConnectionStatus;
    refreshTokenCipher: Buffer | null;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO mailbox_connection (
      id, auth0_user_id, email, connected_account_id, status, refresh_token_cipher
    )
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (auth0_user_id, email)
    DO UPDATE SET
      connected_account_id = EXCLUDED.connected_account_id,
      status = EXCLUDED.status,
      refresh_token_cipher = EXCLUDED.refresh_token_cipher,
      updated_at = now()`,
    [
      input.id,
      input.auth0UserId,
      input.email,
      input.connectedAccountId,
      input.status,
      input.refreshTokenCipher,
    ],
  );
}

export async function disconnectConnectionLocally(pool: Pool, id: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE mailbox_connection
       SET status = 'disconnected',
           refresh_token_cipher = NULL,
           updated_at = now()
       WHERE id = $1`,
      [id],
    );
    await client.query("DELETE FROM mailbox_message WHERE connection_id = $1", [id]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function insertMessagesAndUpdateScanRun(
  pool: Pool,
  input: {
    runId: string;
    connectionId: string;
    messages: Array<{ id: string; threadId: string }>;
  },
): Promise<{ inserted: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let inserted = 0;
    for (const message of input.messages) {
      const insertedResult = await client.query(
        `INSERT INTO mailbox_message (connection_id, gmail_message_id, gmail_thread_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (connection_id, gmail_message_id) DO NOTHING`,
        [input.connectionId, message.id, message.threadId],
      );
      inserted += insertedResult.rowCount ?? 0;
    }
    await client.query(
      `UPDATE scan_run
       SET pages = pages + 1,
           listed = listed + $2,
           inserted = inserted + $3
       WHERE id = $1`,
      [input.runId, input.messages.length, inserted],
    );
    await client.query("COMMIT");
    return { inserted };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function createScanRun(
  pool: Pool,
  input: {
    id: string;
    connectionId: string;
    trigger: ScanTrigger;
    windowStart: Date;
    startedAt: Date;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO scan_run (id, connection_id, trigger, status, window_start, started_at)
     VALUES ($1, $2, $3, 'running', $4, $5)`,
    [input.id, input.connectionId, input.trigger, input.windowStart, input.startedAt],
  );
}

export async function markScanRunSucceeded(
  pool: Pool,
  input: {
    runId: string;
    connectionId: string;
    startedAt: Date;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE mailbox_connection
       SET watermark = GREATEST(COALESCE(watermark, to_timestamp(0)), $2),
           updated_at = now()
       WHERE id = $1`,
      [input.connectionId, input.startedAt],
    );
    await client.query(
      `UPDATE scan_run
       SET status = 'succeeded', finished_at = now()
       WHERE id = $1`,
      [input.runId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function markScanRunFailed(
  pool: Pool,
  input: {
    runId: string;
    code: string;
  },
): Promise<void> {
  await pool.query(
    `UPDATE scan_run
     SET status = 'failed', finished_at = now(), error_code = $2
     WHERE id = $1`,
    [input.runId, input.code],
  );
}

export async function markInterruptedRuns(pool: Pool): Promise<number> {
  const result = await pool.query(
    `UPDATE scan_run
     SET status = 'failed', finished_at = now(), error_code = 'interrupted'
     WHERE status = 'running'`,
  );
  return result.rowCount ?? 0;
}

export async function acquireConnectionLock(lockClient: PoolClient, connectionId: string): Promise<boolean> {
  const result = await lockClient.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [connectionId]);
  return result.rows[0]?.ok === true;
}

export async function releaseConnectionLock(lockClient: PoolClient, connectionId: string): Promise<void> {
  await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [connectionId]);
}
