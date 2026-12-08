import {
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createOpenAICompatibleFetchAdapter,
  createDelegateTool,
  createKnowledgeSearchTool,
  createSessionTaskTool,
  type AgentDefinition,
  type AgentSessionPort,
  type AgentSessionPolicy,
  type AgentSessionStore,
  type ContextPolicy,
  type ExecutionAdapter,
  type JsonObject,
  type JsonValue,
  type KnowledgePort,
  type ModelProviderPort,
  type RetrievalConfig,
  type RunEvent,
  type RunIdentity,
  type ToolDefinition,
} from "@kasitek/agent-runtime";
import { createHmac } from "node:crypto";
import type { ServerConfig } from "./config.js";
import { createResilientModelProvider } from "./resilience.js";
import { assertSafeToolUrl } from "./security.js";
import type { ToolEffectStore } from "./tool-effects.js";
import type { AgentVersionConfig, DelegateConfig, ToolConfig } from "../../contracts/src/types.js";
import type { CitationMode } from "./knowledge/contracts.js";
import { createWebSearchTools } from "./web-search/tools.js";
import type { WebSearchServicePort } from "./web-search/contracts.js";

export type ModelFactory = (
  config: AgentVersionConfig,
  tenantId: string,
) => ModelProviderPort | Promise<ModelProviderPort>;

export interface ModelProviderOverride {
  apiKey?: string;
  baseUrl?: string;
}

export function createDefaultModelFactory(
  config: ServerConfig,
  resolveProvider?: (tenantId: string) => Promise<ModelProviderOverride | undefined>,
): ModelFactory {
  return async (_agentConfig, tenantId) => {
    const provider = resolveProvider ? await resolveProvider(tenantId) : undefined;
    const apiKey = provider?.apiKey ?? config.model.apiKey;
    const baseUrl = provider?.baseUrl ?? config.model.baseUrl;
    return createResilientModelProvider(
      createOpenAICompatibleFetchAdapter({
        apiKey,
        ...(baseUrl ? { baseUrl } : {}),
      }),
      {
        timeoutMs: config.model.timeoutMs,
        maxRetries: config.model.maxRetries,
        ...(config.model.fallbackModel ? { fallbackModel: config.model.fallbackModel } : {}),
        circuitFailureThreshold: config.model.circuitFailureThreshold,
        circuitCooldownMs: config.model.circuitCooldownMs,
      },
    );
  };
}

function defaultToolRisk(tool: ToolConfig): ToolDefinition["risk"] {
  if (tool.kind === "echo") return "read";
  if (tool.kind !== "http") return undefined;
  const host = (() => {
    try {
      return new URL(tool.url ?? "").hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  if (/(stripe|paypal|checkout|billing|payment)/.test(host)) return "financial";
  if (/(admin|iam|identity|auth0|okta|vault|secrets)/.test(host)) return "admin";
  if (tool.method === "GET") return "read";
  if (tool.method === "DELETE") return "destructive";
  return "write";
}

function toolDefinition(tool: ToolConfig, effectStore?: ToolEffectStore): ToolDefinition {
  const source =
    tool.source ??
    (tool.kind === "mcp" ? "mcp" : tool.kind === "http" ? "http" : "custom");
  const risk = tool.risk ?? defaultToolRisk(tool);
  const base: ToolDefinition = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    source,
    ...(risk ? { risk } : {}),
    displayName: tool.displayName ?? tool.name,
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.target ? { target: tool.target } : {}),
    ...(tool.displayName ? { displayName: tool.displayName } : {}),
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
    ...(tool.requiredGrants ? { requiredGrants: tool.requiredGrants } : {}),
    ...(tool.requiresApproval !== undefined ? { requiresApproval: tool.requiresApproval } : {}),
    ...(tool.timeoutMs !== undefined ? { timeoutMs: tool.timeoutMs } : {}),
    async execute(args, ctx): Promise<JsonValue> {
      if (!effectStore) return invokeTool(tool, args, ctx);
      const key = ctx.idempotencyKey ?? `${ctx.runId}:${ctx.callId}`;
      const claim = await effectStore.begin(tool.name, key, args as JsonValue);
      if (claim.state === "completed") return claim.output;
      const heartbeat = setInterval(() => {
        void effectStore.renew(tool.name, key).catch(() => undefined);
      }, 30_000);
      (heartbeat as unknown as { unref?: () => void }).unref?.();
      try {
        const output = await invokeTool(tool, args, ctx);
        await effectStore.complete(tool.name, key, output);
        return output;
      } catch (error) {
        await effectStore.fail(tool.name, key, error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
  return base;
}

async function invokeTool(
  tool: ToolConfig,
  args: Parameters<ToolDefinition["execute"]>[0],
  ctx: Parameters<ToolDefinition["execute"]>[1],
): Promise<JsonValue> {
      if (tool.execute) return tool.execute(args, ctx);
      if (tool.kind === "echo") return args as JsonValue;
      if (tool.kind === "mcp") {
        throw new Error(`MCP tool "${tool.name}" must be resolved by the MCP adapter`);
      }
      if (!tool.url) throw new Error(`HTTP tool "${tool.name}" requires a url`);
      const target = assertSafeToolUrl(tool.url, tool.allowedHosts);
      const body = JSON.stringify(args);
      const timestamp = String(Date.now());
      const signature = tool.signingSecret
        ? createHmac("sha256", tool.signingSecret)
            .update(`${timestamp}\n${tool.method ?? "POST"}\n${target}\n${body}`)
            .digest("hex")
        : undefined;
      const maxAttempts = Math.max(1, tool.retry?.maxAttempts ?? 1);
      const backoffMs = tool.retry?.backoffMs ?? 100;
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(new Error("tool timeout")), tool.timeoutMs ?? 30_000);
        const signal = AbortSignal.any([ctx.signal, controller.signal]);
        try {
          const response = await fetch(target, {
            method: tool.method ?? "POST",
            headers: {
              "content-type": "application/json",
              ...(tool.authToken ? { authorization: `Bearer ${tool.authToken}` } : {}),
              [tool.idempotencyHeader ?? "idempotency-key"]: ctx.idempotencyKey ?? `${ctx.runId}:${ctx.callId}`,
              "x-run-id": ctx.runId,
              "x-tenant-id": String(ctx.identity.tenantId ?? ""),
              "x-tool-call-id": ctx.callId,
              "x-timestamp": timestamp,
              ...(signature ? { "x-signature": signature } : {}),
            },
            body,
            signal,
          });
          if (response.ok) {
            return (await response.json()) as JsonValue;
          }
          lastError = new Error(`Tool ${tool.name} returned HTTP ${response.status}`);
          if (response.status < 500 && response.status !== 429) throw lastError;
        } catch (error) {
          lastError = error;
          if (ctx.signal.aborted || attempt === maxAttempts) throw error;
        } finally {
          clearTimeout(timeout);
        }
        if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
  throw lastError instanceof Error ? lastError : new Error(`Tool ${tool.name} failed`);
}

export interface SystemHealthPort {
  check(identity: RunIdentity): Promise<JsonObject>;
}

export interface AgentKnowledgeOptions {
  knowledge?: KnowledgePort;
  retrieval?: RetrievalConfig;
  citationMode?: CitationMode;
  knowledgeLimit?: number;
  knowledgeFilter?: JsonObject;
  systemHealth?: SystemHealthPort;
  webSearch?: WebSearchServicePort;
  tenantId?: string;
}

export function buildAgentDefinition(
  agentId: string,
  config: AgentVersionConfig,
  tools: readonly ToolConfig[] = [],
  delegates: readonly DelegateConfig[] = [],
  sessionPort?: AgentSessionPort,
  effectStore?: ToolEffectStore,
  knowledgeOptions?: AgentKnowledgeOptions,
  catalog: readonly ToolConfig[] = [],
  runtimeContext?: ContextPolicy,
): AgentDefinition {
  const definitions: ToolDefinition[] = tools.map((tool) => toolDefinition(tool, effectStore));
  const catalogDefinitions: ToolDefinition[] = catalog.map((tool) => toolDefinition(tool, effectStore));
  if (
    knowledgeOptions?.knowledge &&
    !definitions.some((definition) => definition.name === "search_knowledge")
  ) {
    definitions.push(
      {
        ...createKnowledgeSearchTool(knowledgeOptions.knowledge, {
          ...(knowledgeOptions.knowledgeLimit !== undefined
            ? { limit: knowledgeOptions.knowledgeLimit }
            : {}),
          ...(knowledgeOptions.knowledgeFilter
            ? { filter: knowledgeOptions.knowledgeFilter }
            : {}),
        }),
        source: "builtin",
        risk: "read",
        displayName: "Search knowledge",
      },
    );
  }
  const webToolDefinitions: ToolDefinition[] = [];
  if (knowledgeOptions?.webSearch && knowledgeOptions.tenantId) {
    const webTools = createWebSearchTools(
      knowledgeOptions.webSearch,
      knowledgeOptions.tenantId,
      config.webSearchProvider,
    );
    for (const tool of webTools) {
      if (config.builtinTools?.includes(tool.name) && !definitions.some((entry) => entry.name === tool.name)) {
        definitions.push(tool);
        webToolDefinitions.push(tool);
      }
    }
  }
  const systemHealth = knowledgeOptions?.systemHealth;
  if (config.builtinTools?.includes("system_health") && systemHealth) {
    definitions.push({
      name: "kasitek_service_health",
      description:
        "Checks the live health of the Kasitek agent server, database, execution engine, and MCP connections. Use only for Kasitek infrastructure health. Do not use for Linear project, issue, or document status.",
      source: "builtin",
      risk: "read",
      displayName: "Kasitek service health",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute(_args, ctx) {
        return systemHealth.check(ctx.identity);
      },
    });
  }
  if (sessionPort) {
    for (const delegate of delegates) {
      if (delegate.mode === "session") {
        definitions.push(
          createDelegateTool({
            port: sessionPort,
            agentId: delegate.agentId,
            name: delegate.name ?? `delegate_${delegate.agentId.replace(/[^a-zA-Z0-9_]/g, "_")}`,
            ...(delegate.description ? { description: delegate.description } : {}),
            ...(delegate.context ? { context: delegate.context } : {}),
          }),
        );
      } else {
        const delegateName =
          delegate.name ?? `delegate_${delegate.agentId.replace(/[^a-zA-Z0-9_]/g, "_")}`;
        definitions.push(
          createSessionTaskTool({
            port: sessionPort,
            agentId: delegate.agentId,
            name: delegateName,
            ...(delegate.description ? { description: delegate.description } : {}),
            ...(delegate.context ? { context: delegate.context } : {}),
          }),
        );
      }
    }
  }
  const retrieval = knowledgeOptions?.retrieval ?? config.retrieval;
  const limits = {
    ...((config.limits as Record<string, unknown> | undefined) ?? {}),
    ...(config.maxLoadedTools !== undefined ? { maxLoadedTools: config.maxLoadedTools } : {}),
  };
  const webInstruction =
    webToolDefinitions.length > 0
      ? "\n\nYou have live web access through the directly available web_search and web_fetch tools. Use web_search for current web information and web_fetch to read a page. Do not use search_tools to look for them; they are already loaded."
      : "";
  return {
    id: agentId,
    instructions: `${config.instructions}${webInstruction}`,
    ...(config.tuning ? { tuning: config.tuning } : {}),
    model: config.model,
    tools: definitions,
    ...(catalogDefinitions.length > 0 || webToolDefinitions.length > 0
      ? { toolCatalog: [...catalogDefinitions, ...webToolDefinitions] }
      : {}),
    ...(config.approvalPolicy ? { approvalPolicy: config.approvalPolicy } : {}),
    ...(runtimeContext ?? config.contextPolicy
      ? { context: runtimeContext ?? config.contextPolicy }
      : {}),
    ...(config.handoffs ? { handoffs: config.handoffs } : {}),
    ...(Object.keys(limits).length > 0
      ? { limits: limits as AgentDefinition["limits"] }
      : {}),
    ...(retrieval ? { retrieval } : {}),
  };
}

export function createSessionPort(input: {
  model: ModelProviderPort;
  agents: Record<string, AgentDefinition>;
  store: AgentSessionStore;
  tenantId: string;
  principalId: string;
  grants?: readonly string[];
  policy?: AgentSessionPolicy;
  onEvent?: (event: RunEvent) => void;
  executionAdapter?: ExecutionAdapter;
  knowledge?: KnowledgePort;
}): AgentSessionPort {
  return createLocalAgentSessionPort({
    model: input.model,
    executionAdapter: input.executionAdapter ?? createLocalExecutionAdapter(),
    identity: { tenantId: input.tenantId, principalId: input.principalId, grants: input.grants ?? [] },
    agents: input.agents,
    ...(input.knowledge ? { knowledge: input.knowledge } : {}),
    ...(input.store ? { store: input.store } : {}),
    ...(input.policy ? { policy: input.policy } : {}),
    ...(input.onEvent ? { onEvent: input.onEvent } : {}),
  });
}
