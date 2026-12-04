import { createHash } from "node:crypto";
import type { Database } from "../../db/src/db.js";

export interface AuthContext {
  tenantId: string;
  principalId: string;
  grants: readonly string[];
  role: "admin" | "user";
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export async function seedIdentity(
  db: Database,
  input: {
    tenantId: string;
    tenantName?: string;
    principalId: string;
    principalName?: string;
    grants?: readonly string[];
    role?: "admin" | "user";
    apiKey: string;
  },
): Promise<void> {
  await db.query(
    `insert into tenants(id, name) values ($1, $2)
     on conflict (id) do update set name = excluded.name`,
    [input.tenantId, input.tenantName ?? input.tenantId],
  );
  await db.query(
    `insert into principals(id, tenant_id, name, grants, role) values ($1, $2, $3, $4::jsonb, $5)
     on conflict (id) do update set tenant_id = excluded.tenant_id, name = excluded.name, grants = excluded.grants, role = excluded.role`,
    [input.principalId, input.tenantId, input.principalName ?? input.principalId, JSON.stringify(input.grants ?? []), input.role ?? "user"],
  );
  await db.query(
    `insert into api_keys(key_hash, tenant_id, principal_id, label)
     values ($1, $2, $3, $4)
     on conflict (key_hash) do update set revoked_at = null, expires_at = null`,
    [hashApiKey(input.apiKey), input.tenantId, input.principalId, "seed"],
  );
}

export async function authenticate(db: Database, header: string | undefined): Promise<AuthContext | undefined> {
  if (!header?.startsWith("Bearer ")) return undefined;
  const key = header.slice("Bearer ".length).trim();
  if (!key) return undefined;
  const keyHash = hashApiKey(key);
  const row = await db.one<{
    tenant_id: string;
    principal_id: string;
    grants: string[];
    role: string;
    expires_at: Date | null;
  }>(
    `select k.tenant_id, k.principal_id, p.grants, p.role, k.expires_at
     from api_keys k
     join principals p on p.id = k.principal_id
     where k.key_hash = $1 and k.revoked_at is null`,
    [keyHash],
  );
  if (!row) return undefined;
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return undefined;
  await db.query(
    `update api_keys set last_used_at = now()
     where key_hash = $1
       and (last_used_at is null or last_used_at < now() - interval '1 minute')`,
    [keyHash],
  ).catch(() => undefined);
  return {
    tenantId: row.tenant_id,
    principalId: row.principal_id,
    grants: row.grants ?? [],
    role: row.role === "admin" ? "admin" : "user",
  };
}
