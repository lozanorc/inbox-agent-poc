import Fastify from "fastify";
import cookie from "@fastify/cookie";
import session from "@fastify/session";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerConnectRoutes } from "../src/connect/routes.ts";
import { createTestDb, resetTables } from "./helpers/db.ts";
import type { GmailClient, GoogleTokenProvider, MailboxConnection, TokenCipher } from "../src/types.ts";
import { TokenProviderError } from "../src/types.ts";
import { Scanner } from "../src/scan/scanner.ts";

describe("disconnect route", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;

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
  });

  it("returns failed step and still disconnects locally when revoke fails", async () => {
    const app = Fastify();
    await app.register(cookie);
    await app.register(session, {
      secret: randomBytes(32).toString("hex"),
      cookie: { httpOnly: true, sameSite: "lax", secure: false },
    });

    const tokenProvider: GoogleTokenProvider = {
      async tokenFor(_connection: MailboxConnection) {
        throw new TokenProviderError("token_exchange_failed");
      },
      invalidate() {},
    };
    const gmailClient: GmailClient = {
      async listMessages() {
        return { messages: [] };
      },
      async getProfile() {
        return { emailAddress: "x@example.com" };
      },
    };
    const scanner = new Scanner({
      pool: db.pool,
      gmailClient,
      tokenProvider,
      now: () => new Date(),
      sleep: async () => {},
    });
    const tokenCipher: TokenCipher = {
      encrypt() {
        return Buffer.from("x");
      },
      decrypt() {
        return "x";
      },
    };

    registerConnectRoutes({
      app,
      pool: db.pool,
      auth0Client: {
        buildAuthorizeUrl() {
          return "";
        },
        async exchangeAuthorizationCode() {
          throw new Error("not used");
        },
        async startConnect() {
          throw new Error("not used");
        },
        async completeConnect() {
          throw new Error("not used");
        },
        async deleteConnectedAccount() {},
      } as never,
      gmailClient,
      scanner,
      tokenProvider,
      tokenCipher,
      config: {
        auth0Domain: "tenant.example.com",
        auth0ClientId: "client",
        auth0ClientSecret: "secret",
        auth0Connection: "google-inbox-readonly",
        authDisabled: false,
        appBaseUrl: "http://localhost:8080",
      },
    });

    const connectionId = randomUUID();
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, connected_account_id, status, refresh_token_cipher)
       VALUES ($1, 'auth0|1', 'mailbox@example.com', 'ca_123', 'active', decode('aa', 'hex'))`,
      [connectionId],
    );
    await db.pool.query(
      `INSERT INTO mailbox_message (connection_id, gmail_message_id, gmail_thread_id)
       VALUES ($1, 'm1', 't1')`,
      [connectionId],
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/connections/${connectionId}/disconnect`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { disconnected: boolean; failedStep?: string };
    expect(body.disconnected).toBe(true);
    expect(body.failedStep).toBe("google_revoke");

    const connection = await db.pool.query(
      "SELECT status, refresh_token_cipher FROM mailbox_connection WHERE id = $1",
      [connectionId],
    );
    expect(connection.rows[0].status).toBe("disconnected");
    expect(connection.rows[0].refresh_token_cipher).toBeNull();

    const messages = await db.pool.query("SELECT COUNT(*)::int AS count FROM mailbox_message WHERE connection_id = $1", [
      connectionId,
    ]);
    expect(messages.rows[0].count).toBe(0);

    await app.close();
  });
});
