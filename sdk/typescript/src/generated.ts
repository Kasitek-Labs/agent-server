// Generated from docs/openapi.json by scripts/generate-sdk.mjs. Do not edit.

export const openapiOperations = [
  {
    "method": "GET",
    "path": "/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ready",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/agents/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/versions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/deploy",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/tools",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/events/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/runs/{id}/approve",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/sessions/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/messages",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/steer",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/ask",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/wait",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/resume",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/close",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ui",
    "description": null
  },
  {
    "method": "GET",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "POST",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/ui/session",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/quotas",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/quotas",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/outbox",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/outbox/{id}/replay",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/outbox/reclaim",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tenant",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/tenant",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/tenant/export",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/tenant/legal-hold",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/users",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/users/invitations",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/users/invitations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/providers",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/providers",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/providers/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/system",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/health",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/complete",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/upload-sessions/{sessionId}/cancel",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/chunks",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/download",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/reindex",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/jobs",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/jobs/{jobId}/cancel",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/reembed",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/index-versions/{version}/activate",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/search",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/retrieve",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/stats",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/events",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/events/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/evaluate",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/evaluations",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/evaluations/{evaluationId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/feedback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/feedback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/agents/{id}/knowledge-bases",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/agents/{id}/knowledge-bases",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/agents/{id}/knowledge-bases/{kbId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/runs/{id}/activity",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/activity",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/activity/stream",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge/webhooks",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/webhooks",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/knowledge/webhooks/{webhookId}",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/webhooks/{webhookId}/deliveries",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge/retention",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}/documents/{documentId}/acl",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge-bases/{id}/retrieval-logs",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/{id}/compact",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/knowledge/dashboard",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/knowledge-bases/{id}/feedback/{feedbackId}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/knowledge-bases/ensure-default",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/catalogue",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/mcp/connections/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/discover",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/connections/{id}/tools",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/oauth/start",
    "description": null
  },
  {
    "method": "PATCH",
    "path": "/v1/mcp/connections/{id}/oauth/client",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/mcp/connections/{id}/oauth/disconnect",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/oauth/callback",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/mcp/health",
    "description": null
  },
  {
    "method": "GET",
    "path": "/oauth/client-metadata.json",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/models",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals/{id}",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/decide",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approval-policies",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/approval-policies",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approval-dispatch",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approval-dispatch/{id}/replay",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/{id}/decision",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/preview",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/approvals/revoke-all",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/approvals/audit",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/transcript",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/tree",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/fork",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/sessions/{id}/activity",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/sessions/{id}/sessions",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/web-search",
    "description": null
  },
  {
    "method": "PUT",
    "path": "/v1/web-search",
    "description": null
  },
  {
    "method": "POST",
    "path": "/v1/web-search/test",
    "description": null
  },
  {
    "method": "GET",
    "path": "/v1/web-search/usage",
    "description": null
  },
  {
    "method": "DELETE",
    "path": "/v1/web-search/credentials/{provider}",
    "description": null
  }
] as const;

export type OpenAPIOperation = (typeof openapiOperations)[number];
export type OpenAPIPath = OpenAPIOperation["path"];
