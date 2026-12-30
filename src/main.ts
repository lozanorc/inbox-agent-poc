import Fastify from "fastify";
import cookie from "@fastify/cookie";
import session from "@fastify/session";
import { randomBytes } from "node:crypto";
import { loadConfig } from "./config.ts";
import { createPool } from "./db/pool.ts";
import { markInterruptedRuns } from "./db/repos.ts";
import { HttpGmailClient } from "./gmail/client.ts";
import { Scanner } from "./scan/scanner.ts";
import { ScanScheduler } from "./scan/scheduler.ts";
import { DisabledTokenProvider } from "./token/noop-provider.ts";
import { AesGcmTokenCipher } from "./token/cipher.ts";
import { RefreshTokenGoogleTokenProvider } from "./token/refresh-token-provider.ts";
import { AppError, type GoogleTokenProvider } from "./types.ts";
import { Auth0Client } from "./connect/auth0-client.ts";
import { registerConnectRoutes } from "./connect/routes.ts";

const PORT = 8080;
const APP_BASE_URL = `http://localhost:${PORT}`;

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function requireString(value: string | undefined, name: string): string {
  if (!value) {
    throw new AppError(500, "missing_config", `${name} is missing`);
  }
  return value;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await markInterruptedRuns(pool);

  const app = Fastify({ disableRequestLogging: true, logger: true });
  await app.register(cookie);
  await app.register(session, {
    secret: randomBytes(32).toString("hex"),
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: false,
    },
  });

  const gmailClient = new HttpGmailClient();
  const logger = {
    info: (fields: Record<string, unknown>, event: string) => app.log.info(fields, event),
    warn: (fields: Record<string, unknown>, event: string) => app.log.warn(fields, event),
  };
  const tokenProvider: GoogleTokenProvider = config.authDisabled
    ? new DisabledTokenProvider()
    : new RefreshTokenGoogleTokenProvider({
      auth0Domain: requireString(config.auth0Domain, "AUTH0_DOMAIN"),
      clientId: requireString(config.auth0ClientId, "AUTH0_CLIENT_ID"),
      clientSecret: requireString(config.auth0ClientSecret, "AUTH0_CLIENT_SECRET"),
      connection: config.auth0Connection,
      cipher: new AesGcmTokenCipher(requireString(config.tokenEncryptionKey, "TOKEN_ENCRYPTION_KEY")),
      gmailClient,
      logger,
    });

  const scanner = new Scanner({
    pool,
    gmailClient,
    tokenProvider,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    logger,
  });
  const scheduler = new ScanScheduler({
    pool,
    scanner,
    intervalMinutes: config.scanIntervalMinutes,
    logger,
  });
  if (config.scanEnabled) {
    scheduler.start();
  }

  app.get("/", async (_request, reply) => {
    reply.type("text/html; charset=utf-8");
    const result = await pool.query(
      `SELECT c.id, c.email, c.status, c.watermark, r.started_at AS last_scan_at, r.status AS last_scan_status,
         r.error_code AS last_scan_error
       FROM mailbox_connection c
       LEFT JOIN LATERAL (
         SELECT started_at, status, error_code
         FROM scan_run
         WHERE connection_id = c.id
         ORDER BY started_at DESC
         LIMIT 1
       ) r ON true
       ORDER BY c.created_at DESC`,
    );
    if (config.authDisabled) {
      return `<!doctype html><html><body>
      <h1>gmail-inbox-poc</h1>
      <p>Auth-related configuration is missing. Connecting/scanning that needs credentials is disabled.</p>
      <ul>${result.rows.map((row) => `<li>${escapeHtml(row.email)} - ${escapeHtml(row.status)}</li>`).join("")}</ul>
      </body></html>`;
    }
    return `<!doctype html><html><body>
      <h1>gmail-inbox-poc</h1>
      <p><a href="/auth/login">Connect mailbox</a></p>
      <ul>${result.rows.map((row) => {
        const lastScan = row.last_scan_at
          ? `${row.last_scan_at.toISOString()} (${row.last_scan_error ?? row.last_scan_status})`
          : "never";
        return `<li>${escapeHtml(row.email)} - ${escapeHtml(row.status)} - last scan: ${escapeHtml(lastScan)}</li>`;
      }).join("")}</ul>
      </body></html>`;
  });

  app.get("/api/connections", async () => {
    const result = await pool.query(
      `SELECT id, email, status, watermark, updated_at
       FROM mailbox_connection
       ORDER BY created_at DESC`,
    );
    return result.rows;
  });

  app.post<{ Params: { id: string } }>("/api/connections/:id/scan", async (request) => {
    const run = await scanner.scan(request.params.id, "manual");
    return run;
  });

  if (!config.authDisabled) {
    const auth0Client = new Auth0Client({
      domain: requireString(config.auth0Domain, "AUTH0_DOMAIN"),
      clientId: requireString(config.auth0ClientId, "AUTH0_CLIENT_ID"),
      clientSecret: requireString(config.auth0ClientSecret, "AUTH0_CLIENT_SECRET"),
      connection: config.auth0Connection,
    });
    registerConnectRoutes({
      app,
      pool,
      auth0Client,
      gmailClient,
      scanner,
      tokenProvider,
      tokenCipher: new AesGcmTokenCipher(requireString(config.tokenEncryptionKey, "TOKEN_ENCRYPTION_KEY")),
      logger,
      config: {
        auth0Domain: requireString(config.auth0Domain, "AUTH0_DOMAIN"),
        auth0ClientId: requireString(config.auth0ClientId, "AUTH0_CLIENT_ID"),
        auth0ClientSecret: requireString(config.auth0ClientSecret, "AUTH0_CLIENT_SECRET"),
        auth0Connection: config.auth0Connection,
        authDisabled: config.authDisabled,
        appBaseUrl: APP_BASE_URL,
      },
    });
  }

  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ code: error.code, message: error.message });
    }
    return reply.status(500).send({ code: "internal_error", message: "Internal error" });
  });

  let stopping = false;
  const stop = async () => {
    if (stopping) {
      return;
    }
    stopping = true;
    await scheduler.stop();
    await app.close();
    await pool.end();
  };

  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());

  await app.listen({ host: "127.0.0.1", port: PORT });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "startup_failed");
  process.exitCode = 1;
});
