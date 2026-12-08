import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../apps/api/src/app.js";
import { createDatabase, migrate, resetDatabase, type Database } from "../packages/db/src/db.js";
import { seedIdentity } from "../packages/core/src/auth.js";
import { ensureBootstrapAdmin } from "../packages/core/src/accounts.js";
import type { ServerConfig } from "../packages/core/src/config.js";
import { createScriptedModelAdapter } from "@kasitek/agent-runtime";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for account tests");

let db: Database;

const config = (overrides: Partial<ServerConfig> = {}): ServerConfig => ({
  port: 3100,
  databaseUrl,
  apiKey: "test-key",
  tenantId: "tenant-accounts",
  principalId: "principal-admin",
  executionMode: "inline",
  model: { apiKey: "", model: "scripted" },
  workerId: "accounts-test",
  rateLimitPerMinute: 10_000,
  rateLimitStore: "memory",
  maxConcurrentRequests: 200,
  maxRequestsPerSocket: 1_000,
  requestTimeoutMs: 30_000,
  dbPoolMax: 10,
  registrationMode: "invite",
  publicBaseUrl: "http://localhost:3100",
  ...overrides,
});

async function appFor(overrides: Partial<ServerConfig> = {}): Promise<FastifyInstance> {
  await resetDatabase(db);
  await seedIdentity(db, {
    tenantId: "tenant-accounts",
    principalId: "principal-admin",
    apiKey: "test-key",
    role: "admin",
  });
  const app = buildApp({
    db,
    config: config(overrides),
    modelFactory: () => createScriptedModelAdapter([]),
  });
  await app.ready();
  return app;
}

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return String(value).split(";")[0]!;
}

async function register(
  app: FastifyInstance,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, any>; cookie?: string }> {
  const response = await app.inject({ method: "POST", url: "/ui/register", payload: body });
  return {
    status: response.statusCode,
    body: response.json() as Record<string, any>,
    ...(response.statusCode === 200 ? { cookie: cookieFrom(response) } : {}),
  };
}

beforeAll(async () => {
  db = createDatabase(databaseUrl);
  await migrate(db);
});

beforeEach(async () => {
  await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.pool.end();
});

describe("email/password accounts", () => {
  it("creates the first open-registration account as owner and signs in", async () => {
    const app = await appFor({ registrationMode: "open" });
    try {
      const created = await register(app, {
        email: "Owner@Example.com",
        password: "correct-horse-battery",
        name: "Owner",
      });
      expect(created.status).toBe(200);
      expect(created.body.email).toBe("owner@example.com");
      expect(created.body.role).toBe("admin");
      const session = await app.inject({
        method: "GET",
        url: "/ui/session",
        headers: { cookie: created.cookie! },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json().email).toBe("owner@example.com");

      const wrong = await app.inject({
        method: "POST",
        url: "/ui/login",
        payload: { email: "owner@example.com", password: "wrong-password" },
      });
      expect(wrong.statusCode).toBe(401);

      const login = await app.inject({
        method: "POST",
        url: "/ui/login",
        payload: { email: "owner@example.com", password: "correct-horse-battery" },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json().email).toBe("owner@example.com");
    } finally {
      await app.close();
    }
  });

  it("rejects open registration of a second owner but creates members", async () => {
    const app = await appFor({ registrationMode: "open" });
    try {
      const first = await register(app, {
        email: "first@example.com",
        password: "correct-horse-battery",
      });
      expect(first.status).toBe(200);
      expect(first.body.role).toBe("admin");
      const second = await register(app, {
        email: "second@example.com",
        password: "correct-horse-battery",
      });
      expect(second.status).toBe(200);
      expect(second.body.role).toBe("user");
      const duplicate = await register(app, {
        email: "second@example.com",
        password: "correct-horse-battery",
      });
      expect(duplicate.status).toBe(409);
    } finally {
      await app.close();
    }
  });

  it("allows only the first owner in setup mode", async () => {
    const app = await appFor({ registrationMode: "setup" });
    try {
      const config = await app.inject({ method: "GET", url: "/ui/auth/config" });
      expect(config.json().setupRequired).toBe(true);
      const owner = await register(app, {
        email: "owner@example.com",
        password: "correct-horse-battery",
        name: "Owner",
      });
      expect(owner.status).toBe(200);
      expect(owner.body.role).toBe("admin");
      const after = await app.inject({ method: "GET", url: "/ui/auth/config" });
      expect(after.json().setupRequired).toBe(false);
      const second = await register(app, {
        email: "second@example.com",
        password: "correct-horse-battery",
      });
      expect(second.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("requires an invitation in invite mode and accepts it once", async () => {
    const app = await appFor({ registrationMode: "invite" });
    try {
      const denied = await register(app, {
        email: "invitee@example.com",
        password: "correct-horse-battery",
      });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("REGISTRATION_CLOSED");

      const invite = await app.inject({
        method: "POST",
        url: "/v1/users/invitations",
        headers: { authorization: "Bearer test-key" },
        payload: { email: "invitee@example.com", role: "user" },
      });
      expect(invite.statusCode).toBe(200);
      expect(invite.json().inviteUrl).toContain("/ui?invite=");
      const token = invite.json().inviteToken as string;

      const accepted = await register(app, {
        email: "invitee@example.com",
        password: "correct-horse-battery",
        inviteToken: token,
      });
      expect(accepted.status).toBe(200);
      expect(accepted.body.role).toBe("user");
      const reused = await register(app, {
        email: "invitee@example.com",
        password: "correct-horse-battery",
        inviteToken: token,
      });
      expect(reused.status).toBe(400);

      const users = await app.inject({
        method: "GET",
        url: "/v1/users",
        headers: { authorization: "Bearer test-key" },
      });
      expect(users.statusCode).toBe(200);
      expect(users.json().users[0].email).toBe("invitee@example.com");
    } finally {
      await app.close();
    }
  });

  it("closes registration when configured", async () => {
    const app = await appFor({ registrationMode: "closed" });
    try {
      const response = await register(app, {
        email: "closed@example.com",
        password: "correct-horse-battery",
      });
      expect(response.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("bootstraps an owner idempotently", async () => {
    await resetDatabase(db);
    await seedIdentity(db, {
      tenantId: "tenant-accounts",
      principalId: "principal-admin",
      apiKey: "test-key",
      role: "admin",
    });
    await ensureBootstrapAdmin(db, {
      tenantId: "tenant-accounts",
      email: "admin@example.com",
      password: "correct-horse-battery",
      displayName: "Admin",
    });
    await ensureBootstrapAdmin(db, {
      tenantId: "tenant-accounts",
      email: "admin@example.com",
      password: "correct-horse-battery",
    });
    const row = await db.one<{ role: string }>(
      `select role from user_accounts where tenant_id = 'tenant-accounts' and email = 'admin@example.com'`,
    );
    expect(row?.role).toBe("admin");
  });
});
