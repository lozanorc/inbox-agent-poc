import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError, GmailHttpError, TokenProviderError, noopLogger, type AppLogger, type GmailClient, type GoogleTokenProvider, type TokenCipher } from "../types.ts";
import { Auth0Client } from "./auth0-client.ts";
import { disconnectConnectionLocally, getConnectionById, getConnectionByUserAndEmail, upsertConnection } from "../db/repos.ts";
import { exchangeFederatedGoogleToken } from "../token/refresh-token-provider.ts";
import { Scanner } from "../scan/scanner.ts";

const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

interface ConnectRouteDeps {
  app: FastifyInstance;
  pool: import("pg").Pool;
  auth0Client: Auth0Client;
  gmailClient: GmailClient;
  scanner: Scanner;
  tokenProvider: GoogleTokenProvider;
  tokenCipher: TokenCipher;
  config: {
    auth0Domain: string;
    auth0ClientId: string;
    auth0ClientSecret: string;
    auth0Connection: string;
    authDisabled: boolean;
    appBaseUrl: string;
    auth0BaseUrl?: string;
    googleRevokeUrl?: string;
  };
  logger?: AppLogger;
}

interface ConnectSessionData {
  loginState?: string;
  loginNonce?: string;
  connectState?: string;
  authSession?: string;
  myAccountAccessToken?: string;
  auth0RefreshToken?: string;
  auth0UserId?: string;
}

function sessionData(request: FastifyRequest): ConnectSessionData {
  return (request.session as unknown as { data?: ConnectSessionData }).data ?? ((request.session as unknown as { data: ConnectSessionData }).data = {});
}

function ensureAuthEnabled(config: { authDisabled: boolean }): void {
  if (config.authDisabled) {
    throw new AppError(400, "auth_disabled");
  }
}

function ensureNoAuth0Error(error: string | undefined): void {
  if (error) {
    throw new AppError(400, error === "access_denied" ? "access_denied" : "auth0_authorization_failed");
  }
}

export function ensureState(expected: string | undefined, actual: string | undefined, code: string): void {
  if (!expected || !actual || expected !== actual) {
    throw new AppError(400, code);
  }
}

export function requireScope(scopes: string[], scope: string): void {
  if (!scopes.includes(scope)) {
    throw new AppError(400, "missing_gmail_readonly_scope");
  }
}

async function readMailboxProfile(deps: ConnectRouteDeps, refreshToken: string): Promise<{ emailAddress: string }> {
  const logger = deps.logger ?? noopLogger;
  logger.info({ reason: "connect" }, "google_token_requested");
  try {
    const googleToken = await exchangeFederatedGoogleToken({
      auth0Domain: deps.config.auth0Domain,
      clientId: deps.config.auth0ClientId,
      clientSecret: deps.config.auth0ClientSecret,
      connection: deps.config.auth0Connection,
      refreshToken,
      baseUrl: deps.config.auth0BaseUrl,
    });
    const profile = await deps.gmailClient.getProfile(googleToken.value);
    logger.info(
      {
        expiresInSeconds: Math.max(0, Math.floor((googleToken.expiresAt.getTime() - Date.now()) / 1000)),
      },
      "google_token_received",
    );
    return profile;
  } catch (error) {
    const code = error instanceof TokenProviderError
      ? error.code
      : error instanceof GmailHttpError
        ? error.safeCode
        : "token_exchange_failed";
    logger.warn({ code }, "google_token_failed");
    if (error instanceof TokenProviderError) {
      throw new AppError(502, error.code);
    }
    if (error instanceof GmailHttpError) {
      throw new AppError(502, error.safeCode);
    }
    throw error;
  }
}

export function registerConnectRoutes(deps: ConnectRouteDeps): void {
  const { app } = deps;
  const loginRedirectUri = new URL("/auth/callback", deps.config.appBaseUrl).toString();
  const connectRedirectUri = new URL("/connect/callback", deps.config.appBaseUrl).toString();

  app.get("/auth/login", async (request, reply) => {
    ensureAuthEnabled(deps.config);
    const state = randomBytes(16).toString("hex");
    const nonce = randomBytes(16).toString("hex");
    const session = sessionData(request);
    session.loginState = state;
    session.loginNonce = nonce;

    const authorizeUrl = deps.auth0Client.buildAuthorizeUrl({ state, nonce, redirectUri: loginRedirectUri });
    return reply.redirect(authorizeUrl);
  });

  app.get("/auth/callback", async (request, reply) => {
    ensureAuthEnabled(deps.config);
    const query = request.query as { code?: string; state?: string; error?: string };
    const session = sessionData(request);
    ensureState(session.loginState, query.state, "invalid_state");
    ensureNoAuth0Error(query.error);
    if (!query.code) {
      throw new AppError(400, "missing_code");
    }

    const tokenResponse = await deps.auth0Client.exchangeAuthorizationCode({
      code: query.code,
      redirectUri: loginRedirectUri,
      nonce: session.loginNonce ?? "",
    });

    const connectState = randomBytes(16).toString("hex");
    const start = await deps.auth0Client.startConnect({
      myAccountAccessToken: tokenResponse.myAccountAccessToken,
      redirectUri: connectRedirectUri,
      state: connectState,
    });

    session.connectState = connectState;
    session.authSession = start.authSession;
    session.myAccountAccessToken = tokenResponse.myAccountAccessToken;
    session.auth0RefreshToken = tokenResponse.refreshToken;
    session.auth0UserId = tokenResponse.auth0UserId;
    session.loginState = undefined;
    session.loginNonce = undefined;

    const redirectTo = new URL(start.connectUri);
    redirectTo.searchParams.set("ticket", start.ticket);
    return reply.redirect(redirectTo.toString());
  });

  app.get("/connect/callback", async (request, reply) => {
    ensureAuthEnabled(deps.config);
    const query = request.query as { state?: string; connect_code?: string; error?: string };
    const session = sessionData(request);
    ensureState(session.connectState, query.state, "invalid_connect_state");
    ensureNoAuth0Error(query.error);
    if (!query.connect_code) {
      throw new AppError(400, "missing_connect_code");
    }
    if (!session.myAccountAccessToken || !session.authSession || !session.auth0RefreshToken || !session.auth0UserId) {
      throw new AppError(400, "connect_session_missing");
    }

    const completed = await deps.auth0Client.completeConnect({
      myAccountAccessToken: session.myAccountAccessToken,
      connectCode: query.connect_code,
      authSession: session.authSession,
      redirectUri: connectRedirectUri,
    });
    requireScope(completed.scopes, GMAIL_READONLY_SCOPE);

    const profile = await readMailboxProfile(deps, session.auth0RefreshToken);

    const newId = randomUUID();
    await upsertConnection(deps.pool, {
      id: newId,
      auth0UserId: session.auth0UserId,
      email: profile.emailAddress,
      connectedAccountId: completed.connectedAccountId,
      status: "active",
      refreshTokenCipher: deps.tokenCipher.encrypt(session.auth0RefreshToken, newId),
    });
    const saved = await getConnectionByUserAndEmail(deps.pool, session.auth0UserId, profile.emailAddress);
    if (!saved) {
      throw new AppError(500, "connection_save_failed");
    }
    if (saved.id !== newId) {
      const encrypted = deps.tokenCipher.encrypt(session.auth0RefreshToken, saved.id);
      await upsertConnection(deps.pool, {
        id: saved.id,
        auth0UserId: session.auth0UserId,
        email: profile.emailAddress,
        connectedAccountId: completed.connectedAccountId,
        status: "active",
        refreshTokenCipher: encrypted,
      });
    }

    session.connectState = undefined;
    session.authSession = undefined;
    session.auth0RefreshToken = undefined;

    await deps.scanner.scan(saved.id, "backfill");
    return reply.redirect("/");
  });

  app.post<{ Params: { id: string } }>("/api/connections/:id/disconnect", async (request) => {
    ensureAuthEnabled(deps.config);
    const connection = await getConnectionById(deps.pool, request.params.id);
    if (!connection) {
      throw new AppError(404, "not_found");
    }

    const session = sessionData(request);
    const result: { disconnected: boolean; failedStep?: "google_revoke" | "auth0_delete" } = { disconnected: false };
    try {
      const googleToken = await deps.tokenProvider.tokenFor(connection);
      const revokeResp = await fetch(deps.config.googleRevokeUrl ?? "https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ token: googleToken.value }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!revokeResp.ok) {
        result.failedStep = "google_revoke";
      }
    } catch {
      result.failedStep = "google_revoke";
    }

    if (!result.failedStep && connection.connectedAccountId) {
      if (!session.myAccountAccessToken) {
        result.failedStep = "auth0_delete";
      } else {
        try {
          await deps.auth0Client.deleteConnectedAccount(session.myAccountAccessToken, connection.connectedAccountId);
        } catch {
          result.failedStep = "auth0_delete";
        }
      }
    }

    deps.tokenProvider.invalidate(connection.id);
    await disconnectConnectionLocally(deps.pool, connection.id);
    result.disconnected = true;
    return result;
  });
}
