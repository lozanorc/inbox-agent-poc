import { z } from "zod";
import { GmailHttpError, type GmailClient, type MailboxProfile, type MessagePage, type MessageQuery } from "../types.ts";

const messagePageSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1), threadId: z.string().min(1) })).default([]),
  nextPageToken: z.string().min(1).optional(),
});

const profileSchema = z.object({ emailAddress: z.string().min(1) });

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const asInt = Number.parseInt(value, 10);
  if (Number.isFinite(asInt) && asInt >= 0) {
    return asInt;
  }
  return undefined;
}

function encodeQuery(query: MessageQuery): string {
  const terms = [`after:${query.afterEpochSeconds}`];
  if (query.hasAttachment) {
    terms.push("has:attachment");
  }
  return terms.join(" ");
}

function safeReason(status: number, data: unknown): string {
  if (status === 401) {
    return "gmail_unauthorized";
  }
  if (status === 429) {
    return "gmail_rate_limited";
  }
  if (status >= 500) {
    return "gmail_upstream_error";
  }
  if (status === 403) {
    const reason = (data as { error?: { errors?: Array<{ reason?: string }> } })?.error?.errors?.[0]?.reason;
    if (reason === "insufficientPermissions") {
      return "gmail_insufficient_scope";
    }
    if (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded") {
      return "gmail_rate_limited";
    }
  }
  if (status >= 400 && status < 500) {
    return "gmail_bad_request";
  }
  return "gmail_unknown";
}

export class HttpGmailClient implements GmailClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl = "https://gmail.googleapis.com", timeoutMs = 10_000) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async listMessages(accessToken: string, query: MessageQuery, pageToken?: string): Promise<MessagePage> {
    const url = new URL("/gmail/v1/users/me/messages", this.baseUrl);
    url.searchParams.set("q", encodeQuery(query));
    for (const labelId of query.labelIds) {
      url.searchParams.append("labelIds", labelId);
    }
    url.searchParams.set("maxResults", "500");
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }

    return this.get(url, accessToken, messagePageSchema);
  }

  async getProfile(accessToken: string): Promise<MailboxProfile> {
    return this.get(new URL("/gmail/v1/users/me/profile", this.baseUrl), accessToken, profileSchema);
  }

  private async get<T>(url: URL, accessToken: string, schema: z.ZodType<T>): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch {
      throw new GmailHttpError(599, "gmail_timeout");
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      throw new GmailHttpError(
        response.status,
        safeReason(response.status, body),
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }
    // An unreadable page must fail the scan: treating it as empty would advance the watermark past unseen mail.
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new GmailHttpError(502, "gmail_invalid_response");
    }
    return parsed.data;
  }
}
