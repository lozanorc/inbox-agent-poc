import { z } from "zod";

export interface AppConfig {
  auth0Domain?: string;
  auth0ClientId?: string;
  auth0ClientSecret?: string;
  auth0Connection: string;
  tokenEncryptionKey?: string;
  databaseUrl: string;
  tokenMode: "refresh-token" | "privileged-worker";
  scanEnabled: boolean;
  scanIntervalMinutes: number;
  authDisabled: boolean;
}

const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const baseSchema = z.object({
  AUTH0_DOMAIN: z.string().trim().optional(),
  AUTH0_CLIENT_ID: z.string().trim().optional(),
  AUTH0_CLIENT_SECRET: z.string().trim().optional(),
  AUTH0_CONNECTION: z.string().trim().default("google-inbox-readonly"),
  TOKEN_ENCRYPTION_KEY: z.string().trim().optional(),
  DATABASE_URL: z
    .string()
    .trim()
    .default("postgres://gmail_poc:gmail_poc@localhost:5432/gmail_poc"),
  TOKEN_MODE: z.enum(["refresh-token", "privileged-worker"]).default("refresh-token"),
  SCAN_ENABLED: z
    .string()
    .trim()
    .default("false")
    .transform((value) => value === "true"),
  SCAN_INTERVAL_MINUTES: z.coerce.number().int().min(1).default(5),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = baseSchema.safeParse(env);
  if (!parsed.success) {
    const names = parsed.error.issues.map((issue) => issue.path.join(".")).join(", ");
    throw new Error(`Invalid configuration variables: ${names}`);
  }

  const cfg = parsed.data;
  const authVars = [
    cfg.AUTH0_DOMAIN,
    cfg.AUTH0_CLIENT_ID,
    cfg.AUTH0_CLIENT_SECRET,
    cfg.TOKEN_ENCRYPTION_KEY,
  ];
  const setCount = authVars.filter((value) => value && value.length > 0).length;
  const authDisabled = setCount === 0;
  const authPartiallyConfigured = setCount > 0 && setCount < authVars.length;
  if (authPartiallyConfigured) {
    throw new Error(
      "Invalid configuration variables: AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY",
    );
  }

  if (cfg.AUTH0_DOMAIN && !HOSTNAME.test(cfg.AUTH0_DOMAIN)) {
    throw new Error("Invalid configuration variables: AUTH0_DOMAIN (use only the host name, without https:// or slashes)");
  }

  return {
    auth0Domain: cfg.AUTH0_DOMAIN,
    auth0ClientId: cfg.AUTH0_CLIENT_ID,
    auth0ClientSecret: cfg.AUTH0_CLIENT_SECRET,
    auth0Connection: cfg.AUTH0_CONNECTION,
    tokenEncryptionKey: cfg.TOKEN_ENCRYPTION_KEY,
    databaseUrl: cfg.DATABASE_URL,
    tokenMode: cfg.TOKEN_MODE,
    scanEnabled: cfg.SCAN_ENABLED && !authDisabled,
    scanIntervalMinutes: cfg.SCAN_INTERVAL_MINUTES,
    authDisabled,
  };
}
