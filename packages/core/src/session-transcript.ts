import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  COMPACTION_SUMMARY_VERSION,
  type CompactionRecord,
  type JsonValue,
  type Message,
  type ToolApprovalDecision,
} from "@kasitek/agent-runtime";
import type { Database } from "../../db/src/db.js";

export interface SessionRow {
  session_id: string;
  tenant_id: string;
  kind: "root" | "child" | "fork";
  visibility: "user" | "internal";
  parent_session_id: string | null;
  root_session_id: string | null;
  fork_session_id: string | null;
  fork_boundary_sequence: string | number | null;
  deployment_id: string | null;
  active_agent_id: string | null;
  parent_agent_id: string | null;
  model: string | null;
  title: string | null;
  head_sequence: string | number;
  compaction_sequence: string | number;
  compaction: CompactionRecord | null;
  loaded_tools: string[] | null;
  approval_decisions: Record<string, ToolApprovalDecision> | null;
  descriptor: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export interface ContextCheckpointRow {
  id: string;
  session_id: string;
  run_id: string | null;
  version: number;
  summary: string;
  summary_version: number;
  strategy: string;
  source_hash: string;
  covers_from_message_id: string | null;
  covers_through_message_id: string | null;
  keep_from_message_id: string | null;
  summary_tokens: number | null;
  created_at: Date;
}

export interface SessionMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  sequence: number;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface SessionRunContext {
  messages: Message[];
  compaction?: CompactionRecord;
  loadedTools: string[];
  approvalDecisions: Record<string, ToolApprovalDecision>;
  headSequence: number;
  session: SessionRow;
}

export interface CreateRootSessionInput {
  sessionId?: string;
  deploymentId: string;
  activeAgentId: string;
  parentAgentId?: string;
  model?: string | null;
  title?: string | null;
}

const TOOL_OUTPUT_CAP_BYTES = 32 * 1024;

function numberValue(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === "number" ? value : Number(value);
}

function isFinalAssistant(message: Message): boolean {
  return message.role === "assistant" && !(message.toolCalls?.length);
}

function cappedContent(content: JsonValue): JsonValue {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  if (
    content &&
    typeof content === "object" &&
    !Array.isArray(content) &&
    (content as { truncated?: unknown }).truncated === true
  ) {
    const object = content as Record<string, JsonValue>;
    if (typeof object.sha256 === "string") return content;
    return {
      ...object,
      sha256: createHash("sha256").update(text).digest("hex"),
    };
  }
  if (Buffer.byteLength(text, "utf8") <= TOOL_OUTPUT_CAP_BYTES) return content;
  const preview = text.slice(0, TOOL_OUTPUT_CAP_BYTES);
  return {
    truncated: true,
    preview,
    originalLength: text.length,
    sha256: createHash("sha256").update(text).digest("hex"),
    note: "Tool output exceeded 32 KB and was truncated for the session transcript.",
  };
}

export class PgSessionTranscriptStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
  ) {}

  async createRootSession(input: CreateRootSessionInput): Promise<SessionRow> {
    const sessionId = input.sessionId ?? randomUUID();
    const row = await this.db.one<SessionRow>(
      `insert into sessions(
         session_id, tenant_id, kind, visibility, root_session_id, deployment_id,
         active_agent_id, parent_agent_id, model, title, descriptor, created_at, updated_at
       ) values (
         $1, $2, 'root', 'user', $1, $3, $4, $5, $6, $7,
         jsonb_build_object(
           'sessionId', $1::text,
           'agentId', $4::text,
           'status', 'idle',
           'createdAtMs', (extract(epoch from now()) * 1000)::bigint,
           'updatedAtMs', (extract(epoch from now()) * 1000)::bigint
         ),
         now(), now()
       )
       on conflict (session_id) do update set
         kind = 'root', visibility = 'user', root_session_id = excluded.root_session_id,
         deployment_id = excluded.deployment_id, active_agent_id = excluded.active_agent_id,
         parent_agent_id = excluded.parent_agent_id,
         model = coalesce(excluded.model, sessions.model),
         title = coalesce(excluded.title, sessions.title),
         updated_at = now()
       returning *`,
      [
        sessionId,
        this.tenantId,
        input.deploymentId,
        input.activeAgentId,
        input.parentAgentId ?? null,
        input.model ?? null,
        input.title ?? null,
      ],
    );
    return row!;
  }

  async getSession(sessionId: string): Promise<SessionRow | undefined> {
    return this.db.one<SessionRow>(
      `select * from sessions where session_id = $1 and tenant_id = $2`,
      [sessionId, this.tenantId],
    );
  }

  async listRootSessions(limit = 100): Promise<SessionRow[]> {
    return this.db.query<SessionRow>(
      `select * from sessions
       where tenant_id = $1 and visibility = 'user' and kind = 'root'
       order by updated_at desc limit $2`,
      [this.tenantId, limit],
    );
  }

  async getSessionTree(sessionId: string): Promise<SessionRow[]> {
    return this.db.query<SessionRow>(
      `select * from sessions
       where tenant_id = $1
         and (session_id = $2 or root_session_id = $2 or parent_session_id = $2)
       order by created_at asc`,
      [this.tenantId, sessionId],
    );
  }

  async updateSession(
    sessionId: string,
    patch: { model?: string | null; title?: string | null; activeAgentId?: string | null },
  ): Promise<SessionRow | undefined> {
    return this.db.one<SessionRow>(
      `update sessions set
         model = coalesce($3, model),
         title = coalesce($4, title),
         active_agent_id = coalesce($5, active_agent_id),
         updated_at = now()
       where session_id = $1 and tenant_id = $2
       returning *`,
      [sessionId, this.tenantId, patch.model ?? null, patch.title ?? null, patch.activeAgentId ?? null],
    );
  }

  async appendUserPrompt(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      messageId: string;
      content: string;
      agentId?: string;
    },
  ): Promise<{ sequence: number }> {
    const head = await client.query<{ head_sequence: string }>(
      `update sessions set head_sequence = head_sequence + 1, updated_at = now()
       where session_id = $1 and tenant_id = $2
       returning head_sequence`,
      [params.sessionId, this.tenantId],
    );
    if (!head.rows[0]) throw new Error(`Unknown session ${params.sessionId}`);
    const sequence = numberValue(head.rows[0].head_sequence);
    await client.query(
      `insert into session_transcript(
         session_id, sequence, message_id, run_id, agent_id, role, payload,
         ui_visible, include_in_context
       ) values ($1, $2, $3, $4, $5, 'user', $6::jsonb, true, true)
       on conflict (session_id, message_id) do nothing`,
      [
        params.sessionId,
        sequence,
        params.messageId,
        params.runId,
        params.agentId ?? null,
        JSON.stringify({ id: params.messageId, role: "user", content: params.content }),
      ],
    );
    return { sequence };
  }

  async latestCheckpoint(sessionId: string): Promise<ContextCheckpointRow | undefined> {
    return this.db.one<ContextCheckpointRow>(
      `select * from session_checkpoints
       where tenant_id = $1 and session_id = $2
       order by created_at desc limit 1`,
      [this.tenantId, sessionId],
    );
  }

  async saveCheckpointRecord(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      compaction: CompactionRecord;
      boundarySequence: number;
      keepFromMessageId?: string;
    },
  ): Promise<ContextCheckpointRow> {
    const row = await client.query<ContextCheckpointRow>(
      `insert into session_checkpoints(
         id, tenant_id, session_id, run_id, version, summary, summary_version,
         strategy, source_hash, covers_from_message_id, covers_through_message_id,
         keep_from_message_id, summary_tokens
       ) values ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (session_id, source_hash) do update set
         summary = excluded.summary,
         summary_version = excluded.summary_version,
         strategy = excluded.strategy,
         covers_from_message_id = excluded.covers_from_message_id,
         covers_through_message_id = excluded.covers_through_message_id,
         keep_from_message_id = excluded.keep_from_message_id,
         summary_tokens = excluded.summary_tokens
       returning *`,
      [
        randomUUID(),
        this.tenantId,
        params.sessionId,
        params.runId,
        params.compaction.summary,
        params.compaction.summaryVersion ?? COMPACTION_SUMMARY_VERSION,
        params.compaction.strategy === "custom" ? "llm" : "deterministic",
        params.compaction.sourceHash,
        params.compaction.fromMessageId,
        params.compaction.toMessageId,
        params.keepFromMessageId ?? null,
        params.compaction.tokens,
      ],
    );
    return row.rows[0]!;
  }

  private checkpointRecord(row: ContextCheckpointRow): CompactionRecord | undefined {
    if (row.summary_version < COMPACTION_SUMMARY_VERSION) return undefined;
    return {
      summary: row.summary,
      fromMessageId: row.covers_from_message_id ?? "unknown",
      toMessageId: row.covers_through_message_id ?? "unknown",
      sourceHash: row.source_hash,
      tokens: row.summary_tokens ?? 0,
      strategy: row.strategy === "llm" ? "custom" : "deterministic",
      createdAtTurn: 0,
      summaryVersion: row.summary_version,
    };
  }

  async loadContext(
    sessionId: string,
    upToSequence: number,
    options: { activeAgentId?: string; contextMode?: "filtered" | "full" } = {},
  ): Promise<SessionRunContext> {
    const session = await this.getSession(sessionId);
    if (!session) throw new Error(`Unknown session ${sessionId}`);
    const storedCompactionSequence = numberValue(session.compaction_sequence);
    const checkpoint = await this.latestCheckpoint(sessionId).catch(() => undefined);
    const checkpointCompaction = checkpoint
      ? this.checkpointRecord(checkpoint)
      : undefined;
    const compaction =
      checkpointCompaction ??
      (session.compaction &&
      session.compaction.summaryVersion === COMPACTION_SUMMARY_VERSION
        ? session.compaction
        : undefined);

    // Resolve the compaction boundary from its durable message id. The stored
    // sequence is a cache and must never be trusted on its own: a bad value
    // silently drops transcript rows without putting them in a summary.
    let after = 0;
    if (compaction) {
      const boundary = await this.db.one<{ sequence: string | number }>(
        `select sequence from session_transcript
         where session_id = $1 and message_id = $2 limit 1`,
        [sessionId, compaction.toMessageId],
      );
      if (boundary) {
        const boundarySequence = numberValue(boundary.sequence);
        if (boundarySequence <= upToSequence) after = boundarySequence;
      }
    }
    if (after > numberValue(session.head_sequence)) after = 0;

    // A legacy summary may end in the middle of an unpaired user request.
    // Refuse to replay it; keep the full transcript and let the runtime build a
    // new, safely framed summary.
    if (session.compaction && !compaction) {
      await this.db.query(
        `update sessions set compaction = null, compaction_sequence = 0
         where session_id = $1 and tenant_id = $2`,
        [sessionId, this.tenantId],
      );
    } else if (after !== storedCompactionSequence) {
      await this.db.query(
        `update sessions set compaction_sequence = $2
         where session_id = $1 and tenant_id = $3`,
        [sessionId, after, this.tenantId],
      );
    }

    const rows = await this.db.query<{
      sequence: string;
      agent_id: string | null;
      payload: Message;
    }>(
      `select sequence, agent_id, payload from session_transcript
       where session_id = $1 and include_in_context = true
         and sequence > $2 and sequence <= $3
       order by sequence asc`,
      [sessionId, after, upToSequence],
    );
    let messages = rows.map((row) => structuredClone(row.payload));
    if (
      options.activeAgentId &&
      options.contextMode !== "full" &&
      rows.some((row) => row.agent_id && row.agent_id !== options.activeAgentId)
    ) {
      const filtered: Message[] = [];
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]!;
        const message = messages[index]!;
        if (row.agent_id && row.agent_id !== options.activeAgentId) {
          if (message.role === "tool") continue;
          if (message.role === "assistant") {
            if (!isFinalAssistant(message)) continue;
          }
        }
        filtered.push(message);
      }
      filtered.push({
        role: "system",
        content: `[Session handed off to ${options.activeAgentId}]`,
      });
      messages = filtered;
    }
    return {
      session,
      messages,
      ...(compaction ? { compaction } : {}),
      loadedTools: Array.isArray(session.loaded_tools) ? session.loaded_tools : [],
      approvalDecisions:
        session.approval_decisions && typeof session.approval_decisions === "object"
          ? session.approval_decisions
          : {},
      headSequence: numberValue(session.head_sequence),
    };
  }

  async listUiMessages(
    sessionId: string,
    options: { limit?: number; before?: number } = {},
  ): Promise<SessionMessage[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows = await this.db.query<{
      sequence: string | number;
      payload: Message;
      created_at: Date;
      metadata: Record<string, unknown>;
    }>(
      `select sequence, payload, created_at, metadata from session_transcript
       where session_id = $1 and ui_visible = true
         and ($2::bigint is null or sequence < $2)
       order by sequence desc limit $3`,
      [sessionId, options.before ?? null, limit],
    );
    return rows
      .reverse()
      .map((row) => ({
        id: row.payload.id ?? "",
        role: row.payload.role === "assistant" ? "assistant" : "user",
        content:
          typeof row.payload.content === "string"
            ? row.payload.content
            : JSON.stringify(row.payload.content),
        sequence: numberValue(row.sequence),
        createdAt: row.created_at.toISOString(),
        metadata: row.metadata,
      }));
  }

  async commitMessages(
    client: PoolClient,
    params: {
      sessionId: string;
      runId: string;
      agentId: string;
      messages: readonly Message[];
      existingMessageIds?: ReadonlySet<string>;
      finalAssistantMetadata?: Record<string, unknown>;
    },
  ): Promise<{ headSequence: number; finalAssistantSequence?: number }> {
    const head = await client.query<{ head_sequence: string }>(
      `select head_sequence from sessions where session_id = $1 and tenant_id = $2 for update`,
      [params.sessionId, this.tenantId],
    );
    if (!head.rows[0]) throw new Error(`Unknown session ${params.sessionId}`);
    let sequence = numberValue(head.rows[0].head_sequence);
    let finalAssistantSequence: number | undefined;
    let finalAssistantIndex = -1;
    for (let index = 0; index < params.messages.length; index += 1) {
      const message = params.messages[index]!;
      if (message.role === "assistant" && !message.toolCalls?.length && String(message.content ?? "").trim()) {
        finalAssistantIndex = index;
      }
    }

    for (const [index, message] of params.messages.entries()) {
      const messageId = message.id ?? randomUUID();
      if (params.existingMessageIds?.has(messageId)) continue;
      const existing = await client.query<{ sequence: string }>(
        `select sequence from session_transcript
         where session_id = $1 and message_id = $2 limit 1`,
        [params.sessionId, messageId],
      );
      if (existing.rows[0]) continue;
      sequence += 1;
      const payload =
        message.role === "tool"
          ? { ...message, content: cappedContent(message.content) }
          : message;
      const uiVisible = message.role === "user" || isFinalAssistant(message);
      await client.query(
        `insert into session_transcript(
           session_id, sequence, message_id, run_id, agent_id, role, payload,
           ui_visible, include_in_context, metadata
         ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, true, $9::jsonb)
         on conflict (session_id, message_id) do nothing`,
        [
          params.sessionId,
          sequence,
          messageId,
          params.runId,
          params.agentId,
          message.role,
          JSON.stringify(payload),
          uiVisible,
          JSON.stringify(index === finalAssistantIndex ? params.finalAssistantMetadata ?? {} : {}),
        ],
      );
      if (uiVisible && message.role === "assistant") finalAssistantSequence = sequence;
    }

    await client.query(
      `update sessions set head_sequence = $2, updated_at = now()
       where session_id = $1 and tenant_id = $3`,
      [params.sessionId, sequence, this.tenantId],
    );
    return {
      headSequence: sequence,
      ...(finalAssistantSequence !== undefined ? { finalAssistantSequence } : {}),
    };
  }

  /**
   * Translate a runtime compaction boundary into a durable transcript
   * sequence. The runtime may name a synthetic message (a summary or an
   * enrichment) that never reached the transcript, so walk backwards to the
   * last durable message that the new summary actually covers.
   */
  async resolveCompactionBoundary(
    client: PoolClient,
    sessionId: string,
    params: {
      toMessageId: string;
      messages: readonly Message[];
      previous?: CompactionRecord;
    },
  ): Promise<number | undefined> {
    const ids = new Set<string>();
    for (const message of params.messages) {
      if (message.id) ids.add(message.id);
    }
    if (params.toMessageId) ids.add(params.toMessageId);
    if (params.previous?.toMessageId) ids.add(params.previous.toMessageId);
    if (ids.size === 0) return undefined;

    const rows = await client.query<{ message_id: string; sequence: string }>(
      `select message_id, sequence from session_transcript
       where session_id = $1 and message_id = any($2::text[])`,
      [sessionId, [...ids]],
    );
    const sequences = new Map(
      rows.rows.map((row) => [row.message_id, numberValue(row.sequence)]),
    );
    const previousBoundary = params.previous?.toMessageId
      ? sequences.get(params.previous.toMessageId)
      : undefined;
    const floor = previousBoundary ?? 0;

    const exact = sequences.get(params.toMessageId);
    if (exact !== undefined) {
      return exact >= floor ? exact : undefined;
    }

    const boundaryIndex = params.messages.findIndex(
      (message) => message.id === params.toMessageId,
    );
    if (boundaryIndex >= 0) {
      for (let index = boundaryIndex; index >= 0; index -= 1) {
        const id = params.messages[index]?.id;
        const sequence = id ? sequences.get(id) : undefined;
        if (sequence !== undefined) {
          return sequence >= floor ? sequence : undefined;
        }
      }
    }

    // The boundary was a synthetic summary with no newer durable message.
    // Keeping the previous boundary is correct because nothing new was evicted.
    return previousBoundary;
  }

  async saveCheckpoint(
    client: PoolClient,
    sessionId: string,
    checkpoint: {
      compaction?: CompactionRecord;
      compactionSequence?: number;
      loadedTools?: readonly string[];
      approvalDecisions?: Readonly<Record<string, ToolApprovalDecision>>;
      activeAgentId?: string | null;
    },
  ): Promise<void> {
    await client.query(
      `update sessions set
         compaction = coalesce($3::jsonb, compaction),
         compaction_sequence = coalesce($4, compaction_sequence),
         loaded_tools = coalesce($5::jsonb, loaded_tools),
         approval_decisions = coalesce($6::jsonb, approval_decisions),
         active_agent_id = coalesce($7, active_agent_id),
         updated_at = now()
       where session_id = $1 and tenant_id = $2`,
      [
        sessionId,
        this.tenantId,
        checkpoint.compaction ? JSON.stringify(checkpoint.compaction) : null,
        checkpoint.compactionSequence ?? null,
        checkpoint.loadedTools ? JSON.stringify([...checkpoint.loadedTools]) : null,
        checkpoint.approvalDecisions
          ? JSON.stringify(checkpoint.approvalDecisions)
          : null,
        checkpoint.activeAgentId ?? null,
      ],
    );
  }

  async excludeFailedTurn(
    client: PoolClient,
    sessionId: string,
    runId: string,
  ): Promise<void> {
    await client.query(
      `update session_transcript set include_in_context = false
       where session_id = $1 and run_id = $2`,
      [sessionId, runId],
    );
  }
}
