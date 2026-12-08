import type { JsonObject, RunEvent } from "@kasitek/agent-runtime";
import type { Database } from "../../../db/src/db.js";
import type { ActivityEvent } from "./contracts.js";
import { redactSecrets } from "../security.js";

export interface ActivityRecordInput {
  tenantId: string;
  runId?: string;
  parentRunId?: string;
  sessionId?: string;
  agentId?: string;
  attempt?: number;
  kind: ActivityEvent["kind"];
  type: string;
  summary: string;
  visibility?: ActivityEvent["visibility"];
  data?: JsonObject;
}

export interface ActivityQuery {
  runId?: string;
  sessionId?: string;
  kind?: ActivityEvent["kind"];
  after?: string;
  limit?: number;
  includeInternal?: boolean;
}

interface ActivityRow {
  id: string;
  tenant_id: string;
  run_id: string | null;
  parent_run_id: string | null;
  session_id: string | null;
  agent_id: string | null;
  attempt: number | null;
  kind: ActivityEvent["kind"];
  type: string;
  summary: string;
  visibility: ActivityEvent["visibility"];
  data: JsonObject;
  created_at: Date;
}

function rowToEvent(row: ActivityRow): ActivityEvent {
  return {
    id: String(row.id),
    tenantId: row.tenant_id,
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.attempt !== null ? { attempt: row.attempt } : {}),
    kind: row.kind,
    type: row.type,
    summary: row.summary,
    visibility: row.visibility,
    data: row.data,
    createdAt: row.created_at.toISOString(),
  };
}

export class ActivityStore {
  constructor(private readonly db: Database) {}

  async record(input: ActivityRecordInput): Promise<ActivityEvent> {
    const data = JSON.parse(redactSecrets(JSON.stringify(input.data ?? {}))) as JsonObject;
    const row = await this.db.one<ActivityRow>(
      `insert into activity_events(
         tenant_id, run_id, parent_run_id, session_id, agent_id, attempt,
         kind, type, summary, visibility, data
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
       returning *`,
      [
        input.tenantId,
        input.runId ?? null,
        input.parentRunId ?? null,
        input.sessionId ?? null,
        input.agentId ?? null,
        input.attempt ?? null,
        input.kind,
        input.type,
        input.summary,
        input.visibility ?? "user",
        JSON.stringify(data),
      ],
    );
    return rowToEvent(row!);
  }

  async recordMany(inputs: readonly ActivityRecordInput[]): Promise<void> {
    for (const input of inputs) await this.record(input);
  }

  async list(tenantId: string, query: ActivityQuery = {}): Promise<ActivityEvent[]> {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const after = Number(query.after ?? 0);
    const rows = await this.db.query<ActivityRow>(
      `select * from activity_events
       where tenant_id = $1
         and ($2::text is null or run_id = $2)
         and (
           $3::text is null
           or session_id in (
             select session_id from sessions
             where tenant_id = $1
               and (session_id = $3 or root_session_id = $3 or parent_session_id = $3)
           )
         )
         and ($4::text is null or kind = $4)
         and ($5::boolean or visibility = 'user')
         and id > $6
       order by id asc limit $7`,
      [
        tenantId,
        query.runId ?? null,
        query.sessionId ?? null,
        query.kind ?? null,
        query.includeInternal ?? false,
        Number.isFinite(after) ? after : 0,
        limit,
      ],
    );
    return rows.map(rowToEvent);
  }
}

export function activityFromRunEvent(
  event: RunEvent,
  context: {
    tenantId: string;
    sessionId?: string;
    parentRunId?: string;
    agentId?: string;
    attempt?: number;
  },
): ActivityRecordInput | undefined {
  const base = {
    tenantId: context.tenantId,
    runId: event.runId,
    ...(context.parentRunId ? { parentRunId: context.parentRunId } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    ...(context.agentId ? { agentId: context.agentId } : {}),
    ...(context.attempt !== undefined ? { attempt: context.attempt } : {}),
    data: event as unknown as JsonObject,
  };
  switch (event.type) {
    case "run.started":
      return { ...base, kind: "run", type: event.type, summary: "Run started" };
    case "run.completed":
      return { ...base, kind: "run", type: event.type, summary: "Run completed" };
    case "run.failed":
      return { ...base, kind: "run", type: event.type, summary: `Run failed: ${event.message}` };
    case "run.cancelled":
      return { ...base, kind: "run", type: event.type, summary: `Run cancelled: ${event.reason}` };
    case "run.waiting":
      return {
        ...base,
        kind: "approval",
        type: event.type,
        summary: `Waiting for approval: ${event.pendingApprovals[0]?.toolName ?? "tool call"}`,
      };
    case "run.handoff":
      return {
        ...base,
        kind: "run",
        type: event.type,
        summary: `Handed off to ${event.toAgentId}`,
      };
    case "run.delegated":
      return {
        ...base,
        kind: "child",
        type: event.type,
        summary: `Delegated to ${event.childAgentId}`,
        data: { ...base.data, childRunId: event.childRunId },
      };
    case "context.usage":
      return {
        ...base,
        kind: "model",
        type: event.type,
        summary:
          event.usageRatio > 0 && event.usageRatio < 0.01
            ? "Context <1% used"
            : `Context ${Math.round(event.usageRatio * 100)}% used`,
      };
    case "context.maintained":
      return {
        ...base,
        kind: "model",
        type: event.type,
        summary:
          event.prunedToolOutputs > 0
            ? `Pruned ${event.prunedToolOutputs} old tool output${event.prunedToolOutputs === 1 ? "" : "s"}`
            : "Context maintenance completed",
      };
    case "context.compacted":
      return {
        ...base,
        kind: "model",
        type: event.type,
        summary: `Context compacted: ${event.tokensBefore.toLocaleString()} → ${event.tokensAfter.toLocaleString()} tokens`,
      };
    case "turn.completed":
      return {
        ...base,
        kind: "model",
        type: event.type,
        summary: `Model turn ${event.turn} completed`,
        visibility: "internal",
      };
    case "tool.requested":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `Calling ${event.toolName}`,
      };
    case "tool.completed": {
      let detail = "";
      if (event.isError && event.result && typeof event.result === "object" && !Array.isArray(event.result)) {
        const record = event.result as Record<string, unknown>;
        const issues = Array.isArray(record.issues) ? record.issues : [];
        const firstIssue = issues[0] as { message?: unknown } | undefined;
        detail = [
          typeof record.error === "string" ? record.error : "",
          typeof firstIssue?.message === "string" ? firstIssue.message : "",
        ].filter(Boolean).join(": ");
      }
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: event.isError
          ? `${event.toolName} failed${detail ? `: ${detail}` : ""}`
          : `${event.toolName} completed`,
      };
    }
    case "tool.denied":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `${event.toolName} denied: ${event.reason}`,
      };
    case "tool.timed_out":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `${event.toolName} timed out`,
      };
    case "tool.retried":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `Retrying ${event.toolName} (attempt ${event.attempt})`,
      };
    case "tool.catalog.loaded":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `Catalog loaded: ${event.tools.length} tool${event.tools.length === 1 ? "" : "s"}`,
      };
    case "tool.search":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `Searching tools: ${event.query || "all"} (${event.matches.length} match${event.matches.length === 1 ? "" : "es"})`,
      };
    case "tool.loaded":
      return {
        ...base,
        kind: "tool",
        type: event.type,
        summary: `Loaded ${event.tools.length} tool${event.tools.length === 1 ? "" : "s"}`,
      };
    case "run.wrapup_started":
      return {
        ...base,
        kind: "run",
        type: event.type,
        summary: `Wrapping up: ${event.reason}`,
      };
    case "context.retrieval":
      return {
        ...base,
        kind: "knowledge",
        type: event.type,
        summary:
          event.knowledgeCount > 0
            ? `Retrieved ${event.knowledgeCount} knowledge passage${event.knowledgeCount === 1 ? "" : "s"}`
            : "No knowledge evidence found",
      };
    case "context.retrieval_failed":
      return {
        ...base,
        kind: "knowledge",
        type: event.type,
        summary: `Knowledge retrieval failed: ${event.reason}`,
      };
    case "session.spawned":
      return {
        ...base,
        kind: "child",
        type: event.type,
        summary: `Started ${event.mode} session with ${event.agentId}`,
        data: { ...base.data, sessionId: event.sessionId },
      };
    case "session.status":
      return {
        ...base,
        kind: "child",
        type: event.type,
        summary: `Session ${event.sessionId} is ${event.status}`,
        data: { ...base.data, sessionId: event.sessionId },
      };
    case "session.question":
      return {
        ...base,
        kind: "child",
        type: event.type,
        summary: `Child agent asked: ${event.message.content.slice(0, 160)}`,
        data: { ...base.data, sessionId: event.sessionId },
      };
    case "session.error":
      return {
        ...base,
        kind: "child",
        type: event.type,
        summary: `Child session error: ${event.message}`,
        data: { ...base.data, sessionId: event.sessionId },
      };
    case "state.transition":
    case "step.started":
    case "step.completed":
    case "message.started":
    case "message.completed":
    case "text.delta":
    case "reasoning.delta":
    case "tool_call.delta":
    case "turn.started":
    case "tool.truncated":
    case "run.limit_approaching":
    case "run.paused":
    case "memory.written":
    case "run.auto_continued":
    case "run.retried":
    case "run.fallback":
    case "output.invalid":
    case "run.steered":
    case "run.followup_queued":
    case "session.budget_reserved":
    case "session.budget_released":
    case "session.progress":
    case "session.answer":
    case "session.result":
    case "session.approval_required":
    case "session.message":
    case "session.handoff":
    case "session.closed":
      return undefined;
    default:
      return undefined;
  }
}
