import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AppError, type TokenCipher } from "../types.ts";

const VERSION = 1;
const IV_SIZE = 12;
const TAG_SIZE = 16;

export class AesGcmTokenCipher implements TokenCipher {
  private readonly key: Buffer;

  constructor(keyBase64: string) {
    this.key = Buffer.from(keyBase64, "base64");
    if (this.key.length !== 32) {
      throw new AppError(500, "invalid_cipher_key", "TOKEN_ENCRYPTION_KEY must decode to 32 bytes");
    }
  }

  encrypt(plaintext: string, connectionId: string): Buffer {
    const iv = randomBytes(IV_SIZE);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(connectionId, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([VERSION]), iv, ciphertext, tag]);
  }

  decrypt(value: Buffer, connectionId: string): string {
    if (value.length < 1 + IV_SIZE + TAG_SIZE) {
      throw new AppError(500, "invalid_ciphertext");
    }
    const version = value[0];
    if (version !== VERSION) {
      throw new AppError(500, "unsupported_cipher_version");
    }
    const iv = value.subarray(1, 1 + IV_SIZE);
    const cipherPlusTag = value.subarray(1 + IV_SIZE);
    const tag = cipherPlusTag.subarray(cipherPlusTag.length - TAG_SIZE);
    const ciphertext = cipherPlusTag.subarray(0, cipherPlusTag.length - TAG_SIZE);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAAD(Buffer.from(connectionId, "utf8"));
    decipher.setAuthTag(tag);
    try {
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString("utf8");
    } catch {
      throw new AppError(500, "decrypt_failed");
    }
  }
}
