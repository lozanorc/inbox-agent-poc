export type ConnectionStatus = "active" | "needs_reconnect" | "disconnected";
export type ScanTrigger = "backfill" | "poll" | "sweep" | "manual";

export interface MailboxConnection {
  id: string;
  auth0UserId: string;
  email: string;
  connectedAccountId: string | null;
  status: ConnectionStatus;
  refreshTokenCipher: Buffer | null;
  watermark: Date | null;
}

export interface MessageQuery {
  afterEpochSeconds: number;
  hasAttachment: boolean;
  labelIds: string[];
}

export interface MessagePage {
  messages: Array<{ id: string; threadId: string }>;
  nextPageToken?: string;
}

export interface MailboxProfile {
  emailAddress: string;
}

export interface GoogleAccessToken {
  value: string;
  expiresAt: Date;
  scopes: string[];
}

export interface GoogleTokenProvider {
  tokenFor(connection: MailboxConnection): Promise<GoogleAccessToken>;
  invalidate(connectionId: string): void;
}

export interface GoogleTokenProviderWithRejectionReason extends GoogleTokenProvider {
  markRejectedByGmail?(connectionId: string): void;
}

export interface TokenCipher {
  encrypt(plaintext: string, connectionId: string): Buffer;
  decrypt(ciphertext: Buffer, connectionId: string): string;
}

export interface GmailClient {
  listMessages(
    accessToken: string,
    query: MessageQuery,
    pageToken?: string,
  ): Promise<MessagePage>;
  getProfile(accessToken: string): Promise<MailboxProfile>;
}

export class TokenProviderError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export class GmailHttpError extends Error {
  readonly status: number;
  readonly safeCode: string;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    safeCode: string,
    retryAfterSeconds?: number,
  ) {
    super(safeCode);
    this.status = status;
    this.safeCode = safeCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message?: string) {
    super(message ?? code);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AppLogger {
  info(fields: Record<string, unknown>, event: string): void;
  warn(fields: Record<string, unknown>, event: string): void;
}

export const noopLogger: AppLogger = {
  info: () => {},
  warn: () => {},
};
