import type {
  AgentMessage,
  AgentSessionDescriptor,
  AgentSessionStore,
  ConversationRecord,
  ConversationStore,
  RunState,
} from "kasitek-agent-runtime";
import type { Database } from "../../db/src/db.js";

export class PgAgentSessionStore implements AgentSessionStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
    private readonly conversationId?: string,
  ) {}

  async create(descriptor: AgentSessionDescriptor): Promise<void> {
    await this.db.query(
      `insert into sessions(session_id, tenant_id, conversation_id, descriptor)
       values ($1, $2, $3, $4::jsonb)
       on conflict (session_id) do update set descriptor = excluded.descriptor, updated_at = now()`,
      [descriptor.sessionId, this.tenantId, this.conversationId ?? null, JSON.stringify(descriptor)],
    );
  }

  async get(sessionId: string): Promise<AgentSessionDescriptor | undefined> {
    const row = await this.db.one<{ descriptor: AgentSessionDescriptor }>(
      `select descriptor from sessions where session_id = $1 and tenant_id = $2`,
      [sessionId, this.tenantId],
    );
    return row?.descriptor;
  }

  async update(descriptor: AgentSessionDescriptor): Promise<void> {
    await this.db.query(
      `update sessions set descriptor = $3::jsonb, updated_at = now()
       where session_id = $1 and tenant_id = $2
         and (descriptor->>'status' <> 'cancelled' or $3::jsonb->>'status' = 'cancelled')`,
      [descriptor.sessionId, this.tenantId, JSON.stringify(descriptor)],
    );
  }

  async appendMessage(sessionId: string, message: AgentMessage): Promise<void> {
    await this.db.query(
      `insert into session_messages(session_id, message_id, sequence, payload)
       select $1, $2,
         coalesce($3::bigint, (select coalesce(max(sequence), 0) + 1 from session_messages where session_id = $1)),
         $4::jsonb
       on conflict (session_id, message_id) do nothing`,
      [sessionId, message.id, message.sequence ?? null, JSON.stringify(message)],
    );
  }

  async listMessages(sessionId: string): Promise<readonly AgentMessage[]> {
    const rows = await this.db.query<{ payload: AgentMessage }>(
      `select payload from (
         select payload, sequence from session_messages
         where session_id = $1 order by sequence desc limit 500
       ) recent order by sequence asc`,
      [sessionId],
    );
    return rows.map((row) => row.payload);
  }

  async list(owner?: {
    rootSessionId?: string;
    parentSessionId?: string;
  }): Promise<readonly AgentSessionDescriptor[]> {
    const rows = await this.db.query<{ descriptor: AgentSessionDescriptor }>(
      `select descriptor from sessions
       where tenant_id = $1
         and ($2::text is null or descriptor->>'rootSessionId' = $2)
         and ($3::text is null or descriptor->>'parentSessionId' = $3)
       order by updated_at asc`,
      [this.tenantId, owner?.rootSessionId ?? null, owner?.parentSessionId ?? null],
    );
    return rows.map((row) => row.descriptor);
  }

  async saveState(sessionId: string, state: RunState): Promise<void> {
    await this.db.query(
      `insert into session_state(session_id, state, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (session_id) do update set state = excluded.state, updated_at = now()`,
      [sessionId, JSON.stringify(state)],
    );
    await this.db.query(
      `update sessions set state = $3::jsonb, updated_at = now()
       where session_id = $1 and tenant_id = $2`,
      [sessionId, this.tenantId, JSON.stringify(state)],
    );
  }

  async loadState(sessionId: string): Promise<RunState | undefined> {
    const row = await this.db.one<{ state: RunState }>(
      `select ss.state from session_state ss
       join sessions s on s.session_id = ss.session_id
       where ss.session_id = $1 and s.tenant_id = $2`,
      [sessionId, this.tenantId],
    );
    return row?.state ?? undefined;
  }

  async close(sessionId: string): Promise<void> {
    const descriptor = await this.get(sessionId);
    if (!descriptor) return;
    descriptor.status = "closed";
    descriptor.updatedAtMs = Date.now();
    await this.update(descriptor);
  }
}

export class PgConversationStore implements ConversationStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string,
    private readonly conversationId: string,
  ) {}

  async get(id: string): Promise<ConversationRecord | undefined> {
    if (id !== this.conversationId) return undefined;
    const row = await this.db.one<{
      active_agent_id: string;
      parent_agent_id: string | null;
      updated_at: Date;
    }>(
      `select active_agent_id, parent_agent_id, updated_at
       from conversation_routes where conversation_id = $1`,
      [id],
    );
    if (!row) return undefined;
    return {
      conversationId: id,
      activeAgentId: row.active_agent_id,
      ...(row.parent_agent_id ? { parentAgentId: row.parent_agent_id } : {}),
      createdAtMs: row.updated_at.getTime(),
      updatedAtMs: row.updated_at.getTime(),
    };
  }

  async put(record: ConversationRecord): Promise<void> {
    await this.db.query(
      `insert into conversation_routes(conversation_id, active_agent_id, parent_agent_id, updated_at)
       values ($1, $2, $3, now())
       on conflict (conversation_id) do update
         set active_agent_id = excluded.active_agent_id,
             parent_agent_id = excluded.parent_agent_id,
             updated_at = now()`,
      [record.conversationId, record.activeAgentId, record.parentAgentId ?? null],
    );
    await this.db.query(
      `update conversations set active_agent_id = $2, parent_agent_id = $3, updated_at = now()
       where id = $1 and tenant_id = $4`,
      [record.conversationId, record.activeAgentId, record.parentAgentId ?? null, this.tenantId],
    );
  }
}
