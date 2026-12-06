import type { PendingApproval } from "kasitek-agent-runtime";
import type { ServerConfig } from "../config.js";

export interface ApprovalNotificationContext {
  tenantId: string;
  runId: string;
  agentId?: string;
  conversationId?: string;
  request: PendingApproval;
}

/**
 * Generic approval notification hook.
 *
 * The payload is webhook-native and Slack/Teams compatible through the `text`
 * field. An integration can route it to email or a chat channel without the
 * server owning provider-specific code.
 */
export async function notifyApprovalRequested(
  config: ServerConfig,
  context: ApprovalNotificationContext,
): Promise<void> {
  if (!config.approvalWebhookUrl) return;
  const request = context.request;
  const text =
    `Approval needed: ${request.displayName ?? request.toolName} ` +
    `(${request.risk ?? "write"}) in run ${context.runId}`;
  const response = await fetch(config.approvalWebhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(config.approvalWebhookSecret
        ? { authorization: `Bearer ${config.approvalWebhookSecret}` }
        : {}),
    },
    body: JSON.stringify({
      event: "approval.requested",
      text,
      tenantId: context.tenantId,
      runId: context.runId,
      agentId: context.agentId ?? request.agentId ?? null,
      conversationId: context.conversationId ?? request.conversationId ?? null,
      request,
    }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(`Approval webhook returned ${response.status}`);
  }
}
