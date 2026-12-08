import type { McpCatalogueEntry } from "./types.js";

export const MCP_CATALOGUE: readonly McpCatalogueEntry[] = [
  {
    id: "linear",
    name: "Linear",
    description: "Search and manage issues, projects, and cycles.",
    category: "Productivity",
    serverUrl: "https://mcp.linear.app/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://linear.app/docs/mcp",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "L", color: "#5e6ad2" },
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search pages and databases, and create or update content.",
    category: "Productivity",
    serverUrl: "https://mcp.notion.com/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "N", color: "#111111" },
  },
  {
    id: "sentry",
    name: "Sentry",
    description: "Inspect issues, events, traces, and project health.",
    category: "Developer",
    serverUrl: "https://mcp.sentry.dev/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "S", color: "#362d59" },
  },
  {
    id: "atlassian",
    name: "Atlassian",
    description: "Work with Jira, Confluence, and Compass.",
    category: "Developer",
    serverUrl: "https://mcp.atlassian.com/v2/mcp",
    auth: "oauth",
    registration: "auto",
    docsUrl:
      "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server",
    risk: "medium",
    requiresSetup: false,
    icon: { text: "A", color: "#0052cc" },
  },
  {
    id: "stripe",
    name: "Stripe",
    description: "Query payments, customers, invoices, and products.",
    category: "Data & payments",
    serverUrl: "https://mcp.stripe.com",
    auth: "oauth",
    registration: "auto",
    docsUrl: "https://docs.stripe.com/mcp",
    risk: "high",
    requiresSetup: false,
    icon: { text: "S", color: "#635bff" },
  },
  {
    id: "github",
    name: "GitHub",
    description: "Triage issues, pull requests, CI, and repositories.",
    category: "Developer",
    serverUrl: "https://api.githubcopilot.com/mcp/",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl:
      "https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/customize-copilot/extend-copilot-with-tools-and-context/set-up-the-github-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires GitHub Copilot access. Enter a GitHub OAuth app client ID and secret, or use a bearer connection with a personal access token.",
    icon: { text: "G", color: "#24292f" },
  },
  {
    id: "slack",
    name: "Slack",
    description: "Search conversations, read channels, and send messages.",
    category: "Communication",
    serverUrl: "https://mcp.slack.com/mcp",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://docs.slack.dev/ai/slack-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Slack app client ID and secret with the MCP feature enabled.",
    icon: { text: "S", color: "#4a154b" },
  },
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Find, read, and manage Drive files.",
    category: "Productivity",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown here.",
    icon: { text: "D", color: "#4285f4" },
  },
  {
    id: "gmail",
    name: "Gmail",
    description: "Search, read, and compose email.",
    category: "Communication",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown here.",
    icon: { text: "M", color: "#ea4335" },
  },
  {
    id: "google-calendar",
    name: "Google Calendar",
    description: "Read calendars and manage events.",
    category: "Productivity",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.google.com/workspace/guides/configure-mcp-servers",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires a Google Cloud OAuth 2.0 Web application client with “Use this client for an AI-powered agent” enabled. Register the callback URL shown here.",
    icon: { text: "C", color: "#4285f4" },
  },
  {
    id: "asana",
    name: "Asana",
    description: "Manage projects, tasks, and team work.",
    category: "Productivity",
    serverUrl: "https://mcp.asana.com/v2/mcp",
    auth: "oauth",
    registration: "pre_registered",
    docsUrl: "https://developers.asana.com/docs/using-asanas-mcp-server",
    risk: "high",
    requiresSetup: true,
    setupNote: "Requires an Asana app client ID and secret.",
    icon: { text: "A", color: "#f06a6a" },
  },
];

export function catalogueVerification(entry: McpCatalogueEntry): string[] {
  return [
    ...(entry.requiresSetup
      ? ["Create the provider OAuth app and register the callback URL."]
      : []),
    "Connect with OAuth and complete the provider consent screen.",
    "Confirm tools/list returns the expected tools.",
    "Call one read-only tool and verify the result.",
    "Disconnect and reconnect to confirm credentials refresh.",
  ];
}

export function catalogueEntry(id: string): McpCatalogueEntry | undefined {
  return MCP_CATALOGUE.find((entry) => entry.id === id);
}

export function validateCatalogue(entries: readonly McpCatalogueEntry[] = MCP_CATALOGUE): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) problems.push(`duplicate catalogue id: ${entry.id}`);
    ids.add(entry.id);
    if (!entry.name.trim()) problems.push(`${entry.id}: name is required`);
    if (!entry.description.trim()) problems.push(`${entry.id}: description is required`);
    if (!entry.category.trim()) problems.push(`${entry.id}: category is required`);
    if (!entry.icon.text.trim()) problems.push(`${entry.id}: icon text is required`);
    try {
      const url = new URL(entry.serverUrl);
      if (url.protocol !== "https:") problems.push(`${entry.id}: serverUrl must be https`);
      if (!url.pathname || url.pathname === "/") {
        // A root MCP URL is valid, but the endpoint should still be explicit.
      }
    } catch {
      problems.push(`${entry.id}: serverUrl is not a valid URL`);
    }
    if (entry.auth === "oauth" && entry.registration === "pre_registered" && !entry.setupNote) {
      problems.push(`${entry.id}: pre-registered OAuth entries need setupNote`);
    }
    if (entry.requiresSetup && !entry.setupNote) {
      problems.push(`${entry.id}: requiresSetup entries need setupNote`);
    }
  }
  return problems;
}
