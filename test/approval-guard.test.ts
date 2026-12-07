import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const files = [
  "apps/api/src/app.ts",
  "packages/core/src/executor.ts",
  "packages/core/src/runtime.ts",
  "packages/core/src/approval-dispatcher.ts",
  "packages/core/src/approvals/store.ts",
  "packages/core/src/approvals/policy.ts",
  "ui/app.js",
  "ui/index.html",
];

describe("approval legacy guard", () => {
  it("has no legacy approval tables, dual-write, or connection toggle", () => {
    for (const file of files) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      for (const forbidden of [
        "run_approvals",
        "approval_outbox",
        "mcpRequiresApproval",
        "pending_approval",
        "op_id",
      ]) {
        const pattern = new RegExp(`\\b${forbidden}\\b`);
        expect(source, `${file} must not reference ${forbidden}`).not.toMatch(pattern);
      }
    }
  });

  it("keeps the approval schema fresh", () => {
    const migration = readFileSync(
      new URL("../packages/db/migrations/0022_approvals.sql", import.meta.url),
      "utf8",
    );
    expect(migration).toContain("drop table if exists approval_outbox");
    expect(migration).toContain("create table if not exists approval_requests");
    expect(migration).toContain("create table if not exists approval_decisions");
    expect(migration).toContain("create table if not exists approval_policies");
    expect(migration).toContain("create table if not exists approval_dispatch");
    expect(migration).toContain("pending_approvals");
  });
});
