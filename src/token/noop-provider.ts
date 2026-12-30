import { TokenProviderError, type GoogleAccessToken, type GoogleTokenProvider, type MailboxConnection } from "../types.ts";

export class DisabledTokenProvider implements GoogleTokenProvider {
  tokenFor(_connection: MailboxConnection): Promise<GoogleAccessToken> {
    throw new TokenProviderError("token_provider_disabled");
  }

  invalidate(_connectionId: string): void {}
}
