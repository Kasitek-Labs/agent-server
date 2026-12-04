import type { AgentVersionConfig, DeploymentRow, RunRow, ToolConfig } from "../../contracts/src/types.js";

export interface AgentRepository {
  createAgent(tenantId: string, name: string): Promise<{ id: string }>;
  getAgent(tenantId: string, id: string): Promise<unknown>;
  listAgents(tenantId: string): Promise<unknown[]>;
}

export interface VersionRepository {
  createVersion(tenantId: string, agentId: string, config: AgentVersionConfig): Promise<{ id: string; version: number }>;
  latestVersion(tenantId: string, agentId: string): Promise<unknown>;
}

export interface RunRepository {
  createRun(input: Omit<RunRow, "created_at" | "updated_at">): Promise<void>;
  getRun(tenantId: string, id: string): Promise<RunRow | undefined>;
}

export interface ToolRepository {
  createTool(tenantId: string, name: string, kind: ToolConfig["kind"], schema: unknown, config: unknown): Promise<{ id: string }>;
  latestVersion(tenantId: string, toolId: string): Promise<unknown>;
}

export interface DeploymentRepository {
  createDeployment(tenantId: string, deployment: Omit<DeploymentRow, "created_at">): Promise<void>;
  resolveDeployment(tenantId: string, id: string): Promise<DeploymentRow | undefined>;
}
