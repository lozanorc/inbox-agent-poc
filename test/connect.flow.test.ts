import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import cookie from "@fastify/cookie";
import session from "@fastify/session";
import Fastify, { type FastifyInstance } from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Auth0Client } from "../src/connect/auth0-client.ts";
import { registerConnectRoutes } from "../src/connect/routes.ts";
import { HttpGmailClient } from "../src/gmail/client.ts";
import { Scanner } from "../src/scan/scanner.ts";
import { AesGcmTokenCipher } from "../src/token/cipher.ts";
import { RefreshTokenGoogleTokenProvider } from "../src/token/refresh-token-provider.ts";
import { createTestDb, resetTables } from "./helpers/db.ts";

const DOMAIN = "tenant.example.com";
const CLIENT_ID = "client";
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

describe("connect flow against a fake Auth0 and Google", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let app: FastifyInstance;
  let server: http.Server;
  let requests: RecordedRequest[];
  let nonce: string;
  let grantedScopes: string[];
  let mailbox: string;
  let cipher: AesGcmTokenCipher;
  let scanner: Scanner;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(async () => {
    await db?.stop();
  });

  beforeEach(async () => {
    await resetTables(db.pool);
    requests = [];
    grantedScopes = ["openid", GMAIL_SCOPE];
    mailbox = "mailbox@example.com";

    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };

    server = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
      }
      const url = new URL(req.url ?? "/", "http://fake");
      const isJson = req.headers["content-type"]?.includes("json");
      const body = isJson && raw ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      requests.push({ method: req.method ?? "", path: url.pathname, body });
      const send = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };

      switch (`${req.method} ${url.pathname}`) {
        case "GET /.well-known/jwks.json":
          return send({ keys: [jwk] });
        case "POST /oauth/token": {
          if (body.grant_type !== "authorization_code") {
            return send({ access_token: "google_token", expires_in: 3600, scope: GMAIL_SCOPE });
          }
          const idToken = await new SignJWT({ nonce })
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setIssuer(`https://${DOMAIN}/`)
            .setAudience(CLIENT_ID)
            .setSubject("auth0|1")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(privateKey);
          return send({ access_token: "my_account_token", id_token: idToken, refresh_token: "auth0_refresh" });
        }
        case "POST /me/v1/connected-accounts/connect":
          return send({
            auth_session: "auth_session",
            connect_uri: `https://${DOMAIN}/connected-accounts/connect`,
            connect_params: { ticket: "ticket" },
            expires_in: 300,
          });
        case "POST /me/v1/connected-accounts/complete":
          return send({
            id: "cac_1",
            connection: "google-inbox-readonly",
            scopes: grantedScopes,
            access_type: "offline",
          });
        case "DELETE /me/v1/connected-accounts/accounts/cac_1":
          res.writeHead(204);
          return res.end();
        case "GET /gmail/v1/users/me/profile":
          return send({ emailAddress: mailbox });
        case "GET /gmail/v1/users/me/messages":
          return send({ messages: [{ id: "m1", threadId: "t1" }] });
        case "POST /revoke":
          return send({});
        default:
          return send({}, 404);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const fakeUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const auth = { clientId: CLIENT_ID, clientSecret: "secret", connection: "google-inbox-readonly", baseUrl: fakeUrl };
    cipher = new AesGcmTokenCipher(randomBytes(32).toString("base64"));
    const gmailClient = new HttpGmailClient(fakeUrl);
    const tokenProvider = new RefreshTokenGoogleTokenProvider({ ...auth, auth0Domain: DOMAIN, cipher, gmailClient });

    scanner = new Scanner({
      pool: db.pool,
      gmailClient,
      tokenProvider,
      now: () => new Date(),
      sleep: async () => {},
    });

    app = Fastify();
    await app.register(cookie);
    await app.register(session, {
      secret: randomBytes(32).toString("hex"),
      cookie: { httpOnly: true, sameSite: "lax", secure: false },
    });
    registerConnectRoutes({
      app,
      pool: db.pool,
      auth0Client: new Auth0Client({ ...auth, domain: DOMAIN }),
      gmailClient,
      scanner,
      tokenProvider,
      tokenCipher: cipher,
      config: {
        auth0Domain: DOMAIN,
        auth0ClientId: CLIENT_ID,
        auth0ClientSecret: "secret",
        auth0Connection: "google-inbox-readonly",
        authDisabled: false,
        appBaseUrl: "http://localhost:8080",
        auth0BaseUrl: fakeUrl,
        googleRevokeUrl: `${fakeUrl}/revoke`,
      },
    });
  });

  afterEach(async () => {
    await app.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  function find(path: string): RecordedRequest[] {
    return requests.filter((request) => request.path === path);
  }

  async function loginAndStartConnect(): Promise<{ cookies: Record<string, string>; connectState: string }> {
    const login = await app.inject({ url: "/auth/login" });
    const cookies = Object.fromEntries(login.cookies.map((item) => [item.name, item.value]));
    const authorize = new URL(login.headers.location as string);
    expect(authorize.searchParams.get("redirect_uri")).toBe("http://localhost:8080/auth/callback");
    expect(authorize.searchParams.get("audience")).toBe(`https://${DOMAIN}/me/`);
    nonce = authorize.searchParams.get("nonce") ?? "";

    const callback = await app.inject({
      url: "/auth/callback",
      query: { code: "code", state: authorize.searchParams.get("state") ?? "" },
      cookies,
    });
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe(`https://${DOMAIN}/connected-accounts/connect?ticket=ticket`);

    const start = find("/me/v1/connected-accounts/connect")[0];
    expect(start.body.redirect_uri).toBe("http://localhost:8080/connect/callback");
    return { cookies, connectState: String(start.body.state) };
  }

  it("connects a mailbox, runs the backfill, then disconnects", async () => {
    const { cookies, connectState } = await loginAndStartConnect();
    const connected = await app.inject({
      url: "/connect/callback",
      query: { connect_code: "connect_code", state: connectState },
      cookies,
    });
    expect(connected.statusCode).toBe(302);
    expect(connected.headers.location).toBe("/");
    expect(find("/me/v1/connected-accounts/complete")[0].body).toEqual({
      connect_code: "connect_code",
      auth_session: "auth_session",
      redirect_uri: "http://localhost:8080/connect/callback",
    });

    const exchanges = find("/oauth/token").filter((request) => request.body.subject_token);
    expect(exchanges).toHaveLength(2);
    expect(exchanges.every((request) => !("login_hint" in request.body))).toBe(true);

    const { rows } = await db.pool.query("SELECT * FROM mailbox_connection");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      auth0_user_id: "auth0|1",
      email: "mailbox@example.com",
      connected_account_id: "cac_1",
      status: "active",
    });
    expect(cipher.decrypt(rows[0].refresh_token_cipher, rows[0].id)).toBe("auth0_refresh");
    const runs = await db.pool.query("SELECT trigger, status, inserted FROM scan_run");
    expect(runs.rows).toEqual([{ trigger: "backfill", status: "succeeded", inserted: 1 }]);

    const disconnected = await app.inject({
      method: "POST",
      url: `/api/connections/${rows[0].id}/disconnect`,
      cookies,
    });
    expect(disconnected.json()).toEqual({ disconnected: true });
    expect(find("/revoke")[0].body.token).toBe("google_token");
    expect(find("/me/v1/connected-accounts/accounts/cac_1")[0].method).toBe("DELETE");
  });

  it("does not scan when Auth0 returns a token for another mailbox", async () => {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO mailbox_connection (id, auth0_user_id, email, status, refresh_token_cipher)
       VALUES ($1, 'auth0|1', 'mailbox@example.com', 'active', $2)`,
      [id, cipher.encrypt("auth0_refresh", id)],
    );
    mailbox = "other@example.com";

    expect(await scanner.scan(id, "poll")).toMatchObject({ code: "mailbox_mismatch" });
    expect(find("/gmail/v1/users/me/messages")).toHaveLength(0);
  });

  it("does not save a connection without Gmail read access", async () => {
    grantedScopes = ["openid"];
    const { cookies, connectState } = await loginAndStartConnect();
    const response = await app.inject({
      url: "/connect/callback",
      query: { connect_code: "connect_code", state: connectState },
      cookies,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("missing_gmail_readonly_scope");
    expect((await db.pool.query("SELECT 1 FROM mailbox_connection")).rowCount).toBe(0);
  });

  it("reports when the user declines access", async () => {
    const { cookies, connectState } = await loginAndStartConnect();
    const response = await app.inject({
      url: "/connect/callback",
      query: { error: "access_denied", state: connectState },
      cookies,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("access_denied");
  });
});
