import { GmailHttpError, TokenProviderError, type GmailClient, type GoogleTokenProvider, type GoogleTokenProviderWithRejectionReason, type MailboxConnection, type MessagePage, type MessageQuery } from "../types.ts";

export interface RetryDeps {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}

function jitteredMs(baseMs: number): number {
  return baseMs + Math.floor(Math.random() * 200);
}

function isRateLimited(error: GmailHttpError): boolean {
  return error.safeCode === "gmail_rate_limited";
}

function isTemporary(error: GmailHttpError): boolean {
  return error.status >= 500 || isRateLimited(error);
}

export async function listWithRetry(
  deps: RetryDeps,
  input: {
    gmailClient: GmailClient;
    tokenProvider: GoogleTokenProvider;
    connection: MailboxConnection;
    query: MessageQuery;
    pageToken?: string;
  },
): Promise<MessagePage> {
  let unauthorizedRetries = 0;
  let temporaryRetries = 0;

  for (;;) {
    let tokenValue = "";
    try {
      const token = await input.tokenProvider.tokenFor(input.connection);
      tokenValue = token.value;
      return await input.gmailClient.listMessages(tokenValue, input.query, input.pageToken);
    } catch (error) {
      if (error instanceof TokenProviderError) {
        throw error;
      }
      if (!(error instanceof GmailHttpError)) {
        throw new Error("gmail_unknown");
      }

      if (error.status === 401) {
        input.tokenProvider.invalidate(input.connection.id);
        (input.tokenProvider as GoogleTokenProviderWithRejectionReason).markRejectedByGmail?.(input.connection.id);
        unauthorizedRetries += 1;
        if (unauthorizedRetries > 1) {
          throw new GmailHttpError(401, "gmail_unauthorized");
        }
        continue;
      }

      if (error.safeCode === "gmail_insufficient_scope") {
        throw error;
      }

      if (isTemporary(error)) {
        temporaryRetries += 1;
        if (temporaryRetries > 5) {
          throw error;
        }
        const retryAfterMs = error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : undefined;
        const backoffMs = retryAfterMs ?? jitteredMs(250 * 2 ** (temporaryRetries - 1));
        await deps.sleep(backoffMs);
        continue;
      }

      throw error;
    }
  }
}
