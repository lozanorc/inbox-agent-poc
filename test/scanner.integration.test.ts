import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { Scanner } from "../src/scan/scanner.ts";
import { GmailHttpError, TokenProviderError, type GmailClient, type GoogleAccessToken, type GoogleTokenProvider, type MailboxConnection, type MessagePage, type MessageQuery } from "../src/types.ts";
import { createTestDb, resetTables } from "./helpers/db.ts";

class FakeTokenProvider implements GoogleTokenProvider {
  public invalidations = 0;
  private readonly factory: () => GoogleAccessToken | Promise<GoogleAccessToken>;
  constructor(factory: () => GoogleAccessToken | Promise<GoogleAccessToken>) {
    this.factory = factory;
  }
  async tokenFor(_connection: MailboxConnection): Promise<GoogleAccessToken> {
    return this.factory();
  }
  invalidate(_connectionId: string): void {
    this.invalidations += 1;
  }
}

class ScriptedGmailClient implements GmailClient {
  public calls = 0;
  public observedQueries: MessageQuery[] = [];
  private readonly handler: (args: {
      call: number;
      pageToken?: string;
      query: MessageQuery;
    }) => Promise<MessagePage> | MessagePage;

  constructor(
    handler: (args: {
      call: number;
      pageToken?: string;
      query: MessageQuery;
    }) => Promise<MessagePage> | MessagePage,
  ) {
    this.handler = handler;
  }
  async listMessages(
    _accessToken: string,
    query: MessageQuery,
    pageToken?: string,
  ): Promise<MessagePage> {
    this.calls += 1;
    this.observedQueries.push(query);
    return this.handler({ call: this.calls, pageToken, query });
  }
  async getProfile(): Promise<{ emailAddress: string }> {
    return { emailAddress: "mailbox@example.com" };
  }
}

describe("scanner phase-1 requirements", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let nowValue: Date;
  let sleeps: number[];

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    if (db) {
      await db.stop();
    }
  });

  beforeEach(async () => {
    await resetTables(db.pool);
    nowValue = new Date("2026-12-30T10:00:00.000Z");
    sleeps = [];
  });

  async function insertConnection(watermark: Date | null = null): Promise<string> {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, status, watermark)
       VALUES ($1, 'auth0|u1', 'mailbox@example.com', 'active', $2)`,
      [id, watermark],
    );
    return id;
  }

  function scannerFor(gmailClient: GmailClient, tokenProvider: GoogleTokenProvider): Scanner {
    return new Scanner({
      pool: db.pool,
      gmailClient,
      tokenProvider,
      now: () => nowValue,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
  }

  it("covers windowing, paging, recovery, dedupe and locking behavior", async () => {
    const connectionId = await insertConnection();
    const client = new ScriptedGmailClient(({ call, pageToken, query }) => {
      if (call === 1) {
        expect(query.afterEpochSeconds).toBe(Math.floor((nowValue.getTime() - 7 * 24 * 60 * 60 * 1000) / 1000));
      }
      if (!pageToken) {
        return {
          messages: [
            { id: "m1", threadId: "t1" },
            { id: "m2", threadId: "t2" },
          ],
          nextPageToken: "p2",
        };
      }
      return {
        messages: [{ id: "m3", threadId: "t3" }],
      };
    });
    const tokenProvider = new FakeTokenProvider(() => ({
      value: "token",
      expiresAt: new Date(nowValue.getTime() + 60_000),
      scopes: ["gmail.readonly"],
    }));
    const scanner = scannerFor(client, tokenProvider);

    await scanner.scan(connectionId, "poll");

    const scanRun = await db.pool.query("SELECT * FROM scan_run");
    expect(scanRun.rowCount).toBe(1);
    expect(scanRun.rows[0].pages).toBe(2);
    expect(scanRun.rows[0].listed).toBe(3);
    expect(scanRun.rows[0].inserted).toBe(3);
    expect(scanRun.rows[0].trigger).toBe("backfill");
    const conn = await db.pool.query("SELECT watermark FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(new Date(conn.rows[0].watermark).toISOString()).toBe(nowValue.toISOString());

    nowValue = new Date("2026-12-30T11:00:00.000Z");
    await scanner.scan(connectionId, "poll");
    expect(client.observedQueries[2].afterEpochSeconds).toBe(Math.floor((Date.parse("2026-12-30T09:50:00.000Z")) / 1000));

    const count = await db.pool.query("SELECT COUNT(*)::int AS count FROM mailbox_message WHERE connection_id = $1", [connectionId]);
    expect(count.rows[0].count).toBe(3);
  });

  it("keeps page-1 messages and watermark on page-2 failure, then recovers", async () => {
    const connectionId = await insertConnection();
    let failSecondPage = true;
    const client = new ScriptedGmailClient(({ pageToken }) => {
      if (!pageToken) {
        return { messages: [{ id: "a", threadId: "ta" }], nextPageToken: "p2" };
      }
      if (failSecondPage) {
        throw new GmailHttpError(500, "gmail_upstream_error");
      }
      return { messages: [{ id: "b", threadId: "tb" }] };
    });
    const scanner = scannerFor(
      client,
      new FakeTokenProvider(() => ({
        value: "token",
        expiresAt: new Date(nowValue.getTime() + 60_000),
        scopes: ["gmail.readonly"],
      })),
    );
    const first = await scanner.scan(connectionId, "poll");
    expect(first.code).toBe("gmail_upstream_error");
    const messagesAfterFail = await db.pool.query(
      "SELECT gmail_message_id FROM mailbox_message WHERE connection_id = $1 ORDER BY gmail_message_id",
      [connectionId],
    );
    expect(messagesAfterFail.rows.map((r: { gmail_message_id: string }) => r.gmail_message_id)).toEqual(["a"]);
    const watermarkAfterFail = await db.pool.query("SELECT watermark FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(watermarkAfterFail.rows[0].watermark).toBeNull();

    failSecondPage = false;
    await scanner.scan(connectionId, "poll");
    const messagesAfterRecover = await db.pool.query(
      "SELECT gmail_message_id FROM mailbox_message WHERE connection_id = $1 ORDER BY gmail_message_id",
      [connectionId],
    );
    expect(messagesAfterRecover.rows.map((r: { gmail_message_id: string }) => r.gmail_message_id)).toEqual(["a", "b"]);
  });

  it("finds mail that arrives during a scan in the next scan", async () => {
    const connectionId = await insertConnection(new Date("2026-12-30T09:00:00.000Z"));
    let includeLate = false;
    const client = new ScriptedGmailClient(() => {
      const messages = [{ id: "base", threadId: "t0" }];
      if (includeLate) {
        messages.push({ id: "late", threadId: "t1" });
      }
      return { messages };
    });
    const scanner = scannerFor(
      client,
      new FakeTokenProvider(() => ({
        value: "token",
        expiresAt: new Date(nowValue.getTime() + 60_000),
        scopes: ["gmail.readonly"],
      })),
    );
    await scanner.scan(connectionId, "poll");
    includeLate = true;
    nowValue = new Date("2026-12-30T10:07:00.000Z");
    await scanner.scan(connectionId, "poll");

    const rows = await db.pool.query(
      "SELECT gmail_message_id FROM mailbox_message WHERE connection_id = $1 ORDER BY gmail_message_id",
      [connectionId],
    );
    expect(rows.rows.map((r: { gmail_message_id: string }) => r.gmail_message_id)).toEqual(["base", "late"]);
  });

  it("advances watermark on empty results and enforces one simultaneous scan", async () => {
    const connectionId = await insertConnection(new Date("2026-12-30T09:00:00.000Z"));
    const client = new ScriptedGmailClient(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { messages: [] };
    });
    const scanner = scannerFor(
      client,
      new FakeTokenProvider(() => ({
        value: "token",
        expiresAt: new Date(nowValue.getTime() + 60_000),
        scopes: ["gmail.readonly"],
      })),
    );

    const [a, b] = await Promise.all([scanner.scan(connectionId, "poll"), scanner.scan(connectionId, "poll")]);
    expect([a.skipped, b.skipped].filter(Boolean)).toHaveLength(1);
    const runs = await db.pool.query("SELECT status FROM scan_run WHERE connection_id = $1", [connectionId]);
    expect(runs.rowCount).toBe(1);
    expect(runs.rows[0].status).toBe("succeeded");
    const row = await db.pool.query("SELECT watermark FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(new Date(row.rows[0].watermark).toISOString()).toBe(nowValue.toISOString());
  });

  it("sweep covers 24h and further back when watermark is older", async () => {
    const connectionId = await insertConnection(new Date("2026-12-27T10:00:00.000Z"));
    const client = new ScriptedGmailClient(({ query }) => {
      expect(query.afterEpochSeconds).toBe(Math.floor(Date.parse("2026-12-27T09:50:00.000Z") / 1000));
      return { messages: [] };
    });
    const scanner = scannerFor(
      client,
      new FakeTokenProvider(() => ({
        value: "token",
        expiresAt: new Date(nowValue.getTime() + 60_000),
        scopes: ["gmail.readonly"],
      })),
    );
    await scanner.scan(connectionId, "sweep");
  });

  it("applies the error table behavior", async () => {
    const connectionId = await insertConnection(new Date("2026-12-30T09:00:00.000Z"));

    let call = 0;
    const retry401Client = new ScriptedGmailClient(() => {
      call += 1;
      if (call === 1) {
        throw new GmailHttpError(401, "gmail_unauthorized");
      }
      return { messages: [] };
    });
    const tokenProvider = new FakeTokenProvider(() => ({
      value: "token",
      expiresAt: new Date(nowValue.getTime() + 60_000),
      scopes: ["gmail.readonly"],
    }));
    const scanner = scannerFor(retry401Client, tokenProvider);
    const retry401Run = await scanner.scan(connectionId, "poll");
    expect(retry401Run.code).toBeUndefined();
    expect(tokenProvider.invalidations).toBe(1);

    const fail401Scanner = scannerFor(
      new ScriptedGmailClient(() => {
        throw new GmailHttpError(401, "gmail_unauthorized");
      }),
      tokenProvider,
    );
    const fail401 = await fail401Scanner.scan(connectionId, "poll");
    expect(fail401.code).toBe("gmail_unauthorized");

    const federatedFailScanner = scannerFor(
      new ScriptedGmailClient(() => ({ messages: [] })),
      new FakeTokenProvider(() => {
        throw new TokenProviderError("federated_connection_refresh_token_flow_failed");
      }),
    );
    await federatedFailScanner.scan(connectionId, "poll");
    const statusAfterFederated = await db.pool.query("SELECT status FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(statusAfterFederated.rows[0].status).toBe("needs_reconnect");

    await db.pool.query("UPDATE mailbox_connection SET status = 'active' WHERE id = $1", [connectionId]);
    const invalidGrantScanner = scannerFor(
      new ScriptedGmailClient(() => ({ messages: [] })),
      new FakeTokenProvider(() => {
        throw new TokenProviderError("invalid_grant");
      }),
    );
    await invalidGrantScanner.scan(connectionId, "poll");
    const statusAfterInvalidGrant = await db.pool.query("SELECT status FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(statusAfterInvalidGrant.rows[0].status).toBe("needs_reconnect");

    await db.pool.query("UPDATE mailbox_connection SET status = 'active' WHERE id = $1", [connectionId]);
    const insufficientScopeScanner = scannerFor(
      new ScriptedGmailClient(() => {
        throw new GmailHttpError(403, "gmail_insufficient_scope");
      }),
      tokenProvider,
    );
    await insufficientScopeScanner.scan(connectionId, "poll");
    const statusAfterScope = await db.pool.query("SELECT status FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(statusAfterScope.rows[0].status).toBe("needs_reconnect");

    await db.pool.query("UPDATE mailbox_connection SET status = 'active' WHERE id = $1", [connectionId]);
    let retries = 0;
    const rateLimitScanner = scannerFor(
      new ScriptedGmailClient(() => {
        retries += 1;
        if (retries < 3) {
          throw new GmailHttpError(429, "gmail_rate_limited", 1);
        }
        return { messages: [] };
      }),
      tokenProvider,
    );
    await rateLimitScanner.scan(connectionId, "poll");
    expect(sleeps.length).toBeGreaterThanOrEqual(2);

    const serverErrorScanner = scannerFor(
      new ScriptedGmailClient(() => {
        throw new GmailHttpError(503, "gmail_upstream_error");
      }),
      tokenProvider,
    );
    const serverErrorRun = await serverErrorScanner.scan(connectionId, "poll");
    expect(serverErrorRun.code).toBe("gmail_upstream_error");
    const statusAfterServer = await db.pool.query("SELECT status FROM mailbox_connection WHERE id = $1", [connectionId]);
    expect(statusAfterServer.rows[0].status).toBe("active");

    const badRequestScanner = scannerFor(
      new ScriptedGmailClient(() => {
        throw new GmailHttpError(400, "gmail_bad_request");
      }),
      tokenProvider,
    );
    const badRequestRun = await badRequestScanner.scan(connectionId, "poll");
    expect(badRequestRun.code).toBe("gmail_bad_request");
  });
});
