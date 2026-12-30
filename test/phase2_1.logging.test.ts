import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Scanner } from "../src/scan/scanner.ts";
import { AesGcmTokenCipher } from "../src/token/cipher.ts";
import { RefreshTokenGoogleTokenProvider } from "../src/token/refresh-token-provider.ts";
import { GmailHttpError, TokenProviderError, type AppLogger, type GmailClient } from "../src/types.ts";
import { createTestDb, resetTables } from "./helpers/db.ts";

interface LogEntry {
  level: "info" | "warn";
  event: string;
  fields: Record<string, unknown>;
}

class RecordingLogger implements AppLogger {
  public readonly entries: LogEntry[] = [];
  info(fields: Record<string, unknown>, event: string): void {
    this.entries.push({ level: "info", event, fields });
  }
  warn(fields: Record<string, unknown>, event: string): void {
    this.entries.push({ level: "warn", event, fields });
  }
}

describe("phase 2.1 logging and missing-token handling", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db.stop();
  });

  beforeEach(async () => {
    await resetTables(db.pool);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sets needs_reconnect for missing token and then skips as not_active", async () => {
    const connectionId = randomUUID();
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, status, refresh_token_cipher)
       VALUES ($1, 'auth0|u1', 'mailbox@example.com', 'active', decode('aa', 'hex'))`,
      [connectionId],
    );
    const logger = new RecordingLogger();
    const scanner = new Scanner({
      pool: db.pool,
      gmailClient: {
        async listMessages() {
          return { messages: [] };
        },
        async getProfile() {
          return { emailAddress: "mailbox@example.com" };
        },
      },
      tokenProvider: {
        async tokenFor() {
          throw new TokenProviderError("federated_connection_refresh_token_not_found");
        },
        invalidate() {},
      },
      now: () => new Date("2026-12-30T10:00:00.000Z"),
      sleep: async () => {},
      logger,
    });

    const first = await scanner.scan(connectionId, "poll");
    expect(first.code).toBe("federated_connection_refresh_token_not_found");
    const status = await db.pool.query("SELECT status FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(status.rows[0].status).toBe("needs_reconnect");

    const second = await scanner.scan(connectionId, "poll");
    expect(second.skipped).toBe(true);
    expect(logger.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "warn",
          event: "connection_needs_reconnect",
          fields: expect.objectContaining({ connectionId, code: "federated_connection_refresh_token_not_found" }),
        }),
        expect.objectContaining({
          level: "info",
          event: "scan_skipped",
          fields: expect.objectContaining({ connectionId, trigger: "poll", reason: "not_active" }),
        }),
      ]),
    );
  });

  it("logs token reasons: not_cached, expiring and rejected_by_gmail", async () => {
    const logger = new RecordingLogger();
    const now = new Date("2026-12-30T10:00:00.000Z");
    const cipher = new AesGcmTokenCipher(randomBytes(32).toString("base64"));
    const connectionId = randomUUID();
    const refreshToken = "refresh_secret_123";
    const connection = {
      id: connectionId,
      auth0UserId: "auth0|secret_user",
      email: "secret.user@example.com",
      connectedAccountId: null,
      status: "active" as const,
      refreshTokenCipher: cipher.encrypt(refreshToken, connectionId),
      watermark: null,
    };

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: "access_token_secret_abc",
          expires_in: 120,
          scope: "https://www.googleapis.com/auth/gmail.readonly",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    vi.stubGlobal("fetch", fetchMock);

    const provider = new RefreshTokenGoogleTokenProvider({
      auth0Domain: "tenant.example.com",
      clientId: "client_id_secret",
      clientSecret: "client_secret_secret",
      connection: "google-inbox-readonly",
      cipher,
      gmailClient: {
        async getProfile() {
          return { emailAddress: connection.email };
        },
      },
      baseUrl: "https://tenant.example.com",
      now: () => now,
      logger,
    });

    await provider.tokenFor(connection);
    expect(logger.entries.find((entry) => entry.event === "google_token_requested")?.fields.reason).toBe("not_cached");
    const beforeReuseCount = logger.entries.length;
    await provider.tokenFor(connection);
    expect(logger.entries.length).toBe(beforeReuseCount);

    const expiringLogger = new RecordingLogger();
    const expiringFetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: "access_token_secret_expiring",
          expires_in: 30,
          scope: "https://www.googleapis.com/auth/gmail.readonly",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    vi.stubGlobal("fetch", expiringFetchMock);
    const expiringProvider = new RefreshTokenGoogleTokenProvider({
      auth0Domain: "tenant.example.com",
      clientId: "client_id_secret",
      clientSecret: "client_secret_secret",
      connection: "google-inbox-readonly",
      cipher,
      gmailClient: {
        async getProfile() {
          return { emailAddress: connection.email };
        },
      },
      baseUrl: "https://tenant.example.com",
      now: () => now,
      logger: expiringLogger,
    });
    await expiringProvider.tokenFor(connection);
    await expiringProvider.tokenFor(connection);
    const expiringEvent = expiringLogger.entries.find(
      (entry) => entry.event === "google_token_requested" && entry.fields.reason === "expiring",
    );
    expect(expiringEvent).toBeDefined();

    vi.stubGlobal("fetch", fetchMock);
    const scannerLogger = new RecordingLogger();
    const scanner = new Scanner({
      pool: db.pool,
      gmailClient: {
        async listMessages(_token) {
          if (_token === "access_token_secret_abc") {
            throw new GmailHttpError(401, "gmail_unauthorized");
          }
          return { messages: [] };
        },
        async getProfile() {
          return { emailAddress: connection.email };
        },
      },
      tokenProvider: provider,
      now: () => now,
      sleep: async () => {},
      logger: scannerLogger,
    });
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, status, refresh_token_cipher)
       VALUES ($1, 'auth0|u1', $2, 'active', $3)`,
      [connectionId, connection.email, connection.refreshTokenCipher],
    );
    await scanner.scan(connectionId, "poll");
    expect(logger.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "google_token_requested",
          fields: expect.objectContaining({ connectionId, reason: "rejected_by_gmail" }),
        }),
      ]),
    );

    const blob = JSON.stringify(logger.entries);
    expect(blob).not.toContain("access_token_secret_abc");
    expect(blob).not.toContain("refresh_secret_123");
    expect(blob).not.toContain("client_secret_secret");
    expect(blob).not.toContain("secret.user@example.com");
    expect(blob).not.toContain("auth0|secret_user");
  });

  it("logs one scan_finished for success and one for failure with counts/code", async () => {
    const logger = new RecordingLogger();
    const connectionId = randomUUID();
    const now = new Date("2026-12-30T10:00:00.000Z");
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, status, refresh_token_cipher)
       VALUES ($1, 'auth0|u1', 'mailbox@example.com', 'active', decode('aa', 'hex'))`,
      [connectionId],
    );
    const scanner = new Scanner({
      pool: db.pool,
      gmailClient: {
        async listMessages() {
          return { messages: [{ id: "m1", threadId: "t1" }] };
        },
        async getProfile() {
          return { emailAddress: "mailbox@example.com" };
        },
      },
      tokenProvider: {
        async tokenFor() {
          return { value: "token", expiresAt: new Date(now.getTime() + 120_000), scopes: [] };
        },
        invalidate() {},
      },
      now: () => now,
      sleep: async () => {},
      logger,
    });

    await scanner.scan(connectionId, "poll");
    const success = logger.entries.filter((entry) => entry.event === "scan_finished" && entry.fields.status === "succeeded");
    expect(success).toHaveLength(1);
    expect(success[0].fields).toMatchObject({ pages: 1, listed: 1, inserted: 1 });

    await db.pool.query("UPDATE mailbox_connection SET status='active', watermark = NULL WHERE id = $1", [connectionId]);
    const failingScanner = new Scanner({
      pool: db.pool,
      gmailClient: {
        async listMessages() {
          throw new GmailHttpError(503, "gmail_upstream_error");
        },
        async getProfile() {
          return { emailAddress: "mailbox@example.com" };
        },
      },
      tokenProvider: {
        async tokenFor() {
          return { value: "token2", expiresAt: new Date(now.getTime() + 120_000), scopes: [] };
        },
        invalidate() {},
      },
      now: () => now,
      sleep: async () => {},
      logger,
    });
    await failingScanner.scan(connectionId, "poll");
    const failed = logger.entries.filter((entry) => entry.event === "scan_finished" && entry.fields.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].fields.code).toBe("gmail_upstream_error");
  });
});
