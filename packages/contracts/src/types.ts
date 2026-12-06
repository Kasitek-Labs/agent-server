import type {
  ApprovalPolicy,
  ContextFork,
  HandoffTarget,
  JsonObject,
  JsonSchema,
  RetrievalConfig,
  RunIdentity,
  ToolDefinition,
  ToolAnnotations,
  ToolRisk,
  ToolSource,
} from "kasitek-agent-runtime";
import type { CitationMode } from "../../core/src/knowledge/contracts.js";

export interface ToolConfig {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  kind: "echo" | "http" | "mcp" | "custom";
  execute?: ToolDefinition["execute"];
  source?: ToolSource;
  risk?: ToolRisk;
  connectionId?: string;
  target?: string;
  displayName?: string;
  annotations?: ToolAnnotations;
  url?: string;
  method?: "POST" | "GET" | "PUT" | "PATCH" | "DELETE";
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

export interface AgentVersionConfig {
  instructions: string;
  /** Default user tuning. Lower authority than the agent role. */
  tuning?: string;
  /** Built-in tools enabled for this agent, e.g. "system_health". */
  builtinTools?: readonly string[];
  model: { model: string; provider?: string; maxOutputTokens?: number; temperature?: number };
  tools?: readonly ToolConfig[];
  toolIds?: readonly string[];
  /** How MCP tool catalogs are exposed. Defaults to auto. */
  toolMode?: "auto" | "direct" | "search";
  /** Approval policy for every tool call. */
  approvalPolicy?: ApprovalPolicy;
  /** Maximum catalog tools that can be loaded in one run. Defaults to 20. */
  maxLoadedTools?: number;
  /** Tool names or globs that should always be loaded directly. */
  alwaysLoadTools?: readonly string[];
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
  pending_approvals: Record<string, unknown>[];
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
