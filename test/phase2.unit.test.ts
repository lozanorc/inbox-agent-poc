import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { AesGcmTokenCipher } from "../src/token/cipher.ts";
import { mapAuth0ErrorCode } from "../src/connect/auth0-client.ts";
import { ensureState, requireScope } from "../src/connect/routes.ts";
import { AppError } from "../src/types.ts";

describe("phase2 unit checks", () => {
  it("encrypts and decrypts with connection-bound AAD", () => {
    const key = randomBytes(32).toString("base64");
    const cipher = new AesGcmTokenCipher(key);
    const encrypted = cipher.encrypt("rt_123", "conn-1");
    expect(cipher.decrypt(encrypted, "conn-1")).toBe("rt_123");
    expect(() => cipher.decrypt(encrypted, "conn-2")).toThrowError(AppError);
  });

  it("validates state and scope checks", () => {
    expect(() => ensureState("a", "b", "invalid_state")).toThrowError(AppError);
    expect(() => requireScope(["openid"], "gmail.readonly")).toThrowError(AppError);
  });

  it("maps auth0 token errors to safe codes", () => {
    expect(mapAuth0ErrorCode("invalid_grant")).toBe("invalid_grant");
    expect(mapAuth0ErrorCode("invalid_request")).toBe("invalid_request");
    expect(mapAuth0ErrorCode(undefined)).toBe("auth0_token_exchange_failed");
    expect(mapAuth0ErrorCode("access_denied")).toBe("auth0_token_exchange_failed");
  });
});
