import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Database } from "../../db/src/db.js";
import type { AuthContext } from "./auth.js";

const SESSION_COOKIE = "kasitek_ui_session";
const ALGORITHM = "aes-256-gcm";

export interface UiSessionOptions {
  secret: string;
  ttlSeconds: number;
}

export interface UiSessionRecord {
  id: string;
  tenantId: string;
  principalId: string;
  role: "admin" | "user";
  csrfToken: string;
  expiresAt: Date;
  apiKey: string;
}

export function hashUiToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function deriveKey(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function encryptUiSecret(secret: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, deriveKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

export function decryptUiSecret(secret: string, value: string): string {
  const [ivValue, tagValue, encryptedValue] = value.split(".");
  if (!ivValue || !tagValue || !encryptedValue) throw new Error("invalid encrypted ui session value");
  const decipher = createDecipheriv(ALGORITHM, deriveKey(secret), Buffer.from(ivValue, "base64url"));
  decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedValue, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function safeTokenEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header?.split(";") ?? []) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

export function sessionCookieName(): string {
  return SESSION_COOKIE;
}

export function serializeSessionCookie(
  value: string,
  options: { maxAgeSeconds: number; secure: boolean },
): string {
  const parts = [
    `${SESSION_COOKIE}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/ui",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export class UiSessionService {
  constructor(
    private readonly db: Database,
    private readonly options: UiSessionOptions,
  ) {}

  async create(apiKey: string, auth: AuthContext): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + this.options.ttlSeconds * 1000);
    await this.db.query(
      `insert into ui_sessions(
         id, token_hash, tenant_id, principal_id, role, csrf_token,
         encrypted_api_key, expires_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        hashUiToken(token),
        auth.tenantId,
        auth.principalId,
        auth.role,
        csrfToken,
        encryptUiSecret(this.options.secret, apiKey),
        expiresAt,
      ],
    );
    return { token, csrfToken, expiresAt };
  }

  async verify(token: string): Promise<UiSessionRecord | undefined> {
    const row = await this.db.one<{
      id: string;
      tenant_id: string;
      principal_id: string;
      role: string;
      csrf_token: string;
      encrypted_api_key: string;
      expires_at: Date;
    }>(
      `select id, tenant_id, principal_id, role, csrf_token,
              encrypted_api_key, expires_at
       from ui_sessions where token_hash = $1`,
      [hashUiToken(token)],
    );
    if (!row) return undefined;
    if (row.expires_at.getTime() <= Date.now()) {
      await this.destroy(token);
      return undefined;
    }
    let apiKey: string;
    try {
      apiKey = decryptUiSecret(this.options.secret, row.encrypted_api_key);
    } catch {
      await this.destroy(token);
      return undefined;
    }
    await this.db.query(`update ui_sessions set last_used_at = now() where id = $1`, [row.id]);
    return {
      id: row.id,
      tenantId: row.tenant_id,
      principalId: row.principal_id,
      role: row.role === "admin" ? "admin" : "user",
      csrfToken: row.csrf_token,
      expiresAt: row.expires_at,
      apiKey,
    };
  }

  async destroy(token: string): Promise<void> {
    await this.db.query(`delete from ui_sessions where token_hash = $1`, [hashUiToken(token)]);
  }

  async cleanupExpired(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      `delete from ui_sessions where expires_at <= now() returning id`,
    );
    await this.db.query(
      `delete from api_keys where label = 'ui-login' and expires_at is not null and expires_at <= now()`,
    );
    return rows.length;
  }
}
