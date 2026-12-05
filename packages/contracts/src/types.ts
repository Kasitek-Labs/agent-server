import type {
  ContextFork,
  HandoffTarget,
  JsonObject,
  JsonSchema,
  RetrievalConfig,
  RunIdentity,
  ToolDefinition,
} from "kasitek-agent-runtime";
import type { CitationMode } from "../../core/src/knowledge/contracts.js";

export interface ToolConfig {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  kind: "echo" | "http" | "mcp" | "custom";
  execute?: ToolDefinition["execute"];
  url?: string;
  method?: "POST" | "GET";
  allowedHosts?: readonly string[];
  requiredGrants?: readonly string[];
  requiresApproval?: boolean | ((args: JsonObject, identity: RunIdentity) => boolean);
  timeoutMs?: number;
  secretRef?: string;
  authToken?: string;
  signingSecretRef?: string;
  signingSecret?: string;
  retry?: { maxAttempts?: number; backoffMs?: number };
  idempotencyHeader?: string;
  mcp?: JsonObject;
}

export interface DelegateConfig {
  agentId: string;
  name?: string;
  description?: string;
  mode?: "task" | "session";
  context?: ContextFork;
}

/**
 * Structured, builder-authored agent identity.
 *
 * The API composes `instructions` from these fields. The runtime never needs
 * to parse the composed text back into fields.
 */
export interface AgentRoleConfig {
  /** Short label, e.g. "customer support specialist". */
  role: string;
  /** Business or team the agent represents. */
  business?: string;
  /** One-line summary of the agent. */
  description?: string;
  /** What the agent is for. */
  purpose: string;
  /** Business capabilities, not tool names. */
  capabilities?: readonly string[];
  /** When to hand off, and to whom. */
  escalation?: string;
}

export interface AgentVersionConfig {
  instructions: string;
  /** Structured role fields. When present, `instructions` is composed from them. */
  role?: AgentRoleConfig;
  /** Default user tuning. Lower authority than the agent role. */
  tuning?: string;
  /** Built-in tools enabled for this agent, e.g. "system_health". */
  builtinTools?: readonly string[];
  model: { model: string; provider?: string; maxOutputTokens?: number; temperature?: number };
  tools?: readonly ToolConfig[];
  toolIds?: readonly string[];
  handoffs?: readonly HandoffTarget[];
  delegates?: readonly DelegateConfig[];
  limits?: JsonObject;
  sessionPolicy?: {
    maxDepth?: number;
    maxFanOut?: number;
    maxConcurrentSessions?: number;
    maxHandoffs?: number;
    maxMessageBytes?: number;
    maxMailbox?: number;
    reserveRatio?: number;
    reserveCapTokens?: number;
    delivery?: "next-turn" | "interrupt" | "manual";
    allowedAgentIds?: string[];
  };
  context?: ContextFork;
  metadata?: JsonObject;
  /** Knowledge bases attached directly on the agent version config. */
  knowledgeBaseIds?: readonly string[];
  /** Runtime retrieval configuration (limit, filters, required evidence). */
  retrieval?: RetrievalConfig;
  /** Citation visibility for this agent. */
  citationMode?: CitationMode;
}

export interface AgentRow {
  id: string;
  tenant_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
}

export interface AgentVersionRow {
  id: string;
  agent_id: string;
  version: number;
  config: AgentVersionConfig;
  config_hash: string;
  published: boolean;
  created_at: Date;
}

export interface RunRow {
  id: string;
  tenant_id: string;
  principal_id: string;
  conversation_id: string;
  agent_id: string;
  agent_version_id: string;
  status: string;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  state: Record<string, unknown> | null;
  pending_approval: Record<string, unknown> | null;
  idempotency_key: string | null;
  parent_run_id?: string | null;
  root_run_id?: string | null;
  depth?: number;
  session_id?: string | null;
  session_turn?: number | null;
  created_at: Date;
  updated_at: Date;
}

export interface DeploymentRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  version_id: string;
  name: string;
  created_at: Date;
}
