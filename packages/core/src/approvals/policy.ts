import type {
  ApprovalEscalation,
  ApprovalMode,
  ApprovalPolicy,
  ApprovalRule,
  ApprovalRuleMatch,
  ToolRisk,
  ToolSource,
} from "kasitek-agent-runtime";
import type { Database } from "../../../db/src/db.js";

const MODES: readonly ApprovalMode[] = ["ask", "auto", "full", "custom"];
const ACTIONS = ["allow", "ask", "deny"] as const;
const SOURCES: readonly ToolSource[] = [
  "mcp",
  "http",
  "builtin",
  "custom",
  "delegation",
  "handoff",
];
const RISKS: readonly ToolRisk[] = [
  "read",
  "write",
  "destructive",
  "external",
  "financial",
  "admin",
];

export class ApprovalPolicyValidationError extends Error {
  readonly statusCode = 400;
  readonly code = "INVALID_POLICY";

  constructor(message: string) {
    super(message);
    this.name = "ApprovalPolicyValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, field: string, allowed: readonly string[]): string[] | undefined {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  if (values.some((item) => typeof item !== "string" || !allowed.includes(item))) {
    throw new ApprovalPolicyValidationError(
      `${field} must be one of ${allowed.join(", ")}`,
    );
  }
  return values as string[];
}

function validateMatch(value: unknown): ApprovalRuleMatch {
  if (!isRecord(value)) {
    throw new ApprovalPolicyValidationError("rule.match must be an object");
  }
  const match: ApprovalRuleMatch = {};
  const source = stringList(value.source, "rule.match.source", SOURCES);
  if (source) match.source = source as ToolSource | ToolSource[];
  const risk = stringList(value.risk, "rule.match.risk", RISKS);
  if (risk) match.risk = risk as ToolRisk | ToolRisk[];
  for (const field of ["tool", "connection", "target"] as const) {
    const raw = value[field];
    if (raw === undefined) continue;
    const values = Array.isArray(raw) ? raw : [raw];
    if (
      values.length === 0 ||
      values.some((item) => typeof item !== "string" || item.length === 0)
    ) {
      throw new ApprovalPolicyValidationError(
        `rule.match.${field} must be a non-empty string or array of strings`,
      );
    }
    match[field] = Array.isArray(raw) ? (values as string[]) : (raw as string);
  }
  return match;
}

function validateRule(value: unknown, index: number): ApprovalRule {
  if (!isRecord(value)) {
    throw new ApprovalPolicyValidationError(`rules[${index}] must be an object`);
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    throw new ApprovalPolicyValidationError(`rules[${index}].id must be a non-empty string`);
  }
  if (typeof value.action !== "string" || !ACTIONS.includes(value.action as never)) {
    throw new ApprovalPolicyValidationError(
      `rules[${index}].action must be one of ${ACTIONS.join(", ")}`,
    );
  }
  if (value.reason !== undefined && typeof value.reason !== "string") {
    throw new ApprovalPolicyValidationError(`rules[${index}].reason must be a string`);
  }
  return {
    id: value.id,
    match: validateMatch(value.match),
    action: value.action as ApprovalRule["action"],
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
  };
}

export function validateApprovalPolicy(input: unknown): ApprovalPolicy {
  if (!isRecord(input)) {
    throw new ApprovalPolicyValidationError("policy must be an object");
  }
  if (typeof input.mode !== "string" || !MODES.includes(input.mode as never)) {
    throw new ApprovalPolicyValidationError(`mode must be one of ${MODES.join(", ")}`);
  }
  if (!Array.isArray(input.rules)) {
    throw new ApprovalPolicyValidationError("rules must be an array");
  }
  const rules = input.rules.map((rule, index) => validateRule(rule, index));
  const ids = new Set<string>();
  for (const rule of rules) {
    if (ids.has(rule.id)) {
      throw new ApprovalPolicyValidationError(`duplicate rule id "${rule.id}"`);
    }
    ids.add(rule.id);
  }
  let autoReview: ApprovalPolicy["autoReview"];
  if (input.autoReview !== undefined && input.autoReview !== null) {
    if (!isRecord(input.autoReview)) {
      throw new ApprovalPolicyValidationError("autoReview must be an object");
    }
    if (typeof input.autoReview.enabled !== "boolean") {
      throw new ApprovalPolicyValidationError("autoReview.enabled must be boolean");
    }
    if (
      input.autoReview.reviewer !== "rules" &&
      input.autoReview.reviewer !== "classifier"
    ) {
      throw new ApprovalPolicyValidationError(
        "autoReview.reviewer must be rules or classifier",
      );
    }
    autoReview = {
      enabled: input.autoReview.enabled,
      reviewer: input.autoReview.reviewer,
    };
  }
  let escalation: ApprovalEscalation | undefined;
  if (input.escalation !== undefined && input.escalation !== null) {
    if (!isRecord(input.escalation)) {
      throw new ApprovalPolicyValidationError("escalation must be an object");
    }
    if (
      input.escalation.afterSeconds !== undefined &&
      (!Number.isInteger(input.escalation.afterSeconds) ||
        (input.escalation.afterSeconds as number) <= 0)
    ) {
      throw new ApprovalPolicyValidationError("escalation.afterSeconds must be a positive integer");
    }
    if (
      input.escalation.role !== undefined &&
      (typeof input.escalation.role !== "string" || input.escalation.role.length === 0)
    ) {
      throw new ApprovalPolicyValidationError("escalation.role must be a non-empty string");
    }
    if (
      input.escalation.requireSecondApprover !== undefined &&
      typeof input.escalation.requireSecondApprover !== "boolean"
    ) {
      throw new ApprovalPolicyValidationError(
        "escalation.requireSecondApprover must be boolean",
      );
    }
    escalation = {
      ...(typeof input.escalation.afterSeconds === "number"
        ? { afterSeconds: input.escalation.afterSeconds }
        : {}),
      ...(typeof input.escalation.role === "string" ? { role: input.escalation.role } : {}),
      ...(typeof input.escalation.requireSecondApprover === "boolean"
        ? { requireSecondApprover: input.escalation.requireSecondApprover }
        : {}),
    };
  }
  if (input.locked !== undefined && typeof input.locked !== "boolean") {
    throw new ApprovalPolicyValidationError("locked must be boolean");
  }
  return {
    mode: input.mode as ApprovalMode,
    rules,
    ...(autoReview ? { autoReview } : {}),
    ...(input.locked === true ? { locked: true } : {}),
    ...(escalation ? { escalation } : {}),
  };
}

interface ApprovalPolicyRow {
  scope_type: "org" | "agent" | "conversation";
  scope_id: string;
  mode: ApprovalMode;
  rules: unknown;
  auto_review: { enabled?: unknown; reviewer?: unknown } | null;
  locked?: boolean;
  escalation_after_seconds?: number | null;
  escalation_role?: string | null;
  require_second_approver?: boolean | null;
  version: number;
}

const SCOPE_ORDER: Record<ApprovalPolicyRow["scope_type"], number> = {
  org: 0,
  agent: 1,
  conversation: 2,
};

/**
 * Resolve the effective policy for a run.
 *
 * Precedence is explicit: conversation overrides agent overrides org. Rules
 * from every matching scope are retained and evaluated together, so a deny at
 * a broader scope still wins over an allow at a narrower one.
 */
export async function resolveApprovalPolicy(
  db: Database,
  tenantId: string,
  scope: { agentId?: string; conversationId?: string },
): Promise<ApprovalPolicy | undefined> {
  const rows = await db.query<ApprovalPolicyRow>(
    `select scope_type, scope_id, mode, rules, auto_review, locked,
            escalation_after_seconds, escalation_role, require_second_approver, version
     from approval_policies
     where tenant_id = $1
       and (
         scope_type = 'org'
         or (scope_type = 'agent' and $2::text is not null and scope_id = $2)
         or (scope_type = 'conversation' and $3::text is not null and scope_id = $3)
       )
     order by version desc`,
    [tenantId, scope.agentId ?? null, scope.conversationId ?? null],
  );
  if (rows.length === 0) return undefined;

  rows.sort((a, b) => SCOPE_ORDER[a.scope_type] - SCOPE_ORDER[b.scope_type]);
  const rules: ApprovalRule[] = [];
  for (const row of rows) {
    if (!Array.isArray(row.rules)) continue;
    for (const rule of row.rules) {
      // A malformed persisted rule must not crash a run. Drop it and let the
      // remaining policy fail closed to the mode default.
      try {
        const parsed = validateRule(rule, rules.length);
        if (!rules.some((existing) => existing.id === parsed.id)) rules.push(parsed);
      } catch {
        continue;
      }
    }
  }
  const lockedOrg = rows.find((row) => row.scope_type === "org" && row.locked === true);
  const mostSpecific = lockedOrg ?? rows[rows.length - 1]!;
  const mode = MODES.includes(mostSpecific.mode) ? mostSpecific.mode : "ask";
  const autoReview =
    mostSpecific.auto_review &&
    typeof mostSpecific.auto_review.enabled === "boolean" &&
    (mostSpecific.auto_review.reviewer === "rules" ||
      mostSpecific.auto_review.reviewer === "classifier")
      ? {
          enabled: mostSpecific.auto_review.enabled,
          reviewer: mostSpecific.auto_review.reviewer as "rules" | "classifier",
        }
      : undefined;

  const escalation: ApprovalEscalation = {
    ...(typeof mostSpecific.escalation_after_seconds === "number"
      ? { afterSeconds: mostSpecific.escalation_after_seconds }
      : {}),
    ...(typeof mostSpecific.escalation_role === "string"
      ? { role: mostSpecific.escalation_role }
      : {}),
    ...(mostSpecific.require_second_approver === true
      ? { requireSecondApprover: true }
      : {}),
  };
  return {
    mode,
    rules,
    ...(autoReview ? { autoReview } : {}),
    ...(lockedOrg ? { locked: true } : {}),
    ...(Object.keys(escalation).length > 0 ? { escalation } : {}),
  };
}

export function withApprovalPolicy<T extends { approvalPolicy?: ApprovalPolicy }>(
  config: T,
  policy: ApprovalPolicy | undefined,
): T {
  if (!policy) return config;
  return { ...config, approvalPolicy: policy };
}
