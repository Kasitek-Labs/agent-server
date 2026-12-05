import type { AgentRoleConfig } from "./types.js";

/**
 * Compose the runtime system prompt from structured role fields.
 *
 * Keep this deliberately plain: identity, purpose, and capabilities.
 * Tool names, workflows, knowledge, approval rules, and handoff logic do not
 * belong here. Handoff is a tool/workflow, not a prompt field.
 */
export function composeAgentRole(name: string, role: AgentRoleConfig): string {
  const identity = role.business
    ? `You are ${name}, ${role.role} for ${role.business}.`
    : `You are ${name}, ${role.role}.`;
  const lines = [identity];

  if (role.description?.trim()) {
    lines.push("", role.description.trim());
  }

  lines.push("", `Your job is to ${role.purpose.trim()}.`);

  const capabilities = (role.capabilities ?? []).map((item) => item.trim()).filter(Boolean);
  if (capabilities.length > 0) {
    lines.push("", "You help with:", ...capabilities.map((item) => `- ${item}`));
  }

  return lines.join("\n");
}
