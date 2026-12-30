import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { AppError } from "../types.ts";

const oauthTokenSchema = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
});

const connectStartSchema = z.object({
  auth_session: z.string().min(1),
  connect_uri: z.url(),
  connect_params: z.object({ ticket: z.string().min(1) }),
});

const connectCompleteSchema = z.object({
  id: z.string().min(1),
  scopes: z.array(z.string()),
});

export interface Auth0ClientDeps {
  domain: string;
  clientId: string;
  clientSecret: string;
  connection: string;
  baseUrl?: string;
}

export class Auth0Client {
  private readonly deps: Auth0ClientDeps;
  private readonly issuer: string;
  private readonly baseUrl: string;

  constructor(deps: Auth0ClientDeps) {
    this.deps = deps;
    this.issuer = `https://${deps.domain}/`;
    this.baseUrl = deps.baseUrl ?? `https://${deps.domain}`;
  }

  private async request(path: string, init: RequestInit): Promise<{ response: Response; body: unknown }> {
    try {
      const response = await fetch(`${this.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
      const text = await response.text();
      return { response, body: parseJson(text) };
    } catch {
      throw new AppError(502, "auth0_unreachable");
    }
  }

  buildAuthorizeUrl(params: {
    state: string;
    nonce: string;
    redirectUri: string;
  }): string {
    const url = new URL("/authorize", this.baseUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.deps.clientId);
    url.searchParams.set("redirect_uri", params.redirectUri);
    url.searchParams.set("audience", `https://${this.deps.domain}/me/`);
    url.searchParams.set(
      "scope",
      "openid profile offline_access create:me:connected_accounts read:me:connected_accounts delete:me:connected_accounts",
    );
    url.searchParams.set("state", params.state);
    url.searchParams.set("nonce", params.nonce);
    return url.toString();
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    redirectUri: string;
    nonce: string;
  }): Promise<{
    myAccountAccessToken: string;
    refreshToken: string;
    auth0UserId: string;
  }> {
    const { response, body } = await this.request("/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: input.code,
        client_id: this.deps.clientId,
        client_secret: this.deps.clientSecret,
        redirect_uri: input.redirectUri,
      }),
    });
    if (!response.ok) {
      throw new AppError(502, mapAuth0ErrorCode((body as { error?: string } | null)?.error));
    }
    const tokens = parseBody(oauthTokenSchema, body);
    if (!tokens.refresh_token) {
      throw new AppError(502, "auth0_refresh_token_missing");
    }

    const jwks = createRemoteJWKSet(new URL("/.well-known/jwks.json", this.baseUrl));
    const verified = await jwtVerify(tokens.id_token, jwks, {
      issuer: this.issuer,
      audience: this.deps.clientId,
      requiredClaims: ["sub", "exp"],
    }).catch(() => {
      throw new AppError(502, "invalid_id_token");
    });
    if (verified.payload.nonce !== input.nonce) {
      throw new AppError(400, "invalid_nonce");
    }
    return {
      myAccountAccessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      auth0UserId: String(verified.payload.sub),
    };
  }

  async startConnect(input: {
    myAccountAccessToken: string;
    redirectUri: string;
    state: string;
  }): Promise<{ authSession: string; connectUri: string; ticket: string }> {
    const { response, body } = await this.request("/me/v1/connected-accounts/connect", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.myAccountAccessToken}`,
      },
      body: JSON.stringify({
        connection: this.deps.connection,
        redirect_uri: input.redirectUri,
        state: input.state,
      }),
    });
    if (!response.ok) {
      throw new AppError(502, "auth0_connect_start_failed", `Auth0 returned status ${response.status}`);
    }
    const started = parseBody(connectStartSchema, body);
    return {
      authSession: started.auth_session,
      connectUri: started.connect_uri,
      ticket: started.connect_params.ticket,
    };
  }

  async completeConnect(input: {
    myAccountAccessToken: string;
    connectCode: string;
    authSession: string;
    redirectUri: string;
  }): Promise<{ scopes: string[]; connectedAccountId: string }> {
    const { response, body } = await this.request("/me/v1/connected-accounts/complete", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.myAccountAccessToken}`,
      },
      body: JSON.stringify({
        connect_code: input.connectCode,
        auth_session: input.authSession,
        redirect_uri: input.redirectUri,
      }),
    });
    if (!response.ok) {
      throw new AppError(502, "auth0_connect_complete_failed", `Auth0 returned status ${response.status}`);
    }
    const completed = parseBody(connectCompleteSchema, body);
    return { scopes: completed.scopes, connectedAccountId: completed.id };
  }

  async deleteConnectedAccount(myAccountAccessToken: string, connectedAccountId: string): Promise<void> {
    const { response } = await this.request(`/me/v1/connected-accounts/accounts/${encodeURIComponent(connectedAccountId)}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${myAccountAccessToken}`,
      },
    });
    if (!response.ok) {
      throw new AppError(502, "auth0_disconnect_delete_failed");
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(502, "auth0_invalid_response");
  }
  return parsed.data;
}

export function mapAuth0ErrorCode(error: string | undefined): string {
  if (!error) {
    return "auth0_token_exchange_failed";
  }
  if (error === "invalid_grant") {
    return "invalid_grant";
  }
  if (error === "invalid_request") {
    return "invalid_request";
  }
  return "auth0_token_exchange_failed";
}
