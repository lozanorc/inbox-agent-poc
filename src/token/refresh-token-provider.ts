import { z } from "zod";
import { TokenProviderError, noopLogger, type AppLogger, type GmailClient, type GoogleAccessToken, type GoogleTokenProviderWithRejectionReason, type MailboxConnection, type TokenCipher } from "../types.ts";

const exchangeSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
});

export interface RefreshTokenProviderDeps {
  auth0Domain: string;
  clientId: string;
  clientSecret: string;
  connection: string;
  cipher: TokenCipher;
  gmailClient: Pick<GmailClient, "getProfile">;
  baseUrl?: string;
  now?: () => Date;
  logger?: AppLogger;
}

export class RefreshTokenGoogleTokenProvider implements GoogleTokenProviderWithRejectionReason {
  private readonly cache = new Map<string, GoogleAccessToken>();
  private readonly rejectedByGmail = new Set<string>();
  private readonly deps: RefreshTokenProviderDeps;

  constructor(deps: RefreshTokenProviderDeps) {
    this.deps = deps;
  }

  invalidate(connectionId: string): void {
    this.cache.delete(connectionId);
    this.rejectedByGmail.delete(connectionId);
  }

  markRejectedByGmail(connectionId: string): void {
    this.rejectedByGmail.add(connectionId);
  }

  async tokenFor(connection: MailboxConnection): Promise<GoogleAccessToken> {
    const logger = this.deps.logger ?? noopLogger;
    const now = this.deps.now?.() ?? new Date();
    const cached = this.cache.get(connection.id);
    const nowMs = now.getTime();
    if (cached && cached.expiresAt.getTime() - 60_000 > nowMs) {
      return cached;
    }
    let reason: "not_cached" | "expiring" | "rejected_by_gmail" = "not_cached";
    if (this.rejectedByGmail.has(connection.id)) {
      reason = "rejected_by_gmail";
      this.rejectedByGmail.delete(connection.id);
    } else if (cached) {
      reason = "expiring";
    }
    logger.info({ connectionId: connection.id, reason }, "google_token_requested");
    if (!connection.refreshTokenCipher) {
      logger.warn({ connectionId: connection.id, code: "missing_refresh_token" }, "google_token_failed");
      throw new TokenProviderError("missing_refresh_token");
    }
    try {
      const refreshToken = this.deps.cipher.decrypt(connection.refreshTokenCipher, connection.id);
      const token = await exchangeFederatedGoogleToken({
        auth0Domain: this.deps.auth0Domain,
        clientId: this.deps.clientId,
        clientSecret: this.deps.clientSecret,
        connection: this.deps.connection,
        refreshToken,
        baseUrl: this.deps.baseUrl,
        now: this.deps.now,
      });
      // Auth0 rejects the mailbox address as login_hint for this connection, so it chooses the account.
      // Confirm it chose this mailbox before the token is used to scan or revoke.
      const profile = await this.deps.gmailClient.getProfile(token.value);
      if (profile.emailAddress.toLowerCase() !== connection.email.toLowerCase()) {
        throw new TokenProviderError("mailbox_mismatch");
      }
      this.cache.set(connection.id, token);
      logger.info(
        {
          connectionId: connection.id,
          expiresInSeconds: Math.max(0, Math.floor((token.expiresAt.getTime() - nowMs) / 1000)),
        },
        "google_token_received",
      );
      return token;
    } catch (error) {
      const code = error instanceof TokenProviderError ? error.code : "token_exchange_failed";
      logger.warn({ connectionId: connection.id, code }, "google_token_failed");
      throw error;
    }
  }
}

export async function exchangeFederatedGoogleToken(input: {
  auth0Domain: string;
  clientId: string;
  clientSecret: string;
  connection: string;
  refreshToken: string;
  baseUrl?: string;
  now?: () => Date;
}): Promise<GoogleAccessToken> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(`${input.baseUrl ?? `https://${input.auth0Domain}`}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "urn:auth0:params:oauth:grant-type:token-exchange:federated-connection-access-token",
        subject_token: input.refreshToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:refresh_token",
        requested_token_type: "http://auth0.com/oauth/token-type/federated-connection-access-token",
        connection: input.connection,
        client_id: input.clientId,
        client_secret: input.clientSecret,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    body = await response.json();
  } catch {
    throw new TokenProviderError("token_exchange_unavailable");
  }
  if (!response.ok) {
    throw new TokenProviderError(safeErrorCode((body as { error?: unknown } | null)?.error));
  }
  const parsed = exchangeSchema.safeParse(body);
  if (!parsed.success) {
    throw new TokenProviderError("token_exchange_invalid_response");
  }
  return {
    value: parsed.data.access_token,
    expiresAt: new Date((input.now?.() ?? new Date()).getTime() + parsed.data.expires_in * 1000),
    scopes: (parsed.data.scope ?? "").split(" ").filter(Boolean),
  };
}

function safeErrorCode(error: unknown): string {
  return typeof error === "string" && /^[a-z_]{1,80}$/.test(error) ? error : "token_exchange_failed";
}
