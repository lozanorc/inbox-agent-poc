import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  acquireConnectionLock,
  createScanRun,
  getConnectionById,
  insertMessagesAndUpdateScanRun,
  markScanRunFailed,
  markScanRunSucceeded,
  releaseConnectionLock,
  setConnectionStatus,
} from "../db/repos.ts";
import { listWithRetry } from "./retry.ts";
import { GmailHttpError, TokenProviderError, noopLogger, type AppLogger, type GmailClient, type GoogleTokenProvider, type MailboxConnection, type ScanTrigger } from "../types.ts";

export interface ScannerDeps {
  pool: Pool;
  gmailClient: GmailClient;
  tokenProvider: GoogleTokenProvider;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  logger?: AppLogger;
}

export interface ScanResult {
  skipped: boolean;
  runId?: string;
  code?: string;
}

const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * ONE_DAY_MS;

function computeWindowStart(connection: MailboxConnection, trigger: ScanTrigger, startedAt: Date): Date {
  if (!connection.watermark) {
    return new Date(startedAt.getTime() - SEVEN_DAYS_MS);
  }

  const watermarkMinusTen = new Date(connection.watermark.getTime() - TEN_MINUTES_MS);
  if (trigger === "sweep") {
    const oneDayBack = new Date(startedAt.getTime() - ONE_DAY_MS);
    return new Date(Math.min(watermarkMinusTen.getTime(), oneDayBack.getTime()));
  }
  return watermarkMinusTen;
}

function mapErrorCode(error: unknown): string {
  if (error instanceof TokenProviderError) {
    return error.code;
  }
  if (error instanceof GmailHttpError) {
    return error.safeCode;
  }
  return "unknown_error";
}

async function maybeSetReconnect(pool: Pool, connectionId: string, code: string): Promise<void> {
  if (
    code === "federated_connection_refresh_token_flow_failed" ||
    code === "federated_connection_refresh_token_not_found" ||
    code === "invalid_grant" ||
    code === "gmail_insufficient_scope"
  ) {
    await setConnectionStatus(pool, connectionId, "needs_reconnect");
  }
}

export class Scanner {
  private readonly deps: ScannerDeps;

  constructor(deps: ScannerDeps) {
    this.deps = deps;
  }

  async scan(connectionId: string, trigger: ScanTrigger): Promise<ScanResult> {
    const logger = this.deps.logger ?? noopLogger;
    const lockClient = await this.deps.pool.connect();
    let lockHeld = false;
    let runId: string | undefined;
    let startedAt: Date | undefined;
    let effectiveTrigger: ScanTrigger = trigger;
    let pages = 0;
    let listed = 0;
    let inserted = 0;
    try {
      lockHeld = await acquireConnectionLock(lockClient, connectionId);
      if (!lockHeld) {
        logger.info({ connectionId, trigger, reason: "locked" }, "scan_skipped");
        return { skipped: true };
      }

      const connection = await getConnectionById(this.deps.pool, connectionId);
      if (!connection || connection.status !== "active") {
        logger.info({ connectionId, trigger, reason: "not_active" }, "scan_skipped");
        return { skipped: true };
      }

      startedAt = this.deps.now();
      effectiveTrigger = !connection.watermark ? "backfill" : trigger;
      const windowStart = computeWindowStart(connection, trigger, startedAt);

      runId = randomUUID();
      await createScanRun(this.deps.pool, {
        id: runId,
        connectionId: connection.id,
        trigger: effectiveTrigger,
        windowStart,
        startedAt,
      });

      let pageToken: string | undefined;
      do {
        const page = await listWithRetry(
          { now: this.deps.now, sleep: this.deps.sleep },
          {
            gmailClient: this.deps.gmailClient,
            tokenProvider: this.deps.tokenProvider,
            connection,
            query: {
              afterEpochSeconds: Math.floor(windowStart.getTime() / 1000),
              hasAttachment: true,
              labelIds: ["INBOX"],
            },
            pageToken,
          },
        );
        const insertResult = await insertMessagesAndUpdateScanRun(this.deps.pool, {
          runId,
          connectionId: connection.id,
          messages: page.messages,
        });
        pages += 1;
        listed += page.messages.length;
        inserted += insertResult.inserted;
        pageToken = page.nextPageToken;
      } while (pageToken);

      await markScanRunSucceeded(this.deps.pool, {
        runId,
        connectionId: connection.id,
        startedAt,
      });
      logger.info(
        {
          connectionId,
          runId,
          trigger: effectiveTrigger,
          status: "succeeded",
          pages,
          listed,
          inserted,
          durationMs: Math.max(0, this.deps.now().getTime() - startedAt.getTime()),
        },
        "scan_finished",
      );
      return { skipped: false, runId };
    } catch (error) {
      const code = mapErrorCode(error);
      if (runId) {
        await markScanRunFailed(this.deps.pool, { runId, code });
      }
      await maybeSetReconnect(this.deps.pool, connectionId, code);
      if (
        code === "federated_connection_refresh_token_flow_failed" ||
        code === "federated_connection_refresh_token_not_found" ||
        code === "invalid_grant" ||
        code === "gmail_insufficient_scope"
      ) {
        logger.warn({ connectionId, code }, "connection_needs_reconnect");
      }
      const startMs = startedAt?.getTime() ?? this.deps.now().getTime();
      logger.warn(
        {
          connectionId,
          runId,
          trigger: effectiveTrigger,
          status: "failed",
          pages,
          listed,
          inserted,
          durationMs: Math.max(0, this.deps.now().getTime() - startMs),
          code,
        },
        "scan_finished",
      );
      return { skipped: false, runId, code };
    } finally {
      if (lockHeld) {
        await releaseConnectionLock(lockClient, connectionId);
      }
      lockClient.release();
    }
  }
}
