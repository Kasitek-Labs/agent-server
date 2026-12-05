import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import type { PoolClient } from "pg";
import type { Database } from "../../db/src/db.js";
import { hashApiKey, type AuthContext } from "./auth.js";

export type RegistrationMode = "invite" | "open" | "closed";
export type AccountRole = "admin" | "user";

export interface UserAccount {
  id: string;
  tenant_id: string;
  principal_id: string;
  email: string;
  display_name: string | null;
  role: AccountRole;
  status: string;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface AccountWithPassword extends UserAccount {
  password_hash: string;
}

export class AccountError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AccountError";
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function validateEmail(email: string): string {
  const normalized = normalizeEmail(email);
  if (!EMAIL_PATTERN.test(normalized)) {
    throw new AccountError("INVALID_EMAIL", "Enter a valid email address");
  }
  return normalized;
}

function validatePassword(password: string): void {
  if (password.length < PASSWORD_MIN) {
    throw new AccountError(
      "WEAK_PASSWORD",
      `Password must be at least ${PASSWORD_MIN} characters`,
    );
  }
  if (password.length > PASSWORD_MAX) {
    throw new AccountError("WEAK_PASSWORD", "Password is too long");
  }
}

function scryptAsync(password: string, salt: Buffer, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password,
      salt,
      keylen,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 64 * 1024 * 1024 },
      (error, derived) => {
        if (error) reject(error);
        else resolve(derived as Buffer);
      },
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password);
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN);
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, expected] = stored.split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !expected) return false;
  try {
    const derived = await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(
        password,
        Buffer.from(salt, "base64url"),
        Buffer.from(expected, "base64url").length,
        { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 },
        (error, value) => {
          if (error) reject(error);
          else resolve(value as Buffer);
        },
      );
    });
    const expectedBuffer = Buffer.from(expected, "base64url");
    return derived.length === expectedBuffer.length && timingSafeEqual(derived, expectedBuffer);
  } catch {
    return false;
  }
}

export function accountAuth(account: UserAccount): AuthContext {
  return {
    tenantId: account.tenant_id,
    principalId: account.principal_id,
    grants: [],
    role: account.role,
  };
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function insertAccount(
  client: PoolClient,
  input: {
    tenantId: string;
    email: string;
    displayName?: string;
    passwordHash: string;
    role: AccountRole;
  },
): Promise<UserAccount> {
  const id = randomUUID();
  const principalId = randomUUID();
  const email = validateEmail(input.email);
  const displayName = input.displayName?.trim() || email;
  await client.query(
    `insert into principals(id, tenant_id, name, grants, role)
     values ($1, $2, $3, '[]'::jsonb, $4)`,
    [principalId, input.tenantId, displayName, input.role],
  );
  const row = await client.query<UserAccount>(
    `insert into user_accounts(
       id, tenant_id, principal_id, email, display_name, password_hash, role
     ) values ($1, $2, $3, $4, $5, $6, $7)
     returning id, tenant_id, principal_id, email, display_name, role, status,
               last_login_at, created_at, updated_at`,
    [id, input.tenantId, principalId, email, displayName, input.passwordHash, input.role],
  );
  return row.rows[0]!;
}

export async function createAccount(
  db: Database,
  input: {
    tenantId: string;
    email: string;
    password: string;
    displayName?: string;
    role?: AccountRole;
  },
): Promise<UserAccount> {
  const passwordHash = await hashPassword(input.password);
  try {
    return await db.tx((client) =>
      insertAccount(client, {
        tenantId: input.tenantId,
        email: input.email,
        displayName: input.displayName,
        passwordHash,
        role: input.role ?? "user",
      }),
    );
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new AccountError("ACCOUNT_EXISTS", "An account with that email already exists");
    }
    throw error;
  }
}

export async function findAccountByEmail(
  db: Database,
  tenantId: string,
  email: string,
): Promise<AccountWithPassword | undefined> {
  return db.one<AccountWithPassword>(
    `select id, tenant_id, principal_id, email, display_name, password_hash, role, status,
            last_login_at, created_at, updated_at
     from user_accounts
     where tenant_id = $1 and lower(email) = lower($2)`,
    [tenantId, email],
  );
}

export async function findAccountByPrincipal(
  db: Database,
  tenantId: string,
  principalId: string,
): Promise<UserAccount | undefined> {
  return db.one<UserAccount>(
    `select id, tenant_id, principal_id, email, display_name, role, status,
            last_login_at, created_at, updated_at
     from user_accounts where tenant_id = $1 and principal_id = $2`,
    [tenantId, principalId],
  );
}

export async function countAccounts(db: Database, tenantId: string): Promise<number> {
  const row = await db.one<{ count: string }>(
    `select count(*)::text as count from user_accounts where tenant_id = $1`,
    [tenantId],
  );
  return Number(row?.count ?? 0);
}

export async function createLoginKey(
  db: Database,
  account: UserAccount,
  ttlSeconds: number,
): Promise<{ apiKey: string; auth: AuthContext }> {
  const apiKey = `sk_ui_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await db.query(
    `delete from api_keys
     where tenant_id = $1 and principal_id = $2 and label = 'ui-login'
       and expires_at is not null and expires_at <= now()`,
    [account.tenant_id, account.principal_id],
  );
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label, expires_at)
     values ($1, $2, $3, 'ui-login', $4)`,
    [hashApiKey(apiKey), account.tenant_id, account.principal_id, expiresAt],
  );
  await db.query(
    `update user_accounts set last_login_at = now(), updated_at = now() where id = $1`,
    [account.id],
  );
  return { apiKey, auth: accountAuth(account) };
}

export async function createInvitation(
  db: Database,
  input: {
    tenantId: string;
    email: string;
    role: AccountRole;
    invitedBy: string;
    ttlSeconds?: number;
  },
): Promise<{ id: string; email: string; role: AccountRole; token: string; expiresAt: Date }> {
  const email = validateEmail(input.email);
  const existing = await findAccountByEmail(db, input.tenantId, email);
  if (existing) throw new AccountError("ACCOUNT_EXISTS", "That email already has an account");
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 7 * 24 * 3600) * 1000);
  const id = randomUUID();
  await db.query(
    `delete from user_invitations
     where tenant_id = $1 and lower(email) = lower($2) and accepted_at is null`,
    [input.tenantId, email],
  );
  await db.query(
    `insert into user_invitations(
       id, tenant_id, email, role, token_hash, invited_by, expires_at
     ) values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.tenantId, email, input.role, hashInviteToken(token), input.invitedBy, expiresAt],
  );
  return { id, email, role: input.role, token, expiresAt };
}

export async function acceptInvitation(
  db: Database,
  input: { token: string; email: string; password: string; displayName?: string },
): Promise<UserAccount> {
  const email = validateEmail(input.email);
  const passwordHash = await hashPassword(input.password);
  return db.tx(async (client) => {
    const invitation = await client.query<{
      id: string;
      tenant_id: string;
      role: AccountRole;
    }>(
      `select id, tenant_id, role from user_invitations
       where token_hash = $1 and lower(email) = lower($2)
         and accepted_at is null and expires_at > now()
       for update`,
      [hashInviteToken(input.token), email],
    );
    const row = invitation.rows[0];
    if (!row) {
      throw new AccountError(
        "INVALID_INVITATION",
        "This invitation is invalid or has expired",
      );
    }
    const account = await insertAccount(client, {
      tenantId: row.tenant_id,
      email,
      displayName: input.displayName,
      passwordHash,
      role: row.role === "admin" ? "admin" : "user",
    });
    await client.query(`update user_invitations set accepted_at = now() where id = $1`, [row.id]);
    return account;
  });
}

export async function ensureBootstrapAdmin(
  db: Database,
  input: {
    tenantId: string;
    email?: string;
    password?: string;
    displayName?: string;
  },
): Promise<void> {
  if (!input.email || !input.password) return;
  const email = normalizeEmail(input.email);
  const existing = await findAccountByEmail(db, input.tenantId, email);
  if (existing) return;
  try {
    await createAccount(db, {
      tenantId: input.tenantId,
      email,
      password: input.password,
      displayName: input.displayName,
      role: "admin",
    });
  } catch (error) {
    if (error instanceof AccountError && error.code === "ACCOUNT_EXISTS") return;
    throw error;
  }
}

export async function listAccounts(
  db: Database,
  tenantId: string,
): Promise<UserAccount[]> {
  return db.query<UserAccount>(
    `select id, tenant_id, principal_id, email, display_name, role, status,
            last_login_at, created_at, updated_at
     from user_accounts where tenant_id = $1 order by created_at asc`,
    [tenantId],
  );
}

export async function listPendingInvitations(
  db: Database,
  tenantId: string,
): Promise<Array<{ id: string; email: string; role: AccountRole; invited_by: string | null; expires_at: Date; created_at: Date }>> {
  return db.query(
    `select id, email, role, invited_by, expires_at, created_at
     from user_invitations
     where tenant_id = $1 and accepted_at is null and expires_at > now()
     order by created_at desc`,
    [tenantId],
  );
}
