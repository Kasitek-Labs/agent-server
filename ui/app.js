const state = {
  csrfToken: "",
  authenticated: false,
  session: null,
  agents: [],
  conversations: [],
  tools: [],
  agent: null,
  agentDetail: null,
  deploymentId: null,
  conversation: null,
  messages: [],
  run: null,
  runId: null,
  activity: null,
  oldestSequence: null,
  pollTimer: null,
  activityOpen: false,
  dialogMode: "create",
  dialogConfig: {},
  saving: false,
  toastTimer: null,
  authConfig: null,
  inviteToken: null,
  provider: null,
  providerPresets: [],
  models: [],
  modelsCurrent: "",
  chatModel: "",
  selectedProviderId: "",
  knowledgeBases: [],
  knowledgeBaseId: null,
  knowledgeDroppedFile: null,
  attachKnowledgeSelection: new Set(),
  attachKnowledgeSearch: "",
  previewKnowledgeBaseId: null,
  collectionPickerMode: "attach",
  uploadDestinationId: null,
  uploadSourceMode: "files",
  createCollectionReturnTo: "attach",
  mcpCatalogue: [],
  mcpConnections: [],
  mcpTab: "catalogue",
  mcpSearch: "",
  mcpDetailId: null,
  mcpDialogCatalogueId: null,
  mcpDialogConnectionId: null,
  mcpIconData: null,
  mcpReconnectNotified: false,
  approvalMode: "ask",
  approvalPolicy: null,
  approvalLocked: false,
  approvalsTab: "pending",
  approvalsCache: [],
  approvalsSelected: new Set(),
  approvalsRisk: "",
};

const $ = (id) => document.getElementById(id);

if (window.DOMPurify) {
  window.DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
}

function renderMarkdownHtml(text) {
  if (!window.marked || !window.DOMPurify) return null;
  try {
    const html = window.marked.parse(String(text ?? ""), {
      gfm: true,
      breaks: true,
    });
    return window.DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_ATTR: ["style"],
    });
  } catch {
    return null;
  }
}

function renderMarkdownBody(container, text) {
  const html = renderMarkdownHtml(text);
  if (html === null) {
    container.textContent = String(text ?? "");
    return;
  }
  container.classList.add("markdown-body");
  container.innerHTML = html;
  for (const table of container.querySelectorAll("table")) {
    const wrap = document.createElement("div");
    wrap.className = "markdown-table-wrap";
    table.replaceWith(wrap);
    wrap.append(table);
  }
}

const ACTIVE_RUN = ["accepted", "queued", "running", "retrying"];
const WAITING_RUN = ["waiting", "paused"];
const TERMINAL_RUN = ["completed", "failed", "cancelled", "handoff"];

function setStatus(text) {
  const value = text || "";
  $("status").textContent =
    state.authenticated && state.session && !value.toLowerCase().includes("signed in")
      ? `signed in as ${state.session.email || state.session.principalId} · ${value}`
      : value;
}

function toast(text) {
  const element = $("toast");
  element.textContent = text;
  element.classList.add("visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => element.classList.remove("visible"), 2600);
}

function shortId(value) {
  return value ? String(value).slice(0, 8) : "";
}

function relativeTime(value) {
  if (!value) return "";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return "";
  const diff = Date.now() - timestamp;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function initial(value, fallback = "") {
  const text = String(value || "").trim();
  return text || fallback;
}

async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && state.csrfToken) {
    headers["x-csrf-token"] = state.csrfToken;
  }
  const response = await fetch(`/ui/api${path}`, {
    method,
    headers,
    credentials: "same-origin",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 401) {
    signOutLocally();
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `HTTP ${response.status}`);
    error.code = payload?.error?.code;
    error.details = payload?.error?.details;
    throw error;
  }
  return payload;
}

function signOutLocally() {
  state.authenticated = false;
  state.csrfToken = "";
  state.session = null;
  stopPolling();
  $("auth").hidden = false;
  $("app").hidden = true;
}

async function signedIn(session) {
  state.authenticated = true;
  state.session = session;
  state.csrfToken = session.csrfToken;
  $("auth").hidden = true;
  $("app").hidden = false;
  const identity = session.email || session.principalId;
  $("status").textContent = `signed in as ${identity} (${session.role}) in ${session.tenantId}`;
  $("sessionInfo").textContent = `${identity} · ${session.role} · ${session.tenantId}`;
  document.body.dataset.workspaceReady = "false";
  await bootWorkspace();
  await handleMcpCallback();
  document.body.dataset.workspaceReady = "true";
}

async function restoreSession() {
  const response = await fetch("/ui/session", { credentials: "same-origin" });
  if (!response.ok) {
    $("auth").hidden = false;
    $("app").hidden = true;
    await loadAuthConfig();
    return;
  }
  await signedIn(await response.json());
}

async function apiKeyLogin(event) {
  event?.preventDefault();
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) {
    $("authError").textContent = "Enter an API key.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ apiKey }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    $("apiKey").value = "";
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

async function emailLogin(event) {
  event?.preventDefault();
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || !password) {
    $("authError").textContent = "Email and password are required.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ email, password }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    $("password").value = "";
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

async function registerAccount(event) {
  event?.preventDefault();
  const email = $("registerEmail").value.trim();
  const password = $("registerPassword").value;
  const name = $("registerName").value.trim();
  if (!email || !password) {
    $("authError").textContent = "Email and password are required.";
    return;
  }
  $("authError").textContent = "";
  try {
    const response = await fetch("/ui/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        email,
        password,
        ...(name ? { name } : {}),
        ...(state.inviteToken ? { inviteToken: state.inviteToken } : {}),
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    await signedIn(payload);
  } catch (error) {
    $("authError").textContent = error.message;
  }
}

function showAuthView(view) {
  $("loginView").hidden = view !== "login";
  $("registerView").hidden = view !== "register";
  $("apiKeyView").hidden = view !== "apiKey";
  $("authError").textContent = "";
  if (view === "register") {
    $("inviteNotice").hidden = !state.inviteToken;
    $("registerEmail").value =
      new URLSearchParams(location.search).get("email") || "";
    setTimeout(() => $("registerName").focus(), 10);
  }
}

async function loadAuthConfig() {
  try {
    const response = await fetch("/ui/auth/config", { credentials: "same-origin" });
    if (response.ok) state.authConfig = await response.json();
  } catch {
    state.authConfig = null;
  }
  const params = new URLSearchParams(location.search);
  state.inviteToken = params.get("invite");
  $("showRegister").hidden = !(state.authConfig?.registrationOpen || state.inviteToken);
  $("registerTitle").textContent = "Create account";
  $("registerButton").textContent = "Create account";
  $("inviteNotice").textContent = "You were invited to this workspace. Create your account below.";
  $("inviteNotice").hidden = true;
  if (state.authConfig?.setupRequired) {
    showAuthView("register");
    $("registerTitle").textContent = "Create owner account";
    $("registerButton").textContent = "Create owner account";
    $("inviteNotice").textContent = "Set up this deployment by creating the workspace owner account.";
    $("inviteNotice").hidden = false;
    $("showRegister").hidden = true;
  } else if (state.inviteToken) {
    showAuthView("register");
    $("inviteNotice").hidden = false;
  }
}

async function logout() {
  try {
    await fetch("/ui/session", {
      method: "DELETE",
      headers: state.csrfToken ? { "x-csrf-token": state.csrfToken } : {},
      credentials: "same-origin",
    });
  } finally {
    closeSystem();
    signOutLocally();
    $("status").textContent = "Signed out.";
  }
}

async function bootWorkspace() {
  await Promise.all([loadAgents(), loadTools(), loadConversations()]);
  await loadMcp().catch(() => undefined);
  await loadProvider().catch(() => undefined);
  await loadModels().catch(() => undefined);
  const params = new URLSearchParams(location.search);
  const requestedConversation = params.get("conversation");
  if (requestedConversation) {
    try {
      await selectConversation(requestedConversation);
      return;
    } catch {
      // fall through to the normal selection
    }
  }
  if (state.agents.length > 0) {
    const active = state.conversation?.active_agent_id
      ? state.agents.find((agent) => agent.id === state.conversation.active_agent_id)
      : state.agents[0];
    await selectAgent(active.id, { loadRecent: true });
  } else {
    openAgentDialog("create");
  }
}

async function loadAgents() {
  const payload = await api("GET", "/v1/agents");
  state.agents = payload.agents || [];
  renderAgents();
}

async function loadTools() {
  const payload = await api("GET", "/v1/tools");
  state.tools = payload.tools || [];
}

async function loadConversations() {
  const payload = await api("GET", "/v1/conversations?limit=50");
  state.conversations = payload.conversations || [];
  renderConversations();
}

function renderAgents() {
  const list = $("agentsList");
  list.innerHTML = "";
  if (state.agents.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-list";
    empty.textContent = "No agents yet.";
    list.appendChild(empty);
    return;
  }
  for (const agent of state.agents) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agent-item" + (state.agent?.id === agent.id ? " active" : "");
    button.dataset.agentId = agent.id;
    button.title = `${agent.name}${agent.model ? ` · ${agent.model}` : ""}`;
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = agent.name;
    button.appendChild(title);
    if (agent.model) {
      const meta = document.createElement("span");
      meta.className = "item-meta";
      meta.textContent = agent.model;
      button.appendChild(meta);
    }
    button.addEventListener("click", () => {
      selectAgent(agent.id, { loadRecent: true }).catch((error) => toast(error.message));
    });
    list.appendChild(button);
  }
}

function renderConversations() {
  const list = $("conversationsList");
  list.innerHTML = "";
  if (state.conversations.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-list";
    empty.textContent = "No chats yet.";
    list.appendChild(empty);
    return;
  }
  for (const conversation of state.conversations) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-item" + (state.conversation?.id === conversation.id ? " active" : "");
    button.dataset.conversationId = conversation.id;
    button.title = `${conversation.first_message || conversation.last_message || "New conversation"} · ${relativeTime(conversation.last_message_at || conversation.updated_at)}`;
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = initial(
      conversation.first_message || conversation.last_message,
      "New conversation",
    ).slice(0, 64);
    button.appendChild(title);
    button.addEventListener("click", () => {
      selectConversation(conversation.id).catch((error) => toast(error.message));
    });
    list.appendChild(button);
  }
}

async function loadAgentDetail(agentId) {
  const detail = await api("GET", `/v1/agents/${agentId}`);
  state.agent = detail.agent;
  state.agentDetail = detail;
  state.deploymentId = detail.deployments?.[0]?.id ?? null;
  $("agentTitle").textContent = state.agent.name;
  if (!state.conversation || state.conversation.active_agent_id !== agentId) {
    state.chatModel = agentDefaultModel();
  }
  renderChatModel();
  $("message").placeholder = `Message ${state.agent.name}...`;
  $("configureAgent").disabled = false;
  renderAgents();
  void loadApprovalPolicy();
  return detail;
}

async function selectAgent(agentId, { loadRecent = false } = {}) {
  await loadAgentDetail(agentId);
  if (!loadRecent) return;
  const conversation = state.conversations.find((item) => item.active_agent_id === agentId);
  if (conversation) {
    await selectConversation(conversation.id);
  } else {
    clearConversation();
  }
}

function clearConversation() {
  state.conversation = null;
  state.messages = [];
  state.run = null;
  state.runId = null;
  state.oldestSequence = null;
  state.chatModel = agentDefaultModel();
  renderChatModel();
  stopPolling();
  renderMessages();
  renderRun();
  renderConversations();
  updateUrl(null);
}

async function selectConversation(conversationId, { updateLocation = true } = {}) {
  const payload = await api("GET", `/v1/conversations/${conversationId}?limit=100`);
  const activeAgentId = payload.conversation.active_agent_id;
  if (!state.agent || state.agent.id !== activeAgentId) {
    await loadAgentDetail(activeAgentId);
  }
  state.conversation = payload.conversation;
  state.chatModel = payload.conversation.model || agentDefaultModel();
  renderChatModel();
  state.messages = payload.messages || [];
  state.oldestSequence = state.messages[0]?.sequence ?? null;
  state.run = payload.latestRun ?? null;
  state.runId = state.run?.id ?? null;
  renderMessages();
  renderRun();
  renderConversations();
  if (updateLocation) updateUrl(conversationId);
  if (state.run && !TERMINAL_RUN.includes(state.run.status)) {
    startPolling();
  } else {
    stopPolling();
  }
  if (state.runId) void startActivityStream(conversationId, state.runId);
  else resetActivity();
  await loadApprovalPolicy();
  void refreshApprovalsBadge();
  scrollToBottom();
}

function wrapUpLabel(reason) {
  return {
    turns: "turn",
    tool_calls: "tool-call",
    input_tokens: "token",
    output_tokens: "token",
    total_tokens: "token",
    cost: "cost",
    duration: "time",
  }[reason] || "working";
}

function renderMessages({ scroll = false } = {}) {
  const transcript = $("transcript");
  transcript.innerHTML = "";
  const messages = state.messages.filter((message) => {
    if (message.role === "assistant" && !String(message.content || "").trim()) return false;
    return true;
  });
  $("emptyState").hidden = messages.length > 0;
  $("loadOlder").hidden = state.messages.length < 100;
  for (const message of messages) {
    const article = document.createElement("article");
    article.className = `message ${message.role === "user" ? "user" : message.role === "tool" ? "tool" : "assistant"}`;
    if (message.role !== "user") {
      const role = document.createElement("div");
      role.className = "message-role";
      role.textContent = message.role === "tool" ? "Tool" : state.agent?.name || "Assistant";
      article.appendChild(role);
    }
    const body = document.createElement("div");
    body.className = message.role === "tool" ? "message-tool" : "message-body";
    if (message.role === "assistant") {
      renderMarkdownBody(body, message.content);
    } else {
      body.textContent = String(message.content ?? "");
    }
    article.appendChild(body);
    if (message.role === "assistant" && message.metadata?.wrapUpReason) {
      const note = document.createElement("div");
      note.className = "message-note";
      note.textContent = `Stopped: ${wrapUpLabel(message.metadata.wrapUpReason)} limit`;
      article.appendChild(note);
    } else if (message.role === "assistant" && message.metadata?.finishReason === "budget") {
      const note = document.createElement("div");
      note.className = "message-note";
      note.textContent = "Stopped early at a working limit";
      article.appendChild(note);
    }
    transcript.appendChild(article);
  }
  if (scroll) scrollToBottom();
}

function renderRun() {
  const run = state.run;
  const chip = $("runChip");
  chip.hidden = !run;
  if (run) {
    chip.textContent = run.status;
    chip.title = run.id;
  }
  const active = run && ACTIVE_RUN.includes(run.status);
  const waiting = run && WAITING_RUN.includes(run.status);
  const canCancel = Boolean(active || waiting);
  $("send").classList.toggle("is-stop", canCancel);
  $("send").setAttribute("aria-label", canCancel ? "Cancel run" : "Send");
  $("send").title = canCancel ? "Cancel run" : "Send";
  $("send").disabled = false;
  $("composerHint").textContent = canCancel ? "Stop to cancel" : "Enter to send";
  const pendingCount = waiting ? run.pending_approvals?.length || 0 : 0;
  $("approval").hidden = !waiting || pendingCount > 0;
  if (!$("approval").hidden) {
    const pending = run?.pending_approvals?.[0];
    if (pending) {
      const args = pending.arguments ? JSON.stringify(pending.arguments) : "";
      const connection = mcpConnectionForToolName(pending.toolName);
      $("approvalDetail").textContent = `${connection ? `${connection.name} · ` : ""}${pending.toolName || "Tool"} ${args}`.trim();
    } else {
      $("approvalDetail").textContent = "This run is waiting for a decision.";
    }
  }
  renderApprovalCards();
  if (run) {
    setStatus(`run ${shortId(run.id)}: ${run.status}`);
  }
  void refreshApprovalsBadge();
  renderActivity();
}

function isRunActive(run = state.run) {
  return Boolean(run && (ACTIVE_RUN.includes(run.status) || WAITING_RUN.includes(run.status)));
}

function emptyActivityState() {
  return {
    conversationId: null,
    rootRunId: null,
    events: [],
    lanes: new Map(),
    seen: new Set(),
    runIds: new Set(),
    sessionIds: new Set(),
    sessionByRun: new Map(),
    cursor: 0,
    source: null,
    collapsed: false,
    expandedRoot: false,
    expanded: new Set(),
    lastEventAt: 0,
    terminal: false,
    reconnect: false,
    closeTimer: null,
  };
}

function stopActivityStream() {
  const activity = state.activity;
  if (!activity) return;
  if (activity.source) {
    activity.source.close();
    activity.source = null;
  }
  if (activity.closeTimer) {
    clearTimeout(activity.closeTimer);
    activity.closeTimer = null;
  }
}

function resetActivity() {
  stopActivityStream();
  state.activity = emptyActivityState();
  $("liveActivity").hidden = true;
  $("liveActivityLanes").replaceChildren();
  $("liveActivityCurrent").hidden = true;
  $("liveActivityToggle").hidden = true;
}

async function startActivityStream(conversationId, rootRunId) {
  if (!conversationId || !rootRunId) {
    resetActivity();
    return;
  }
  stopActivityStream();
  state.activity = emptyActivityState();
  state.activity.conversationId = conversationId;
  state.activity.rootRunId = rootRunId;
  state.activity.runIds.add(rootRunId);
  $("liveActivity").hidden = false;
  $("liveActivityLanes").replaceChildren();
  $("liveActivityCurrent").hidden = true;
  renderActivity();
  try {
    const history = await api(
      "GET",
      `/v1/conversations/${encodeURIComponent(conversationId)}/activity?limit=500`,
    );
    const events = history.events || [];
    for (const event of events) {
      state.activity.cursor = Math.max(state.activity.cursor, Number(event.id) || 0);
    }
    collectActivityTree(events, rootRunId);
    for (const event of events) ingestActivity(event);
    renderActivity();
    const terminal = Boolean(state.run && TERMINAL_RUN.includes(state.run.status));
    if (terminal) {
      state.activity.terminal = true;
      state.activity.collapsed = !state.activity.expandedRoot;
      renderActivity();
    }
    const source = new window.EventSource(
      `/ui/activity/stream?conversationId=${encodeURIComponent(conversationId)}&after=${state.activity.cursor}`,
    );
    state.activity.source = source;
    source.addEventListener("activity", (message) => {
      try {
        ingestActivity(JSON.parse(message.data));
      } catch {
        // Ignore malformed activity frames.
      }
    });
    source.addEventListener("open", () => {
      if (!state.activity) return;
      state.activity.reconnect = false;
      renderActivity();
    });
    source.addEventListener("error", () => {
      if (!state.activity) return;
      state.activity.reconnect = true;
      renderActivity();
    });
    if (terminal && !state.activity.closeTimer) {
      state.activity.closeTimer = setTimeout(() => stopActivityStream(), 2000);
    }
  } catch (error) {
    setStatus(`activity: ${error.message}`);
  }
}

function collectActivityTree(events, rootRunId) {
  const runIds = state.activity.runIds;
  const sessionIds = state.activity.sessionIds;
  runIds.add(rootRunId);
  let changed = true;
  while (changed) {
    changed = false;
    for (const event of events) {
      const data = event.data || {};
      if (
        event.type === "run.delegated" &&
        (runIds.has(data.parentRunId) || runIds.has(event.runId)) &&
        data.childRunId &&
        !runIds.has(data.childRunId)
      ) {
        runIds.add(data.childRunId);
        changed = true;
      }
      if (
        event.runId &&
        event.parentRunId &&
        runIds.has(event.parentRunId) &&
        !runIds.has(event.runId)
      ) {
        runIds.add(event.runId);
        changed = true;
      }
      if (
        event.type === "session.spawned" &&
        data.sessionId &&
        !sessionIds.has(data.sessionId) &&
        (runIds.has(event.runId) || sessionIds.has(data.parentSessionId))
      ) {
        sessionIds.add(data.sessionId);
        if (event.runId) state.activity.sessionByRun.set(event.runId, data.sessionId);
        changed = true;
      }
      if (
        event.sessionId &&
        (runIds.has(event.runId) || sessionIds.has(event.sessionId)) &&
        !sessionIds.has(event.sessionId)
      ) {
        sessionIds.add(event.sessionId);
        changed = true;
      }
    }
  }
}

function ingestActivity(event) {
  const activity = state.activity;
  if (!activity) return;
  const id = String(event.id ?? "");
  if (!id || activity.seen.has(id)) return;
  activity.seen.add(id);
  if (event.conversationId && event.conversationId !== activity.conversationId) return;
  const data = event.data || {};
  let belongs = Boolean(event.runId && activity.runIds.has(event.runId));
  if (!event.runId) belongs = true;
  if (
    event.parentRunId &&
    activity.runIds.has(event.parentRunId) &&
    event.runId
  ) {
    activity.runIds.add(event.runId);
    belongs = true;
  }
  if (
    event.type === "run.delegated" &&
    (activity.runIds.has(data.parentRunId) || activity.runIds.has(event.runId))
  ) {
    if (data.childRunId) activity.runIds.add(data.childRunId);
    belongs = true;
  }
  if (
    event.type === "session.spawned" &&
    (activity.runIds.has(event.runId) || activity.sessionIds.has(data.parentSessionId))
  ) {
    if (data.sessionId) activity.sessionIds.add(data.sessionId);
    if (event.runId && data.sessionId) activity.sessionByRun.set(event.runId, data.sessionId);
    belongs = true;
  }
  if (event.sessionId && activity.sessionIds.has(event.sessionId)) belongs = true;
  if (!belongs) return;
  activity.events.push(event);
  applyActivityEvent(event);
  activity.cursor = Math.max(activity.cursor, Number(id) || 0);
  activity.lastEventAt = Date.now();
  if (
    event.runId === activity.rootRunId &&
    ["run.completed", "run.failed", "run.cancelled"].includes(event.type)
  ) {
    activity.terminal = true;
    activity.collapsed = !activity.expandedRoot;
  }
  renderActivity();
}

function activityLaneKey(event) {
  if (event.sessionId) return `session:${event.sessionId}`;
  const mapped = event.runId ? state.activity.sessionByRun.get(event.runId) : undefined;
  if (mapped) return `session:${mapped}`;
  if (event.runId) return `run:${event.runId}`;
  return `run:${state.activity.rootRunId}`;
}

function activityParentKey(event) {
  const data = event.data || {};
  if (event.sessionId) {
    if (data.parentSessionId) return `session:${data.parentSessionId}`;
    if (event.parentRunId) return `run:${event.parentRunId}`;
    return `run:${state.activity.rootRunId}`;
  }
  if (event.runId && event.runId !== state.activity.rootRunId) {
    return `run:${event.parentRunId || state.activity.rootRunId}`;
  }
  return null;
}

function ensureActivityLane(key, patch) {
  let lane = state.activity.lanes.get(key);
  if (!lane) {
    lane = {
      key,
      parentKey: patch.parentKey ?? null,
      runId: patch.runId,
      sessionId: patch.sessionId,
      agentId: patch.agentId,
      mode: patch.mode,
      status: "running",
      startedAt: patch.startedAt,
      endedAt: null,
      steps: [],
      stepByKey: new Map(),
      error: null,
    };
    state.activity.lanes.set(key, lane);
    return lane;
  }
  if (!lane.parentKey && patch.parentKey) lane.parentKey = patch.parentKey;
  if (patch.agentId) lane.agentId = patch.agentId;
  if (patch.mode) lane.mode = patch.mode;
  if (!lane.runId && patch.runId) lane.runId = patch.runId;
  if (!lane.sessionId && patch.sessionId) lane.sessionId = patch.sessionId;
  if (!lane.startedAt && patch.startedAt) lane.startedAt = patch.startedAt;
  return lane;
}

function addActivityStep(lane, step) {
  const key = step.key || `${step.type}:${Math.random()}`;
  const existing = lane.stepByKey.get(key);
  if (existing) {
    Object.assign(existing, step, {
      startedAt: existing.startedAt || step.startedAt,
    });
    return existing;
  }
  const created = { ...step, key, startedAt: step.startedAt || new Date().toISOString() };
  lane.stepByKey.set(key, created);
  lane.steps.push(created);
  return created;
}

function applyActivityEvent(event) {
  const data = event.data || {};
  const laneKey = activityLaneKey(event);
  const parentKey = activityParentKey(event);
  const agentId = event.agentId || data.childAgentId || data.agentId;
  const lane = ensureActivityLane(laneKey, {
    parentKey,
    runId: event.runId,
    sessionId: event.sessionId,
    agentId,
    mode: data.mode,
    startedAt: event.createdAt,
  });
  if (event.type === "run.delegated") {
    const childKey = `run:${data.childRunId}`;
    ensureActivityLane(childKey, {
      parentKey: laneKey,
      runId: data.childRunId,
      agentId: data.childAgentId,
      startedAt: event.createdAt,
    });
    addActivityStep(lane, {
      key: event.id,
      kind: "child",
      type: event.type,
      summary: `Delegated to ${activityAgentName(data.childAgentId)}`,
      status: "completed",
      startedAt: event.createdAt,
    });
    return;
  }
  if (event.type === "session.spawned") {
    const sessionKey = `session:${data.sessionId}`;
    const oldKey = `run:${event.runId}`;
    const oldLane = state.activity.lanes.get(oldKey);
    const sessionLane = ensureActivityLane(sessionKey, {
      parentKey: data.parentSessionId
        ? `session:${data.parentSessionId}`
        : parentKey || `run:${state.activity.rootRunId}`,
      runId: event.runId,
      sessionId: data.sessionId,
      agentId: data.agentId,
      mode: data.mode,
      startedAt: event.createdAt,
    });
    if (oldLane && oldLane.key !== sessionKey) {
      for (const step of oldLane.steps) addActivityStep(sessionLane, step);
      if (oldLane.startedAt) sessionLane.startedAt = oldLane.startedAt;
      state.activity.lanes.delete(oldLane.key);
    }
    addActivityStep(parentKey ? state.activity.lanes.get(parentKey) || lane : lane, {
      key: event.id,
      kind: "child",
      type: event.type,
      summary: `Started ${activityAgentName(data.agentId)} session`,
      status: "completed",
      startedAt: event.createdAt,
    });
    return;
  }
  switch (event.type) {
    case "tool.requested": {
      const callId = data.callId || event.id;
      addActivityStep(lane, {
        key: `tool:${callId}`,
        kind: "tool",
        type: event.type,
        summary: `Calling ${activityToolName(data.toolName)}`,
        status: "running",
        toolName: data.toolName,
        callId,
        startedAt: event.createdAt,
      });
      break;
    }
    case "tool.completed": {
      const callId = data.callId || event.id;
      const step = lane.stepByKey.get(`tool:${callId}`);
      let detail = "";
      if (data.isError && data.result && typeof data.result === "object" && !Array.isArray(data.result)) {
        const issues = Array.isArray(data.result.issues) ? data.result.issues : [];
        detail = [data.result.error, issues[0]?.message].filter(Boolean).join(": ");
      }
      const summary = data.isError
        ? `${activityToolName(data.toolName)} failed${detail ? `: ${detail}` : ""}`
        : `${activityToolName(data.toolName)} completed`;
      if (step) {
        step.status = data.isError ? "failed" : "completed";
        step.summary = summary;
        step.endedAt = event.createdAt;
        step.durationMs = new Date(event.createdAt).getTime() - new Date(step.startedAt).getTime();
      } else {
        addActivityStep(lane, {
          key: `tool:${callId}`,
          kind: "tool",
          type: event.type,
          summary,
          status: data.isError ? "failed" : "completed",
          toolName: data.toolName,
          callId,
          startedAt: event.createdAt,
        });
      }
      break;
    }
    case "tool.denied":
    case "tool.timed_out":
    case "tool.retried": {
      const callId = data.callId || event.id;
      const step = lane.stepByKey.get(`tool:${callId}`);
      const failed = event.type !== "tool.retried";
      const summary = event.type === "tool.denied"
        ? `${activityToolName(data.toolName)} denied`
        : event.type === "tool.timed_out"
          ? `${activityToolName(data.toolName)} timed out`
          : `Retrying ${activityToolName(data.toolName)}`;
      if (step) {
        step.status = failed ? "failed" : "running";
        step.summary = summary;
      } else {
        addActivityStep(lane, {
          key: `tool:${callId}`,
          kind: "tool",
          type: event.type,
          summary,
          status: failed ? "failed" : "running",
          toolName: data.toolName,
          callId,
          startedAt: event.createdAt,
        });
      }
      break;
    }
    case "tool.catalog.loaded":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Catalog loaded: ${Array.isArray(data.tools) ? data.tools.length : 0} tool${Array.isArray(data.tools) && data.tools.length === 1 ? "" : "s"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "tool.search":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Searching tools: ${data.query || "all"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "tool.loaded":
      addActivityStep(lane, {
        key: event.id,
        kind: "tool",
        type: event.type,
        summary: `Loaded ${Array.isArray(data.tools) ? data.tools.length : 0} tool${Array.isArray(data.tools) && data.tools.length === 1 ? "" : "s"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "run.wrapup_started":
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Wrapping up: ${wrapUpLabel(data.reason)} limit`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "approval.requested":
      lane.status = "waiting";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval requested: ${data.request?.toolName || "tool"}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "approval.decided":
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval ${data.approved ? "approved" : "denied"}${data.autoReviewed ? " by auto-review" : ""}`,
        status: data.approved ? "completed" : "failed",
        startedAt: event.createdAt,
      });
      break;
    case "approval.escalated":
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Approval escalated${data.role ? ` to ${data.role}` : ""}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "approval.expired":
      lane.status = "failed";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: "Approval expired",
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "run.waiting":
      lane.status = "waiting";
      addActivityStep(lane, {
        key: event.id,
        kind: "approval",
        type: event.type,
        summary: `Waiting for approval: ${data.pendingApprovals?.[0]?.toolName || "tool"}`,
        status: "waiting",
        startedAt: event.createdAt,
      });
      break;
    case "run.completed":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: "Completed",
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "run.failed":
      lane.status = "failed";
      lane.error = data.message;
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Failed: ${data.message || "unknown error"}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "run.cancelled":
      lane.status = "cancelled";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "run",
        type: event.type,
        summary: `Cancelled${data.reason ? `: ${data.reason}` : ""}`,
        status: "cancelled",
        startedAt: event.createdAt,
      });
      break;
    case "run.handoff":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Handed off to ${activityAgentName(data.toAgentId)}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "context.retrieval":
      addActivityStep(lane, {
        key: event.id,
        kind: "knowledge",
        type: event.type,
        summary:
          Number(data.knowledgeCount) > 0
            ? `Retrieved ${data.knowledgeCount} knowledge passage${Number(data.knowledgeCount) === 1 ? "" : "s"}`
            : "No knowledge evidence found",
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "context.retrieval_failed":
      addActivityStep(lane, {
        key: event.id,
        kind: "knowledge",
        type: event.type,
        summary: `Knowledge retrieval failed${data.reason ? `: ${data.reason}` : ""}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "session.status": {
      const status = String(data.status || "running");
      lane.status = status === "closed" ? "completed" : status;
      if (["completed", "failed", "cancelled", "closed"].includes(status)) {
        lane.endedAt = event.createdAt;
      }
      break;
    }
    case "session.question":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Asked: ${data.message?.content || "question"}`,
        status: "completed",
        startedAt: event.createdAt,
        question: true,
      });
      break;
    case "session.answer":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Answer: ${data.message?.content || "answer"}`,
        status: "completed",
        startedAt: event.createdAt,
        answer: true,
      });
      break;
    case "session.result":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Result: ${data.message?.content || "completed"}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "session.error":
      lane.status = "failed";
      lane.error = data.message;
      lane.endedAt = event.createdAt;
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Error: ${data.message || "session failed"}`,
        status: "failed",
        startedAt: event.createdAt,
      });
      break;
    case "session.handoff":
      addActivityStep(lane, {
        key: event.id,
        kind: "child",
        type: event.type,
        summary: `Handed off to ${activityAgentName(data.toAgentId)}`,
        status: "completed",
        startedAt: event.createdAt,
      });
      break;
    case "session.closed":
      lane.status = "completed";
      lane.endedAt = event.createdAt;
      break;
    default:
      break;
  }
}

function activityAgentName(agentId) {
  const agent = state.agents.find((item) => item.id === agentId);
  return agent?.name || (agentId ? shortId(agentId) : "Agent");
}

function activityToolName(raw) {
  const value = String(raw || "tool");
  const connection = mcpConnectionForToolName(value);
  if (!connection) return value;
  return `${connection.name} · ${value.replace(/^mcp_[a-f0-9]{8}__/i, "")}`;
}

function activityDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function activityStepIcon(step) {
  if (step.question) return "?";
  if (step.answer) return "↩";
  if (step.kind === "tool") return "⚙";
  if (step.kind === "knowledge") return "▤";
  if (step.kind === "child") return "↳";
  if (step.kind === "approval") return "!";
  if (step.kind === "run") return "●";
  return "•";
}

function activityChildren(parentKey) {
  return [...state.activity.lanes.values()]
    .filter((lane) => lane.parentKey === parentKey)
    .sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));
}

function activityCurrentStep(lanes) {
  const steps = [];
  for (const lane of lanes) {
    for (const step of lane.steps) {
      if (step.status === "running" || step.status === "waiting") steps.push(step);
    }
  }
  steps.sort((left, right) => String(left.startedAt).localeCompare(String(right.startedAt)));
  return steps.at(-1);
}

function renderActivityStep(step, container) {
  const row = document.createElement("div");
  row.className = `activity-step ${step.status || "completed"}`;
  const icon = document.createElement("span");
  icon.className = "activity-step-icon";
  icon.textContent = activityStepIcon(step);
  const text = document.createElement("span");
  text.className = "activity-step-text";
  if (step.question) text.classList.add("activity-step-question");
  if (step.answer) text.classList.add("activity-step-answer");
  text.textContent = step.summary;
  const duration = document.createElement("span");
  duration.className = "activity-step-duration";
  const started = step.startedAt ? new Date(step.startedAt).getTime() : 0;
  const ended = step.endedAt ? new Date(step.endedAt).getTime() : 0;
  if (step.durationMs) duration.textContent = activityDuration(step.durationMs);
  else if (started && ended) duration.textContent = activityDuration(ended - started);
  row.append(icon, text, duration);
  container.append(row);
}

function renderActivityLane(lane, container, depth) {
  if (depth > 8) return;
  const expanded =
    lane.status === "running" ||
    lane.status === "waiting" ||
    state.activity.expanded.has(lane.key);
  const wrap = document.createElement("div");
  wrap.className = "activity-lane";
  wrap.classList.toggle("expanded", expanded);
  const header = document.createElement("button");
  header.type = "button";
  header.className = "activity-lane-header";
  header.setAttribute("aria-expanded", String(expanded));
  const mark = document.createElement("span");
  mark.className = "activity-lane-mark";
  mark.textContent = activityAgentName(lane.agentId).slice(0, 1).toUpperCase();
  const name = document.createElement("span");
  name.className = "activity-lane-name";
  name.textContent = activityAgentName(lane.agentId);
  header.append(mark, name);
  if (lane.mode) {
    const mode = document.createElement("span");
    mode.className = "activity-lane-mode";
    mode.textContent = lane.mode;
    header.append(mode);
  }
  const status = document.createElement("span");
  status.className = `activity-lane-status ${lane.status}`;
  status.textContent = lane.status;
  header.append(status);
  const started = lane.startedAt ? new Date(lane.startedAt).getTime() : 0;
  const ended = lane.endedAt ? new Date(lane.endedAt).getTime() : 0;
  if (started && (ended || lane.status === "running" || lane.status === "waiting")) {
    const duration = document.createElement("span");
    duration.className = "activity-lane-duration";
    duration.textContent = activityDuration((ended || Date.now()) - started);
    header.append(duration);
  }
  const chevron = document.createElement("span");
  chevron.className = "activity-lane-chevron";
  chevron.textContent = "›";
  header.append(chevron);
  header.addEventListener("click", () => {
    if (state.activity.expanded.has(lane.key)) state.activity.expanded.delete(lane.key);
    else state.activity.expanded.add(lane.key);
    renderActivity();
  });
  wrap.append(header);
  const steps = document.createElement("div");
  steps.className = "activity-lane-steps";
  for (const step of lane.steps) renderActivityStep(step, steps);
  wrap.append(steps);
  const children = document.createElement("div");
  children.className = "activity-lane-children";
  for (const child of activityChildren(lane.key)) renderActivityLane(child, children, depth + 1);
  wrap.append(children);
  container.append(wrap);
}

function renderActivity() {
  const activity = state.activity;
  const card = $("liveActivity");
  if (!activity || !activity.rootRunId) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const rootKey = `run:${activity.rootRunId}`;
  const root = ensureActivityLane(rootKey, {
    runId: activity.rootRunId,
    startedAt: activity.events[0]?.createdAt || new Date().toISOString(),
  });
  const lanes = [...activity.lanes.values()];
  const runningLanes = lanes.filter(
    (lane) => lane.status === "running" || lane.status === "waiting",
  );
  const active = runningLanes.length > 0;
  const firstEventAt = activity.events[0]?.createdAt;
  const lastEventAt = activity.events.at(-1)?.createdAt;
  if (firstEventAt) {
    const first = new Date(firstEventAt).getTime();
    const started = root.startedAt ? new Date(root.startedAt).getTime() : 0;
    if (!started || first < started) root.startedAt = firstEventAt;
  }
  if (!active && lastEventAt) {
    const last = new Date(lastEventAt).getTime();
    const ended = root.endedAt ? new Date(root.endedAt).getTime() : 0;
    if (!ended || last > ended) root.endedAt = lastEventAt;
  }
  if (active) activity.collapsed = false;
  else if (!activity.expandedRoot) activity.collapsed = true;
  const failed = root.status === "failed";
  const cancelled = root.status === "cancelled";
  card.classList.toggle("is-complete", !active && !failed && !cancelled);
  card.classList.toggle("is-failed", failed);
  card.classList.toggle("is-cancelled", cancelled);
  const started = root.startedAt ? new Date(root.startedAt).getTime() : 0;
  const ended = root.endedAt ? new Date(root.endedAt).getTime() : active ? Date.now() : 0;
  const duration = started && ended ? activityDuration(ended - started) : "";
  const title = active
    ? runningLanes.some((lane) => lane.status === "waiting")
      ? "Waiting for approval"
      : "Working"
    : failed
      ? "Run failed"
      : cancelled
        ? "Run cancelled"
        : duration
          ? `Worked for ${duration}`
          : "Completed";
  $("liveActivityTitle").textContent = title;
  const stepCount = lanes.reduce((count, lane) => count + lane.steps.length, 0);
  const childCount = lanes.filter((lane) => lane.parentKey && lane.key !== rootKey).length;
  const meta = [
    stepCount ? `${stepCount} step${stepCount === 1 ? "" : "s"}` : "",
    childCount ? `${childCount} subagent${childCount === 1 ? "" : "s"}` : "",
    activity.reconnect ? "reconnecting…" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  $("liveActivityMeta").textContent = meta;
  const current = activityCurrentStep(runningLanes);
  $("liveActivityCurrent").hidden = !active;
  $("liveActivityCurrent").textContent = active
    ? current?.summary || "Thinking…"
    : "";
  const hasSteps = stepCount > 0;
  $("liveActivityToggle").hidden = !hasSteps;
  $("liveActivityToggle").textContent = activity.collapsed ? "Show steps" : "Hide steps";
  $("liveActivityToggle").setAttribute("aria-expanded", String(!activity.collapsed));
  const container = $("liveActivityLanes");
  container.replaceChildren();
  if (!activity.collapsed) {
    for (const step of root.steps) renderActivityStep(step, container);
    for (const child of activityChildren(rootKey)) renderActivityLane(child, container, 1);
  }
  if (active) {
    const chat = $("chatScroll");
    if (chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120) scrollToBottom();
    container.scrollTop = container.scrollHeight;
  }
}

function scrollToBottom() {
  const container = $("chatScroll");
  container.scrollTop = container.scrollHeight;
}

function updateUrl(conversationId) {
  const url = new URL(location.href);
  if (conversationId) url.searchParams.set("conversation", conversationId);
  else url.searchParams.delete("conversation");
  history.replaceState({}, "", url);
}

async function refreshConversation({ scroll = false } = {}) {
  if (!state.conversation) return;
  const payload = await api("GET", `/v1/conversations/${state.conversation.id}?limit=100`);
  state.conversation = payload.conversation;
  state.chatModel = payload.conversation.model || agentDefaultModel();
  renderChatModel();
  state.messages = payload.messages || [];
  state.oldestSequence = state.messages[0]?.sequence ?? null;
  if (!state.run && payload.latestRun) {
    state.run = payload.latestRun;
    state.runId = state.run.id;
  }
  renderMessages({ scroll });
  renderConversations();
}

function startPolling() {
  stopPolling();
  if (!state.runId) return;
  pollRunOnce().catch((error) => toast(error.message));
  state.pollTimer = setInterval(() => {
    pollRunOnce().catch((error) => toast(error.message));
  }, 750);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

async function pollRunOnce() {
  if (!state.runId) return;
  const payload = await api("GET", `/v1/runs/${state.runId}`);
  state.run = payload.run;
  if (
    payload.run.status === "failed" &&
    payload.run.error?.code === "MCP_AUTH_REQUIRED" &&
    !state.mcpReconnectNotified
  ) {
    state.mcpReconnectNotified = true;
    const connection = state.mcpConnections.find(
      (item) => item.id === payload.run.error.connectionId,
    );
    toast(`Reconnect ${connection?.name || "the MCP tool"} in Settings → Tools.`);
  }
  renderRun();
  await refreshConversation();
  if (state.activityOpen) await loadActivity({ quiet: true });
  if (TERMINAL_RUN.includes(payload.run.status)) {
    stopPolling();
    if (state.activity) {
      state.activity.terminal = true;
      state.activity.collapsed = !state.activity.expandedRoot;
      renderActivity();
      if (state.activity.source) {
        state.activity.closeTimer = setTimeout(() => stopActivityStream(), 1500);
      }
    }
    await loadConversations();
  }
}

async function newConversation() {
  state.mcpReconnectNotified = false;
  if (!state.agent) {
    toast("Choose an agent first.");
    return null;
  }
  if (!state.deploymentId) {
    const deployed = await api("POST", `/v1/agents/${state.agent.id}/deploy`, {});
    state.deploymentId = deployed.id;
    await loadAgentDetail(state.agent.id);
  }
  const created = await api("POST", "/v1/conversations", {
    deploymentId: state.deploymentId,
    ...(state.chatModel ? { model: state.chatModel } : {}),
  });
  state.conversations.unshift({
    id: created.id,
    active_agent_id: created.activeAgentId,
    agent_name: state.agent.name,
    deployment_id: state.deploymentId,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    first_message: null,
    last_message: null,
    message_count: 0,
  });
  await selectConversation(created.id);
  setStatus(`conversation ${shortId(created.id)} ready`);
  $("message").focus();
  return created.id;
}

async function sendMessage() {
  if (isRunActive()) return;
  const content = $("message").value.trim();
  if (!content) return;
  state.mcpReconnectNotified = false;
  if (!state.agent) {
    openAgentDialog("create");
    return;
  }
  if (!state.conversation) {
    await newConversation();
    if (!state.conversation) return;
  }
  $("message").value = "";
  autosize();
  try {
    const result = await api("POST", `/v1/conversations/${state.conversation.id}/messages`, {
      content,
      ...(state.chatModel ? { model: state.chatModel } : {}),
    });
    state.runId = result.runId;
    state.run = { id: result.runId, status: result.runStatus || "accepted", pending_approvals: [] };
    renderRun();
    setStatus(`run ${shortId(result.runId)}: ${state.run.status}`);
    await refreshConversation({ scroll: true });
    void startActivityStream(state.conversation.id, result.runId);
    if (TERMINAL_RUN.includes(state.run.status)) {
      await loadActivity({ quiet: true });
      await loadConversations();
    } else {
      startPolling();
    }
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  }
}

const APPROVAL_MODE_LABELS = {
  ask: "Ask for approval",
  auto: "Approve for me",
  full: "Full access",
  custom: "Custom",
};
const APPROVAL_SCOPE_LABELS = {
  session: "This session",
  conversation: "This conversation",
  agent: "This agent",
  connection: "This connection",
  tool: "This tool",
  target: "This target",
  always: "Always",
};

function approvalModeLabel(mode) {
  return APPROVAL_MODE_LABELS[mode] || APPROVAL_MODE_LABELS.ask;
}

function renderApprovalMode() {
  const mode = state.approvalMode || "ask";
  const label = approvalModeLabel(mode);
  $("approvalModeLabel").textContent = label;
  $("approvalModeChip").textContent = label;
  $("approvalModeDot").dataset.mode = mode;
  const locked = Boolean(state.approvalLocked);
  $("approvalModeButton").disabled = locked;
  $("approvalModeChip").disabled = locked;
  $("approvalModeButton").title = locked
    ? "Approval mode is locked by your organization."
    : "Approval mode";
  $("approvalModeLocked").hidden = !locked;
  for (const option of document.querySelectorAll("[data-approval-mode]")) {
    const selected = option.dataset.approvalMode === mode;
    option.classList.toggle("selected", selected);
    option.setAttribute("aria-checked", selected ? "true" : "false");
  }
}

async function loadApprovalPolicy() {
  if (!state.authenticated) return;
  try {
    const payload = await api("GET", "/v1/approval-policies");
    const rows = payload.policies || [];
    const conversationId = state.conversation?.id;
    const agentId = state.agent?.id;
    const row =
      rows.find((item) => item.scope_type === "conversation" && item.scope_id === conversationId) ||
      rows.find((item) => item.scope_type === "agent" && item.scope_id === agentId) ||
      rows.find((item) => item.scope_type === "org") ||
      null;
    state.approvalPolicy = row;
    const lockedOrg = rows.find((item) => item.scope_type === "org" && item.locked === true);
    state.approvalLocked = Boolean(lockedOrg);
    const lockedRow = lockedOrg || null;
    const agentMode = state.agentDetail?.versions?.[0]?.config?.approvalPolicy?.mode;
    state.approvalMode = lockedRow?.mode || row?.mode || agentMode || "ask";
    renderApprovalMode();
  } catch {
    renderApprovalMode();
  }
}

function closeApprovalModeMenu() {
  $("approvalModeMenu").hidden = true;
  $("approvalModeButton").setAttribute("aria-expanded", "false");
}

function toggleApprovalModeMenu() {
  const menu = $("approvalModeMenu");
  const open = menu.hidden;
  menu.hidden = !open;
  $("approvalModeButton").setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    $("approvalModeDefault").checked = false;
    renderApprovalMode();
  }
}

async function persistApprovalPolicy(scopeType, scopeId, mode, rules, autoReview) {
  const payload = {
    scopeType,
    scopeId,
    mode,
    rules: Array.isArray(rules) ? rules : [],
    ...(autoReview ? { autoReview } : {}),
  };
  await api("PUT", "/v1/approval-policies", payload);
}

async function applyApprovalMode(mode, rules) {
  if (state.approvalLocked) {
    toast("Approval mode is locked by your organization.");
    return;
  }
  const scope = state.conversation
    ? { type: "conversation", id: state.conversation.id }
    : state.agent
      ? { type: "agent", id: state.agent.id }
      : null;
  if (!scope) {
    toast("Choose an agent or conversation first.");
    return;
  }
  const effectiveRules = rules ?? state.approvalPolicy?.rules ?? [];
  const autoReview = state.approvalPolicy?.auto_review ?? undefined;
  await persistApprovalPolicy(scope.type, scope.id, mode, effectiveRules, autoReview);
  if ($("approvalModeDefault").checked && scope.type === "conversation" && state.agent) {
    await persistApprovalPolicy("agent", state.agent.id, mode, effectiveRules, autoReview);
  }
  state.approvalMode = mode;
  state.approvalPolicy = {
    ...(state.approvalPolicy || {}),
    scope_type: scope.type,
    scope_id: scope.id,
    mode,
    rules: effectiveRules,
  };
  renderApprovalMode();
  closeApprovalModeMenu();
  toast(`Approval mode: ${approvalModeLabel(mode)}`);
}

async function selectApprovalMode(mode) {
  if (mode === "custom") {
    closeApprovalModeMenu();
    openCustomPolicyDialog();
    return;
  }
  try {
    await applyApprovalMode(mode);
  } catch (error) {
    toast(error.message);
  }
}

function openCustomPolicyDialog() {
  const rules = state.approvalPolicy?.rules ?? [];
  $("customPolicyRules").value = JSON.stringify(rules, null, 2);
  $("customPolicyStatus").textContent = "";
  $("customPolicyDialog").showModal();
}

async function saveCustomPolicy() {
  let rules;
  try {
    rules = JSON.parse($("customPolicyRules").value || "[]");
    if (!Array.isArray(rules)) throw new Error("Rules must be a JSON array.");
  } catch (error) {
    $("customPolicyStatus").textContent = error.message;
    return;
  }
  try {
    await applyApprovalMode("custom", rules);
    $("customPolicyDialog").close();
  } catch (error) {
    $("customPolicyStatus").textContent = error.message;
  }
}

function approvalRisk(risk) {
  return ["read", "write", "destructive", "external", "financial", "admin"].includes(risk)
    ? risk
    : "write";
}

function approvalSourceLabel(source) {
  return {
    mcp: "MCP",
    http: "HTTP",
    builtin: "Built-in",
    custom: "Custom",
    delegation: "Delegation",
    handoff: "Handoff",
  }[source] || source || "Custom";
}

function approvalToolTitle(pending) {
  return pending.displayName || pending.toolName || "Tool call";
}

function approvalWhyText(pending, mode) {
  const parts = [];
  parts.push(`Mode: ${approvalModeLabel(mode)}.`);
  if (pending.reason) parts.push(pending.reason);
  if (pending.matchedRuleId) parts.push(`Matched rule: ${pending.matchedRuleId}.`);
  parts.push(`Risk: ${pending.risk || "write"}.`);
  return parts.join(" ");
}

async function decideApproval(requestId, approved, scope, editedArguments) {
  if (!requestId) {
    return decideWithRun(approved);
  }
  const decision = {
    requestId,
    approved,
    scope: scope || "once",
    ...(editedArguments ? { editedArguments } : {}),
    ...(approved ? {} : { reason: "Denied in the workspace" }),
  };
  try {
    const payload = await api("POST", "/v1/approvals/decide", { decisions: [decision] });
    const result = payload.results?.[0];
    setStatus(`approval ${result?.status || (approved ? "approved" : "denied")}`);
    await pollRunOnce();
    if (isRunActive()) startPolling();
    await refreshApprovalsBadge();
    if (!$("approvalsDialog").open) startPolling();
  } catch (error) {
    toast(error.message);
    await refreshApprovalsBadge();
  }
}

async function decideWithRun(approved) {
  if (!state.runId) return;
  try {
    const payload = await api("POST", `/v1/runs/${state.runId}/approve`, {
      approved,
      ...(approved ? {} : { reason: "Denied in the workspace" }),
    });
    setStatus(`run ${shortId(state.runId)}: ${payload.status}`);
    await pollRunOnce();
    startPolling();
    await refreshApprovalsBadge();
  } catch (error) {
    toast(error.message);
  }
}

async function decideAllApprovals(approved) {
  const pendings = state.run?.pending_approvals || [];
  if (pendings.length === 0) return;
  const decisions = pendings.map((pending) => ({
    requestId: pending.requestId || pending.opId,
    approved,
    scope: "once",
    ...(approved ? {} : { reason: "Denied in the workspace" }),
  }));
  try {
    await api("POST", "/v1/approvals/decide", { decisions });
    setStatus(`run ${shortId(state.runId)}: ${approved ? "approved" : "denied"} ${decisions.length} action${decisions.length === 1 ? "" : "s"}`);
    await pollRunOnce();
    startPolling();
    await refreshApprovalsBadge();
  } catch (error) {
    toast(error.message);
  }
}

function buildApprovalCard(pending, index) {
  const mode = state.approvalMode || "ask";
  const requestId = pending.requestId || pending.opId;
  const risk = approvalRisk(pending.risk);
  const connection = mcpConnectionForToolName(pending.toolName);
  const card = document.createElement("section");
  card.className = "approval-card";
  card.dataset.requestId = requestId;
  card.dataset.risk = risk;

  const head = document.createElement("div");
  head.className = "approval-card-head";
  const title = document.createElement("div");
  title.className = "approval-card-title";
  const kicker = document.createElement("strong");
  kicker.textContent = index === 0 ? "Approval needed" : `Approval needed (${index + 1})`;
  const action = document.createElement("div");
  action.className = "approval-card-action";
  action.textContent = approvalToolTitle(pending);
  const sub = document.createElement("div");
  sub.className = "approval-card-sub";
  sub.textContent = [connection?.name, pending.target].filter(Boolean).join(" · ") || "Tool call";
  title.append(kicker, action, sub);
  const badges = document.createElement("div");
  badges.className = "approval-card-badges";
  const source = document.createElement("span");
  source.className = "approval-pill source";
  source.dataset.source = pending.source || "custom";
  source.textContent = approvalSourceLabel(pending.source);
  const riskBadge = document.createElement("span");
  riskBadge.className = `approval-pill risk-${risk}`;
  riskBadge.dataset.risk = risk;
  riskBadge.textContent = risk;
  badges.append(source, riskBadge);
  if (pending.target) {
    const target = document.createElement("span");
    target.className = "approval-pill";
    target.textContent = pending.target;
    badges.appendChild(target);
  }
  head.append(title, badges);

  const why = document.createElement("div");
  why.className = "approval-card-why";
  why.textContent = approvalWhyText(pending, mode);

  const args = document.createElement("details");
  const argsSummary = document.createElement("summary");
  argsSummary.textContent = "Arguments";
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(pending.arguments || {}, null, 2);
  args.append(argsSummary, pre);

  const explanation = document.createElement("details");
  const explanationSummary = document.createElement("summary");
  explanationSummary.textContent = "Why am I seeing this?";
  const explanationBody = document.createElement("p");
  explanationBody.className = "approval-card-sub";
  explanationBody.textContent =
    `${pending.toolName} is ${risk} risk from ${approvalSourceLabel(pending.source)}. ` +
    approvalWhyText(pending, mode);
  explanation.append(explanationSummary, explanationBody);

  const actions = document.createElement("div");
  actions.className = "approval-card-actions";
  const deny = document.createElement("button");
  deny.type = "button";
  deny.className = "btn secondary";
  deny.dataset.action = "deny";
  deny.textContent = "Deny";
  deny.addEventListener("click", () => decideApproval(requestId, false));

  const allowOnce = document.createElement("button");
  allowOnce.type = "button";
  allowOnce.className = "btn primary";
  allowOnce.dataset.action = "allow-once";
  allowOnce.textContent = "Allow once";
  allowOnce.addEventListener("click", () => decideApproval(requestId, true, "once"));

  const scopeWrap = document.createElement("span");
  scopeWrap.className = "approval-scope-wrap";
  const scopeSelect = document.createElement("select");
  scopeSelect.className = "approval-scope";
  scopeSelect.setAttribute("aria-label", "Approval scope");
  const scopes = (pending.scopes || ["once"]).filter((scope) => scope !== "once");
  if (scopes.length === 0) scopes.push("always");
  for (const scope of scopes) {
    const option = document.createElement("option");
    option.value = scope;
    option.textContent = APPROVAL_SCOPE_LABELS[scope] || scope;
    scopeSelect.appendChild(option);
  }
  const allowScope = document.createElement("button");
  allowScope.type = "button";
  allowScope.className = "btn secondary";
  allowScope.dataset.action = "allow-scope";
  allowScope.textContent = "Always allow";
  allowScope.addEventListener("click", () =>
    decideApproval(requestId, true, scopeSelect.value),
  );
  scopeWrap.append(scopeSelect, allowScope);

  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "btn secondary";
  edit.dataset.action = "edit";
  edit.textContent = "Edit arguments";
  const editWrap = document.createElement("div");
  editWrap.className = "approval-edit";
  editWrap.hidden = true;
  const editArea = document.createElement("textarea");
  editArea.setAttribute("aria-label", "Edited arguments");
  editArea.value = JSON.stringify(pending.arguments || {}, null, 2);
  const editActions = document.createElement("div");
  editActions.className = "approval-edit-actions";
  const saveEdit = document.createElement("button");
  saveEdit.type = "button";
  saveEdit.className = "btn primary";
  saveEdit.dataset.action = "allow-edited";
  saveEdit.textContent = "Allow with edits";
  saveEdit.addEventListener("click", async () => {
    let parsed;
    try {
      parsed = JSON.parse(editArea.value || "{}");
    } catch {
      toast("Arguments must be valid JSON.");
      return;
    }
    await decideApproval(requestId, true, "once", parsed);
  });
  const cancelEdit = document.createElement("button");
  cancelEdit.type = "button";
  cancelEdit.className = "btn secondary";
  cancelEdit.textContent = "Cancel";
  cancelEdit.addEventListener("click", () => {
    editWrap.hidden = true;
  });
  editActions.append(saveEdit, cancelEdit);
  editWrap.append(editArea, editActions);
  edit.addEventListener("click", () => {
    editWrap.hidden = !editWrap.hidden;
    if (!editWrap.hidden) editArea.focus();
  });

  actions.append(deny, allowOnce, scopeWrap, edit);
  card.append(head, why, args, explanation, actions, editWrap);
  return card;
}

function renderApprovalCards() {
  const container = $("inlineApprovals");
  container.replaceChildren();
  const waiting = state.run && WAITING_RUN.includes(state.run.status);
  const pendings = waiting ? state.run.pending_approvals || [] : [];
  container.hidden = pendings.length === 0;
  if (pendings.length === 0) return;
  if (pendings.length > 1) {
    const bulk = document.createElement("div");
    bulk.className = "approval-card-actions";
    const approveAll = document.createElement("button");
    approveAll.type = "button";
    approveAll.className = "btn primary";
    approveAll.textContent = `Approve all ${pendings.length}`;
    approveAll.addEventListener("click", () => decideAllApprovals(true));
    const denyAll = document.createElement("button");
    denyAll.type = "button";
    denyAll.className = "btn secondary";
    denyAll.textContent = "Deny all";
    denyAll.addEventListener("click", () => decideAllApprovals(false));
    const inbox = document.createElement("button");
    inbox.type = "button";
    inbox.className = "btn secondary";
    inbox.textContent = "Open inbox";
    inbox.addEventListener("click", () => openApprovalsInbox("pending"));
    bulk.append(approveAll, denyAll, inbox);
    container.appendChild(bulk);
  }
  pendings.forEach((pending, index) => {
    container.appendChild(buildApprovalCard(pending, index));
  });
}

async function refreshApprovalsBadge() {
  try {
    const payload = await api("GET", "/v1/approvals?status=pending&limit=200");
    const count = Array.isArray(payload.approvals) ? payload.approvals.length : 0;
    const badge = $("approvalsBadge");
    badge.textContent = String(count);
    badge.hidden = count === 0;
    return count;
  } catch {
    return 0;
  }
}

function openApprovalsInbox(tab = "pending") {
  state.approvalsTab = tab;
  $("approvalsStatus").textContent = "";
  $("approvalsDialog").showModal();
  void loadApprovals();
}

async function loadApprovals() {
  const tab = state.approvalsTab || "pending";
  $("approvalsTabPending").classList.toggle("active", tab === "pending");
  $("approvalsTabHistory").classList.toggle("active", tab === "history");
  $("approvalsToolbar").hidden = tab !== "pending";
  state.approvalsSelected = new Set();
  try {
    const risk = state.approvalsRisk ? `&risk=${encodeURIComponent(state.approvalsRisk)}` : "";
    const payload = await api("GET", `/v1/approvals?status=${tab === "pending" ? "pending" : "history"}&limit=200${risk}`);
    state.approvalsCache = payload.approvals || [];
    renderApprovals();
  } catch (error) {
    $("approvalsStatus").textContent = error.message;
  }
}

function approvalStatusClass(status) {
  return ["pending", "approved", "denied", "expired"].includes(status) ? status : "pending";
}

function renderApprovals() {
  const list = $("approvalsList");
  list.replaceChildren();
  const rows = state.approvalsCache || [];
  const pendingTab = (state.approvalsTab || "pending") === "pending";
  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "dialog-note";
    empty.textContent = pendingTab ? "No pending approvals." : "No approval history yet.";
    list.appendChild(empty);
    $("approvalsStatus").textContent = "";
    updateApprovalSelection();
    return;
  }
  for (const approval of rows) {
    const row = document.createElement("div");
    row.className = "approval-row";
    row.dataset.approvalId = approval.id;
    const head = document.createElement("div");
    head.className = "approval-row-head";
    const title = document.createElement("div");
    title.className = "approval-row-title";
    if (pendingTab) {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "approval-select";
      check.value = approval.id;
      check.addEventListener("change", () => {
        if (check.checked) state.approvalsSelected.add(approval.id);
        else state.approvalsSelected.delete(approval.id);
        updateApprovalSelection();
      });
      title.appendChild(check);
    }
    const name = document.createElement("strong");
    name.textContent = approval.display_name || approval.tool_name || "Tool call";
    title.appendChild(name);
    const pill = document.createElement("span");
    pill.className = `approval-pill approval-status-pill ${approvalStatusClass(approval.status)}`;
    pill.textContent = approval.status;
    const risk = document.createElement("span");
    risk.className = `approval-pill risk-${approvalRisk(approval.risk)}`;
    risk.textContent = approval.risk || "write";
    head.append(title, pill);

    const meta = document.createElement("div");
    meta.className = "approval-row-meta";
    const parts = [
      approval.agent_name || "Agent",
      approval.conversation_id ? `chat ${shortId(approval.conversation_id)}` : "",
      approval.run_id ? `run ${shortId(approval.run_id)}` : "",
      approval.created_at ? relativeTime(approval.created_at) : "",
    ].filter(Boolean);
    meta.textContent = parts.join(" · ");

    const actions = document.createElement("div");
    actions.className = "approval-row-actions";
    if (pendingTab) {
      const allow = document.createElement("button");
      allow.type = "button";
      allow.className = "btn primary";
      allow.dataset.action = "inbox-allow";
      allow.textContent = "Allow once";
      allow.addEventListener("click", () =>
        decideInboxApproval([approval.request_id], true),
      );
      const deny = document.createElement("button");
      deny.type = "button";
      deny.className = "btn secondary";
      deny.dataset.action = "inbox-deny";
      deny.textContent = "Deny";
      deny.addEventListener("click", () =>
        decideInboxApproval([approval.request_id], false),
      );
      actions.append(allow, deny);
    } else {
      const details = document.createElement("div");
      details.className = "approval-row-meta";
      const decision = [
        approval.decision_scope ? `scope ${approval.decision_scope}` : "",
        approval.decided_by ? `by ${shortId(approval.decided_by)}` : "",
        approval.auto_reviewed ? "auto-reviewed" : "",
        approval.decision_reason || approval.reason || "",
      ].filter(Boolean);
      details.textContent = decision.join(" · ");
      row.appendChild(details);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.className = "btn secondary";
    open.textContent = "Open";
    open.addEventListener("click", () => {
      $("approvalsDialog").close();
      if (approval.conversation_id) void selectConversation(approval.conversation_id);
    });
    actions.appendChild(open);
    row.append(head, meta, actions);
    list.appendChild(row);
  }
  $("approvalsStatus").textContent = `${rows.length} ${pendingTab ? "pending" : "historical"} approval${rows.length === 1 ? "" : "s"}`;
  updateApprovalSelection();
}

function updateApprovalSelection() {
  const count = state.approvalsSelected?.size || 0;
  $("approvalsApproveSelected").disabled = count === 0;
  $("approvalsDenySelected").disabled = count === 0;
  $("approvalsSelectAll").checked = count > 0 && count === (state.approvalsCache || []).length;
}

async function decideInboxApproval(requestIds, approved) {
  const ids = (requestIds || []).filter(Boolean);
  if (ids.length === 0) return;
  const decisions = ids.map((requestId) => ({
    requestId,
    approved,
    scope: "once",
    ...(approved ? {} : { reason: "Denied in the approval inbox" }),
  }));
  try {
    await api("POST", "/v1/approvals/decide", { decisions });
    state.approvalsSelected = new Set();
    await loadApprovals();
    await refreshApprovalsBadge();
    await loadConversations();
    toast(`${approved ? "Approved" : "Denied"} ${ids.length} action${ids.length === 1 ? "" : "s"}`);
  } catch (error) {
    $("approvalsStatus").textContent = error.message;
  }
}

async function decideSelectedApprovals(approved) {
  const ids = [...(state.approvalsSelected || [])];
  const rows = state.approvalsCache || [];
  const requestIds = rows
    .filter((row) => ids.includes(row.id))
    .map((row) => row.request_id);
  await decideInboxApproval(requestIds, approved);
}

async function decide(approved) {
  const pending = state.run?.pending_approvals?.[0];
  const requestId = pending?.requestId || pending?.opId;
  await decideApproval(requestId, approved, "once");
}

async function cancelRun() {
  if (!state.runId) return;
  try {
    await api("POST", `/v1/runs/${state.runId}/cancel`, { reason: "Cancelled in the workspace" });
    if (state.activity) {
      state.activity.terminal = true;
      state.activity.collapsed = true;
      state.activity.expandedRoot = false;
      renderActivity();
    }
    await pollRunOnce();
    setStatus(`run ${shortId(state.runId)}: cancelled`);
  } catch (error) {
    toast(error.message);
  }
}

async function loadOlder() {
  if (!state.conversation || !state.oldestSequence) return;
  const payload = await api(
    "GET",
    `/v1/conversations/${state.conversation.id}?limit=100&before=${state.oldestSequence}`,
  );
  const older = payload.messages || [];
  if (older.length === 0) {
    $("loadOlder").hidden = true;
    return;
  }
  state.oldestSequence = older[0]?.sequence ?? state.oldestSequence;
  const container = $("chatScroll");
  const previousHeight = container.scrollHeight;
  state.messages = [...older, ...state.messages];
  renderMessages();
  container.scrollTop = container.scrollHeight - previousHeight;
}

function showAgentTab(tab) {
  for (const button of document.querySelectorAll(".agent-tab")) {
    const active = button.dataset.agentTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  }
  for (const panel of document.querySelectorAll(".agent-panel")) {
    panel.hidden = panel.dataset.agentPanel !== tab;
  }
}

const DEFAULT_INSTRUCTIONS =
  "You are a helpful assistant. Your job is to help the user with their request. Be clear, direct, and concise.";
const DEFAULT_TUNING = [
  "- Reply in the user's language.",
  "- Keep answers concise unless the user asks for detail.",
  "- Use a direct, friendly tone.",
  "- Use the user's timezone for dates and times.",
].join("\n");

function populateAgentRole(config, isNew) {
  $("instructions").value = config.instructions || (isNew ? DEFAULT_INSTRUCTIONS : "");
  $("agentTuning").value = config.tuning || (isNew ? DEFAULT_TUNING : "");
}

let agentModelMenu = null;
let chatModelMenu = null;

async function loadModels() {
  if (state.models.length > 0) return state.models;
  try {
    const payload = await api("GET", "/v1/models");
    state.models = Array.isArray(payload.models) ? payload.models : [];
    state.modelsCurrent = payload.current || "";
  } catch {
    state.models = [];
    state.modelsCurrent = "";
  }
  agentModelMenu?.refresh();
  chatModelMenu?.refresh();
  renderChatModel();
  return state.models;
}

function modelLabel(model) {
  return model.name ? `${model.name} — ${model.id}` : model.id;
}

function createModelMenu({ button, menu, search, options, label, allowCustom = false, onSelect, onCustom }) {
  let selected = "";
  let query = "";

  const instance = {
    get selected() {
      return selected;
    },
    setSelected(value) {
      selected = String(value || "");
      updateLabel();
    },
    refresh() {
      render();
    },
    open() {
      menu.hidden = false;
      button.setAttribute("aria-expanded", "true");
      search.value = "";
      query = "";
      render();
      setTimeout(() => search.focus(), 10);
    },
    close() {
      menu.hidden = true;
      button.setAttribute("aria-expanded", "false");
    },
    toggle() {
      if (menu.hidden) instance.open();
      else instance.close();
    },
  };

  function updateLabel() {
    label.textContent = selected || "Choose model";
    button.title = selected ? `Model: ${selected}` : "Choose model";
  }

  function render() {
    options.innerHTML = "";
    const needle = query.trim().toLowerCase();
    const matches = state.models.filter(
      (model) =>
        !needle ||
        model.id.toLowerCase().includes(needle) ||
        String(model.name || "").toLowerCase().includes(needle),
    );
    const selectedInList = matches.some((model) => model.id === selected);
    if (selected && !selectedInList && (!needle || selected.toLowerCase().includes(needle))) {
      const current = state.models.find((model) => model.id === selected);
      options.appendChild(optionRow(current || { id: selected }, true));
    }
    const free = matches.filter((model) => model.free);
    const paid = matches.filter((model) => !model.free);
    if (free.length > 0) appendGroup("Free", free);
    if (paid.length > 0) appendGroup("Paid", paid);
    if (free.length === 0 && paid.length === 0 && !allowCustom) {
      const empty = document.createElement("div");
      empty.className = "muted-text";
      empty.textContent = needle ? `No model matches “${query.trim()}”.` : "No models available.";
      options.appendChild(empty);
    }
    if (allowCustom) {
      const custom = document.createElement("button");
      custom.type = "button";
      custom.className = "provider-option";
      custom.dataset.modelId = "__custom__";
      const name = document.createElement("span");
      name.className = "provider-option-name";
      name.textContent = "Custom model…";
      custom.appendChild(name);
      custom.addEventListener("click", () => {
        instance.close();
        onCustom?.();
      });
      options.appendChild(custom);
    }
  }

  function appendGroup(name, models) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = name;
    options.appendChild(group);
    for (const model of models) options.appendChild(optionRow(model));
  }

  function optionRow(model, current = false) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "provider-option" + (model.id === selected ? " active" : "");
    row.dataset.modelId = model.id;
    const name = document.createElement("span");
    name.className = "provider-option-name";
    name.textContent = modelLabel(model);
    row.appendChild(name);
    if (current || model.free) {
      const tag = document.createElement("small");
      tag.textContent = current ? "current" : "free";
      row.appendChild(tag);
    }
    row.addEventListener("click", () => {
      instance.setSelected(model.id);
      instance.close();
      onSelect?.(model.id);
    });
    return row;
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    instance.toggle();
  });
  button.addEventListener("keydown", (event) => {
    if (event.key === "Escape") instance.close();
  });
  search.addEventListener("input", () => {
    query = search.value;
    render();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") instance.close();
  });
  updateLabel();
  return instance;
}

function agentDefaultModel() {
  return (
    state.agentDetail?.versions?.[0]?.config?.model?.model ||
    state.provider?.model ||
    state.modelsCurrent ||
    ""
  );
}

function renderChatModel() {
  const model = state.chatModel || state.conversation?.model || agentDefaultModel();
  state.chatModel = model;
  chatModelMenu?.setSelected(model);
  $("chatModelButton").disabled = !state.agent;
  $("chatModelButton").title = model ? `Model: ${model}` : "Choose model";
}

async function selectChatModel(model) {
  const value = String(model || "").trim();
  if (!value) return;
  state.chatModel = value;
  chatModelMenu?.setSelected(value);
  if (!state.conversation) return;
  const conversationId = state.conversation.id;
  try {
    await api("PATCH", `/v1/conversations/${conversationId}`, { model: value });
    if (state.conversation?.id === conversationId) state.conversation.model = value;
  } catch (error) {
    toast(error.message);
  }
}

function useChatCustomModel() {
  const value = $("chatModelCustomInput").value.trim();
  if (!value) return;
  $("chatModelCustom").hidden = true;
  $("chatModelCustomInput").value = "";
  chatModelMenu?.setSelected(value);
  void selectChatModel(value);
}

function bindModelMenus() {
  agentModelMenu = createModelMenu({
    button: $("modelPickerButton"),
    menu: $("modelPickerMenu"),
    search: $("modelSearch"),
    options: $("modelOptions"),
    label: $("modelPickerLabel"),
    allowCustom: true,
    onSelect: (model) => {
      $("model").value = model;
      $("model").hidden = true;
    },
    onCustom: () => {
      $("model").hidden = false;
      $("model").value = "";
      $("model").focus();
      $("modelPickerLabel").textContent = "Custom model";
    },
  });
  chatModelMenu = createModelMenu({
    button: $("chatModelButton"),
    menu: $("chatModelMenu"),
    search: $("chatModelSearch"),
    options: $("chatModelOptions"),
    label: $("chatModelLabel"),
    allowCustom: true,
    onSelect: (model) => {
      $("chatModelCustom").hidden = true;
      void selectChatModel(model);
    },
    onCustom: () => {
      $("chatModelCustom").hidden = false;
      $("chatModelCustomInput").value = "";
      $("chatModelCustomInput").focus();
    },
  });
  $("chatModelCustomUse").addEventListener("click", useChatCustomModel);
  $("chatModelCustomInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      useChatCustomModel();
    }
  });
  $("model").addEventListener("input", () => {
    const value = $("model").value.trim();
    $("modelPickerLabel").textContent = value || "Custom model";
  });
}

function openAgentDialog(mode) {
  state.dialogMode = mode;
  const editing = mode === "edit" && state.agent && state.agentDetail;
  const config = editing ? structuredClone(state.agentDetail.versions?.[0]?.config || {}) : {};
  state.dialogConfig = config;
  $("agentDialogTitle").textContent = editing ? `Configure ${state.agent.name}` : "New agent";
  $("agentName").value = editing ? state.agent.name : "";
  populateAgentRole(config, !editing);
  const currentModel = config.model?.model || state.provider?.model || state.modelsCurrent || "";
  $("model").value = currentModel;
  $("model").hidden = true;
  $("modelPickerLabel").textContent = currentModel || "Choose model";
  agentModelMenu?.setSelected(currentModel);
  loadModels().then(() => {
    const value = $("model").value.trim();
    if (state.models.length === 0) {
      $("model").hidden = false;
      $("model").value = value || currentModel;
      $("modelPickerLabel").textContent = value || currentModel || "Custom model";
    } else if (!value || state.models.some((model) => model.id === value)) {
      $("model").hidden = true;
      agentModelMenu?.setSelected(value);
    } else {
      $("model").hidden = false;
      $("modelPickerLabel").textContent = value;
    }
  });
  $("maxTurns").value = config.limits?.maxTurns ?? "";
  $("maxTotalTokens").value = config.limits?.maxTotalTokens ?? "";
  $("toolMode").value = config.toolMode || "auto";
  $("maxLoadedTools").value = config.maxLoadedTools ?? "";
  $("createAgent").textContent = editing ? "Save changes" : "Create agent";
  $("agentDialogNote").textContent = editing
    ? "Saved changes apply to new chats."
    : "The agent is deployed and ready to chat.";
  renderToolChoices();
  renderDelegationChoices();
  $("agentKnowledgeTab").hidden = !editing;
  showAgentTab("basics");
  if (editing) {
    renderAgentKnowledgeChoices();
    loadAgentKnowledgeBases()
      .then(() => renderAgentKnowledgeChoices())
      .catch((error) => setAgentKnowledgeStatus(error.message));
  } else {
    updateAgentKnowledgeSummary();
  }
  if (!$("agentDialog").open) $("agentDialog").showModal();
  setTimeout(() => $("agentName").focus(), 10);
}

function closeAgentDialog() {
  if ($("agentDialog").open) $("agentDialog").close();
}

function mcpAuthLabel(type) {
  if (type === "oauth") return "OAuth";
  if (type === "bearer") return "API key";
  return "No authentication";
}

function mcpStatusBadge(status) {
  const span = document.createElement("span");
  span.className = `mcp-status mcp-status-${String(status || "pending").replace(/[^a-z_]/g, "")}`;
  span.textContent = String(status || "pending").replace(/_/g, " ");
  return span;
}

function mcpEntryFor(connection) {
  if (!connection) return undefined;
  return (
    state.mcpCatalogue.find((entry) => entry.id === connection.catalogue_id) ||
    state.mcpCatalogue.find(
      (entry) => String(entry.name).toLowerCase() === String(connection.name).toLowerCase(),
    )
  );
}

function mcpIconNode(value) {
  const span = document.createElement("span");
  span.className = "mcp-icon";
  const entry = value?.catalogue_id !== undefined ? mcpEntryFor(value) : value;
  if (value?.icon_data) {
    const image = document.createElement("img");
    image.src = value.icon_data;
    image.alt = "";
    span.append(image);
    return span;
  }
  span.textContent = entry?.icon?.text || String(value?.name || "?").slice(0, 1).toUpperCase();
  span.style.background = entry?.icon?.color || "#6b7280";
  return span;
}

function setMcpStatus(text) {
  $("mcpToolsStatus").textContent = text || "";
}

function setMcpDetailStatus(text) {
  $("mcpDetailStatusMessage").textContent = text || "";
}

async function loadMcp() {
  try {
    const [catalogue, connections] = await Promise.all([
      api("GET", "/v1/mcp/catalogue"),
      api("GET", "/v1/mcp/connections"),
    ]);
    state.mcpCatalogue = catalogue.entries || [];
    state.mcpConnections = connections.connections || [];
    await loadTools().catch(() => undefined);
    renderMcp();
  } catch (error) {
    state.mcpCatalogue = [];
    state.mcpConnections = [];
    renderMcp();
    setMcpStatus(error.message);
  }
}

function renderMcp() {
  const count = state.mcpConnections.length;
  $("mcpConnectedCount").textContent = String(count);
  $("mcpTabCatalogue").classList.toggle("active", state.mcpTab === "catalogue");
  $("mcpTabCatalogue").setAttribute("aria-selected", String(state.mcpTab === "catalogue"));
  $("mcpTabConnected").classList.toggle("active", state.mcpTab === "connected");
  $("mcpTabConnected").setAttribute("aria-selected", String(state.mcpTab === "connected"));
  $("mcpCatalogueView").hidden = state.mcpTab !== "catalogue";
  $("mcpConnectedView").hidden = state.mcpTab !== "connected";
  if (state.mcpTab === "catalogue") renderMcpCatalogue();
  else renderMcpConnected();
}

function mcpCatalogueCard(entry) {
  const card = document.createElement("article");
  card.className = "mcp-card";
  card.append(mcpIconNode(entry));
  const body = document.createElement("div");
  body.className = "mcp-card-body";
  const title = document.createElement("div");
  title.className = "mcp-card-title";
  title.textContent = entry.name;
  if (entry.requiresSetup) {
    const badge = document.createElement("span");
    badge.className = "mcp-setup-badge";
    badge.textContent = "Setup required";
    title.append(badge);
  }
  const description = document.createElement("p");
  description.className = "mcp-card-description";
  description.textContent = entry.description;
  const meta = document.createElement("div");
  meta.className = "mcp-card-meta";
  meta.append(
    document.createTextNode(entry.category),
    document.createTextNode(" · "),
    document.createTextNode(mcpAuthLabel(entry.auth)),
  );
  body.append(title, description, meta);
  const actions = document.createElement("div");
  actions.className = "mcp-card-actions";
  if (entry.connection) {
    actions.append(mcpStatusBadge(entry.connection.status));
    const details = document.createElement("button");
    details.type = "button";
    details.className = "text-button";
    details.textContent = "Details";
    details.addEventListener("click", () => void openMcpDetail(entry.connection.id));
    actions.append(details);
  } else {
    const connect = document.createElement("button");
    connect.type = "button";
    connect.className = "btn primary";
    connect.textContent = entry.requiresSetup ? "Set up" : "Connect";
    connect.addEventListener("click", () => {
      if (entry.requiresSetup) openMcpConnectionDialog(entry);
      else void connectCatalogueEntry(entry);
    });
    actions.append(connect);
  }
  card.append(body, actions);
  return card;
}

function renderMcpCatalogue() {
  const container = $("mcpCatalogueView");
  container.replaceChildren();
  const search = state.mcpSearch.trim().toLowerCase();
  const entries = state.mcpCatalogue.filter(
    (entry) =>
      !search ||
      String(entry.name).toLowerCase().includes(search) ||
      String(entry.description).toLowerCase().includes(search) ||
      String(entry.category).toLowerCase().includes(search),
  );
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mcp-empty";
    empty.innerHTML = "<h3>No tools match that search</h3><p>Try a different name or add a custom MCP server.</p>";
    container.append(empty);
    return;
  }
  const categories = new Map();
  for (const entry of entries) {
    const list = categories.get(entry.category) || [];
    list.push(entry);
    categories.set(entry.category, list);
  }
  for (const [category, list] of categories) {
    const section = document.createElement("section");
    section.className = "mcp-catalogue-section";
    const heading = document.createElement("h4");
    heading.className = "mcp-section-title";
    heading.textContent = category;
    const grid = document.createElement("div");
    grid.className = "mcp-grid";
    for (const entry of list) grid.append(mcpCatalogueCard(entry));
    section.append(heading, grid);
    container.append(section);
  }
}

function mcpConnectedCard(connection) {
  const card = document.createElement("article");
  card.className = "mcp-connected-card";
  card.append(mcpIconNode(connection));
  const body = document.createElement("div");
  body.className = "mcp-card-body";
  const title = document.createElement("div");
  title.className = "mcp-card-title";
  title.textContent = connection.name;
  title.append(mcpStatusBadge(connection.status));
  const url = document.createElement("div");
  url.className = "mcp-card-description";
  url.textContent = connection.server_url;
  const meta = document.createElement("div");
  meta.className = "mcp-card-meta";
  meta.textContent = `${mcpAuthLabel(connection.auth_type)} · ${connection.tool_count} tool${connection.tool_count === 1 ? "" : "s"}`;
  body.append(title, url, meta);
  if (connection.last_error) {
    const error = document.createElement("div");
    error.className = "form-error";
    error.textContent = connection.last_error;
    body.append(error);
  }
  const actions = document.createElement("div");
  actions.className = "mcp-connected-actions";
  if (connection.auth_type === "oauth" && connection.status !== "connected") {
    const reconnect = document.createElement("button");
    reconnect.type = "button";
    reconnect.className = "btn secondary";
    reconnect.textContent = "Reconnect";
    reconnect.addEventListener("click", () => void startMcpOAuth(connection.id));
    actions.append(reconnect);
  }
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "btn secondary";
  refresh.textContent = "Refresh tools";
  refresh.addEventListener("click", () => void discoverMcp(connection.id));
  const details = document.createElement("button");
  details.type = "button";
  details.className = "btn secondary";
  details.textContent = "Details";
  details.addEventListener("click", () => void openMcpDetail(connection.id));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "text-button danger";
  remove.textContent = "Delete";
  remove.addEventListener("click", () => void deleteMcp(connection.id));
  actions.append(refresh, details, remove);
  card.append(body, actions);
  return card;
}

function renderMcpConnected() {
  const container = $("mcpConnectedView");
  container.replaceChildren();
  if (state.mcpConnections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mcp-empty";
    empty.innerHTML = "<h3>No connections yet</h3><p>Connect a tool from the catalogue or add a custom MCP server.</p>";
    container.append(empty);
    return;
  }
  for (const connection of state.mcpConnections) container.append(mcpConnectedCard(connection));
}

async function connectCatalogueEntry(entry) {
  setMcpStatus(`Connecting ${entry.name}…`);
  try {
    const created = await api("POST", "/v1/mcp/connections", {
      name: entry.name,
      description: entry.description,
      serverUrl: entry.serverUrl,
      authType: entry.auth,
      catalogueId: entry.id,
      transport: "streamable_http",
    });
    await loadMcp();
    if (entry.auth === "oauth") {
      await startMcpOAuth(created.connection.id);
    } else if (created.connection.status === "connected") {
      setMcpStatus(`Connected ${entry.name}.`);
      toast(`Connected ${entry.name}.`);
    } else {
      setMcpStatus(created.connection.last_error || `Could not connect ${entry.name}.`);
    }
  } catch (error) {
    if (error.code === "MCP_CLIENT_REGISTRATION_REQUIRED") {
      await loadMcp();
      const connection = state.mcpConnections.find((item) => item.catalogue_id === entry.id);
      openMcpConnectionDialog(entry, connection);
      $("mcpConnectionStatus").textContent = error.message;
      return;
    }
    setMcpStatus(error.message);
  }
}

async function startMcpOAuth(id) {
  setMcpStatus("Starting authorization…");
  try {
    const result = await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/start`);
    if (result.authorizationUrl) {
      window.location.assign(result.authorizationUrl);
      return;
    }
    await loadMcp();
    setMcpStatus("Connected.");
    toast("MCP connection authorized.");
  } catch (error) {
    if (error.code === "MCP_CLIENT_REGISTRATION_REQUIRED") {
      await loadMcp();
      const connection = state.mcpConnections.find((item) => item.id === id);
      openMcpConnectionDialog(mcpEntryFor(connection), connection);
      $("mcpConnectionStatus").textContent = error.message;
      return;
    }
    setMcpStatus(error.message);
  }
}

async function discoverMcp(id) {
  setMcpStatus("Discovering tools…");
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/discover`);
    await loadMcp();
    setMcpStatus("Tools refreshed.");
    toast("MCP tools refreshed.");
    if ($("mcpDetailDialog").open) await openMcpDetail(id);
  } catch (error) {
    setMcpStatus(error.message);
  }
}

function parseMcpHeaders(value) {
  const headers = {};
  for (const line of String(value || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf(":");
    if (index <= 0) throw new Error("Header lines must use Name: value");
    headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return headers;
}

function mcpConnectionForToolName(name) {
  const match = String(name || "").match(/^mcp_([a-f0-9]{8})__/i);
  if (!match) return undefined;
  return state.mcpConnections.find((connection) =>
    connection.id.replace(/-/g, "").toLowerCase().startsWith(match[1].toLowerCase()),
  );
}

function renderMcpIconPreview() {
  const preview = $("mcpIconPreview");
  preview.replaceChildren();
  preview.classList.toggle("mcp-icon-placeholder", !state.mcpIconData);
  if (state.mcpIconData) {
    const image = document.createElement("img");
    image.src = state.mcpIconData;
    image.alt = "";
    preview.append(image);
    preview.style.background = "transparent";
    $("mcpIconClear").hidden = false;
  } else {
    preview.textContent = "+";
    preview.style.background = "";
    $("mcpIconClear").hidden = true;
  }
}

function updateMcpAuthFields() {
  const auth = $("mcpAuthType").value;
  $("mcpBearerField").hidden = auth !== "bearer";
  $("mcpOAuthFields").hidden = auth !== "oauth";
}

function openMcpConnectionDialog(entry, connection) {
  state.mcpDialogCatalogueId = entry?.id ?? connection?.catalogue_id ?? null;
  state.mcpDialogConnectionId = connection?.id ?? null;
  state.mcpIconData = connection?.icon_data ?? null;
  $("mcpConnectionTitle").textContent = connection
    ? `Authorize ${connection.name}`
    : entry
      ? `Connect ${entry.name}`
      : "Add custom MCP server";
  $("mcpName").value = connection?.name ?? entry?.name ?? "";
  $("mcpDescription").value = connection?.description ?? entry?.description ?? "";
  $("mcpServerUrl").value = connection?.server_url ?? entry?.serverUrl ?? "";
  $("mcpAuthType").value = connection?.auth_type ?? entry?.auth ?? "oauth";
  $("mcpScope").value = connection?.auth_config?.scope ?? entry?.scopes?.join(" ") ?? "";
  $("mcpClientId").value = connection?.auth_config?.clientId ?? "";
  $("mcpClientSecret").value = "";
  $("mcpBearerToken").value = "";
  $("mcpHeaders").value = "";
  $("mcpOAuthSetupNote").textContent = entry?.setupNote ?? "";
  $("mcpRisk").checked = false;
  $("mcpConnectionStatus").textContent = "";
  $("mcpConnectionSubmit").textContent = connection ? "Save and authorize" : "Create connection";
  const locked = Boolean(connection);
  $("mcpName").disabled = locked;
  $("mcpServerUrl").disabled = locked;
  $("mcpAuthType").disabled = locked;
  updateMcpAuthFields();
  renderMcpIconPreview();
  openDialog("mcpConnectionDialog");
}

async function submitMcpConnection(event) {
  event?.preventDefault();
  const name = $("mcpName").value.trim();
  const serverUrl = $("mcpServerUrl").value.trim();
  const authType = $("mcpAuthType").value;
  if (!name || !serverUrl) {
    $("mcpConnectionStatus").textContent = "Name and server URL are required.";
    return;
  }
  if (!$("mcpRisk").checked) {
    $("mcpConnectionStatus").textContent = "Acknowledge the custom MCP risk before continuing.";
    return;
  }
  const clientId = $("mcpClientId").value.trim();
  const clientSecret = $("mcpClientSecret").value;
  const scope = $("mcpScope").value.trim();
  let headers;
  try {
    headers = parseMcpHeaders($("mcpHeaders").value);
  } catch (error) {
    $("mcpConnectionStatus").textContent = error.message;
    return;
  }
  if (state.mcpDialogConnectionId) {
    try {
      await api("PATCH", `/v1/mcp/connections/${encodeURIComponent(state.mcpDialogConnectionId)}/oauth/client`, {
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
        ...(scope ? { scope } : {}),
      });
      await startMcpOAuth(state.mcpDialogConnectionId);
    } catch (error) {
      $("mcpConnectionStatus").textContent = error.message;
    }
    return;
  }
  if (authType === "bearer" && !$("mcpBearerToken").value.trim()) {
    $("mcpConnectionStatus").textContent = "Enter a bearer token.";
    return;
  }
  try {
    const created = await api("POST", "/v1/mcp/connections", {
      name,
      description: $("mcpDescription").value.trim(),
      serverUrl,
      authType,
      transport: "streamable_http",
      ...(state.mcpDialogCatalogueId ? { catalogueId: state.mcpDialogCatalogueId } : {}),
      ...(state.mcpIconData ? { iconData: state.mcpIconData } : {}),
      ...(authType === "bearer" ? { token: $("mcpBearerToken").value.trim() } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(authType === "oauth"
        ? {
            ...(scope ? { scope } : {}),
            ...(clientId ? { clientId } : {}),
            ...(clientSecret ? { clientSecret } : {}),
          }
        : {}),
    });
    closeDialog("mcpConnectionDialog");
    await loadMcp();
    if (authType === "oauth") {
      await startMcpOAuth(created.connection.id);
    } else if (created.connection.status === "connected") {
      setMcpStatus(`Connected ${name}.`);
      toast(`Connected ${name}.`);
    } else {
      setMcpStatus(created.connection.last_error || `Could not connect ${name}.`);
    }
    if ($("agentDialog").open) renderToolChoices();
  } catch (error) {
    $("mcpConnectionStatus").textContent = error.message;
  }
}

function renderMcpDetailTools(tools) {
  const container = $("mcpDetailTools");
  container.replaceChildren();
  if (!tools || tools.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No tools discovered yet. Use Refresh tools.";
    container.append(empty);
    return;
  }
  for (const tool of tools) {
    const item = document.createElement("div");
    item.className = "mcp-tool-item";
    const title = document.createElement("div");
    title.className = "mcp-tool-title";
    title.textContent = tool.title || tool.name;
    const annotations = tool.annotations || {};
    if (annotations.readOnlyHint) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge";
      badge.textContent = "Read-only";
      title.append(badge);
    }
    if (annotations.destructiveHint) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge mcp-tool-badge-destructive";
      badge.textContent = "Destructive";
      title.append(badge);
    } else if (annotations.readOnlyHint === false) {
      const badge = document.createElement("span");
      badge.className = "mcp-tool-badge mcp-tool-badge-write";
      badge.textContent = "Can change data";
      title.append(badge);
    }
    const description = document.createElement("p");
    description.className = "mcp-tool-description";
    description.textContent = tool.description || tool.name;
    item.append(title, description);
    container.append(item);
  }
}

async function openMcpDetail(id) {
  let connection;
  try {
    const payload = await api("GET", `/v1/mcp/connections/${encodeURIComponent(id)}`);
    connection = payload.connection;
  } catch (error) {
    setMcpStatus(error.message);
    return;
  }
  if (!connection) return;
  state.mcpDetailId = connection.id;
  $("mcpDetailTitle").textContent = connection.name;
  $("mcpDetailUrl").textContent = connection.server_url;
  $("mcpDetailAuth").textContent = mcpAuthLabel(connection.auth_type);
  $("mcpDetailStatus").replaceChildren(mcpStatusBadge(connection.status));
  $("mcpDetailError").textContent = connection.last_error || "";
  $("mcpDetailStatusMessage").textContent = "";
  renderMcpDetailTools(connection.tools || []);
  $("mcpDetailReconnect").hidden = connection.auth_type !== "oauth";
  $("mcpDetailDisconnect").hidden = connection.auth_type === "none";
  openDialog("mcpDetailDialog");
}

async function refreshMcpDetail() {
  if (!state.mcpDetailId) return;
  try {
    const payload = await api("GET", `/v1/mcp/connections/${encodeURIComponent(state.mcpDetailId)}`);
    const index = state.mcpConnections.findIndex((item) => item.id === state.mcpDetailId);
    if (index >= 0) state.mcpConnections[index] = payload.connection;
    await openMcpDetail(state.mcpDetailId);
    renderMcp();
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

async function disconnectMcp(id) {
  try {
    await api("POST", `/v1/mcp/connections/${encodeURIComponent(id)}/oauth/disconnect`);
    await loadMcp();
    await refreshMcpDetail();
    toast("MCP credentials cleared.");
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

async function deleteMcp(id) {
  try {
    const result = await api("DELETE", `/v1/mcp/connections/${encodeURIComponent(id)}`);
    await loadMcp();
    if (result.disabled) {
      setMcpDetailStatus(
        `Connection disabled because ${result.references} agent binding${result.references === 1 ? "" : "s"} still reference it.`,
      );
      await refreshMcpDetail();
    } else {
      closeDialog("mcpDetailDialog");
      toast("MCP connection deleted.");
    }
    if ($("agentDialog").open) renderToolChoices();
  } catch (error) {
    setMcpDetailStatus(error.message);
  }
}

async function openToolsSettings() {
  if (!state.authenticated) return;
  openSystem("tools");
  await loadMcp();
}

async function handleMcpCallback() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get("mcp");
  if (!result) return;
  if (result === "connected") {
    toast(`Connected ${params.get("name") || "MCP server"}.`);
  } else {
    toast(`MCP connection failed: ${params.get("message") || "unknown error"}`);
  }
  for (const key of ["mcp", "message", "connection", "name"]) params.delete(key);
  const query = params.toString();
  window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  await loadMcp().catch(() => undefined);
}

function renderToolChoices() {
  const selected = new Set(state.dialogConfig.toolIds || []);
  const container = $("agentToolsList");
  container.replaceChildren();
  const mcpTools = state.tools.filter(
    (tool) => tool.kind === "mcp" || tool.config?.mcp?.connectionId,
  );
  const otherTools = state.tools.filter(
    (tool) => tool.kind !== "mcp" && !tool.config?.mcp?.connectionId,
  );
  if (mcpTools.length === 0 && otherTools.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No tools are registered on this server yet.";
    container.appendChild(empty);
    $("toolsSummary").textContent = "None";
    return;
  }
  if (mcpTools.length > 0) {
    const group = document.createElement("div");
    group.className = "agent-mcp-tools";
    for (const tool of mcpTools) {
      const connectionId = tool.config?.mcp?.connectionId;
      const connection = state.mcpConnections.find((item) => item.id === connectionId);
      const card = document.createElement("div");
      card.className = "agent-mcp-card";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = tool.id;
      input.checked = selected.has(tool.id);
      input.setAttribute("aria-label", `Attach ${connection?.name || tool.config?.displayName || tool.name}`);
      input.addEventListener("change", updateToolSummary);
      card.append(input, mcpIconNode(connection || tool.config?.displayName || tool));
      const body = document.createElement("div");
      body.className = "mcp-card-body";
      const title = document.createElement("div");
      title.className = "mcp-card-title";
      title.textContent = connection?.name || tool.config?.displayName || tool.name;
      if (connection) title.append(mcpStatusBadge(connection.status));
      const meta = document.createElement("div");
      meta.className = "mcp-card-meta";
      meta.textContent = connection
        ? `${connection.tool_count} tool${connection.tool_count === 1 ? "" : "s"} · ${mcpAuthLabel(connection.auth_type)}`
        : "MCP server";
      body.append(title, meta);
      if (connection) {
        const details = document.createElement("details");
        details.className = "agent-mcp-tools-list";
        const summary = document.createElement("summary");
        summary.textContent = "View tools";
        const list = document.createElement("div");
        details.append(summary, list);
        details.addEventListener("toggle", async () => {
          if (!details.open || details.dataset.loaded) return;
          details.dataset.loaded = "1";
          try {
            const payload = await api(
              "GET",
              `/v1/mcp/connections/${encodeURIComponent(connection.id)}/tools`,
            );
            const tools = payload.tools || [];
            if (tools.length === 0) {
              const empty = document.createElement("div");
              empty.className = "agent-mcp-tool";
              empty.textContent = "No tools discovered yet.";
              list.append(empty);
            } else {
              for (const item of tools) {
                const row = document.createElement("div");
                row.className = "agent-mcp-tool";
                row.textContent = item.title || item.name;
                list.append(row);
              }
            }
          } catch (error) {
            const row = document.createElement("div");
            row.className = "agent-mcp-tool";
            row.textContent = error.message;
            list.append(row);
          }
        });
        body.append(details);
        const actions = document.createElement("div");
        actions.className = "mcp-card-actions";
        const open = document.createElement("button");
        open.type = "button";
        open.className = "text-button";
        open.textContent = "Details";
        open.addEventListener("click", () => void openMcpDetail(connection.id));
        actions.append(open);
        card.append(body, actions);
      } else {
        card.append(body);
      }
      group.append(card);
    }
    container.append(group);
  }
  for (const tool of otherTools) {
    const label = document.createElement("label");
    label.className = "check-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = tool.id;
    input.checked = selected.has(tool.id);
    input.addEventListener("change", updateToolSummary);
    const text = document.createElement("span");
    const name = document.createElement("span");
    name.textContent = tool.config?.displayName || tool.name;
    const detail = document.createElement("span");
    detail.className = "check-sub";
    detail.textContent = `${tool.kind || "tool"}${tool.config?.description ? ` · ${tool.config.description}` : ""}`;
    text.append(name, detail);
    label.append(input, text);
    container.appendChild(label);
  }
  updateToolSummary();
}

function updateToolSummary() {
  const count = [...$("agentToolsList").querySelectorAll("input:checked")].length;
  $("toolsSummary").textContent = count > 0 ? `${count} selected` : "None";
}

function renderDelegationChoices() {
  const selected = new Set((state.dialogConfig.delegates || []).map((item) => item.agentId));
  const container = $("delegationList");
  container.innerHTML = "";
  const candidates = state.agents.filter((agent) => agent.id !== state.agent?.id);
  if (candidates.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "Create another agent to delegate work to it.";
    container.appendChild(empty);
    $("delegationSummary").textContent = "None";
    return;
  }
  for (const agent of candidates) {
    const label = document.createElement("label");
    label.className = "check-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = agent.id;
    input.checked = selected.has(agent.id);
    input.addEventListener("change", updateDelegationSummary);
    const text = document.createElement("span");
    text.textContent = agent.name;
    label.append(input, text);
    container.appendChild(label);
  }
  updateDelegationSummary();
}

function updateDelegationSummary() {
  const count = [...$("delegationList").querySelectorAll("input:checked")].length;
  $("delegationSummary").textContent = count > 0 ? `${count} selected` : "None";
}

function setAgentKnowledgeStatus(text) {
  $("agentKnowledgeStatus").textContent = text || "";
}

function selectedAgentKnowledgeIds() {
  return [...(state.dialogConfig.knowledgeBaseIds || [])];
}

function updateAgentKnowledgeSummary() {
  const count = selectedAgentKnowledgeIds().length;
  $("agentKnowledgeSummary").textContent = count > 0 ? `${count} attached` : "None";
}

function defaultCollection() {
  return (
    state.knowledgeBases.find((kb) => kb.is_default) ||
    state.knowledgeBases.find((kb) => String(kb.name || "").toLowerCase() === "general")
  );
}

async function refreshKnowledgeBases() {
  const payload = await api("GET", "/v1/knowledge-bases");
  state.knowledgeBases = payload.knowledgeBases || [];
  return state.knowledgeBases;
}

async function loadAgentKnowledgeBases() {
  if (state.knowledgeBases.length === 0) await refreshKnowledgeBases();
}

async function ensureDefaultCollection() {
  const existing = defaultCollection();
  if (existing) return existing;
  const payload = await api("POST", "/v1/knowledge-bases/ensure-default");
  await refreshKnowledgeBases();
  return (
    state.knowledgeBases.find((kb) => kb.id === payload.knowledgeBase.id) ||
    payload.knowledgeBase
  );
}

function knowledgeStatusBadge(kb) {
  const span = document.createElement("span");
  const status = String(kb.status || "ready").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  span.className = `knowledge-status knowledge-status-${status}`;
  span.textContent = kb.status || "ready";
  return span;
}

function defaultBadge() {
  const span = document.createElement("span");
  span.className = "knowledge-status knowledge-status-default";
  span.textContent = "Default";
  return span;
}

function countLabel(count, noun) {
  const value = Number(count) || 0;
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function renderAgentKnowledgeChoices() {
  const container = $("agentKnowledgeList");
  container.replaceChildren();
  const ids = selectedAgentKnowledgeIds();
  $("agentKnowledgeEmpty").hidden = ids.length > 0;
  if (ids.length === 0) {
    updateAgentKnowledgeSummary();
    return;
  }
  for (const id of ids) {
    const kb = state.knowledgeBases.find((entry) => entry.id === id);
    if (!kb) continue;
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.append(
      knowledgeStatusBadge(kb),
      document.createTextNode(
        ` · ${countLabel(kb.document_count, "document")} · ${countLabel(kb.chunk_count, "chunk")}`,
      ),
    );
    text.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "knowledge-actions";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", () => openKnowledgePreview(kb.id));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      state.dialogConfig.knowledgeBaseIds = selectedAgentKnowledgeIds().filter(
        (entry) => entry !== id,
      );
      renderAgentKnowledgeChoices();
    });
    actions.append(preview, remove);
    row.append(text, actions);
    container.append(row);
  }
  updateAgentKnowledgeSummary();
}

function updateAttachKnowledgeFooter() {
  const save = $("attachKnowledgeSave");
  const selected = state.attachKnowledgeSelection ?? new Set();
  if (state.collectionPickerMode === "destination") {
    const chosen = [...selected][0];
    save.disabled = !chosen;
    save.textContent = "Use collection";
    $("attachKnowledgeNote").textContent = chosen
      ? "Documents will be added to this collection."
      : "Choose a collection.";
    return;
  }
  const current = new Set(selectedAgentKnowledgeIds());
  const same =
    current.size === selected.size && [...selected].every((id) => current.has(id));
  const count = selected.size;
  save.disabled = same || state.knowledgeBases.length === 0;
  save.textContent = count === 0 ? "Detach all" : `Attach selected (${count})`;
  $("attachKnowledgeNote").textContent =
    state.knowledgeBases.length === 0
      ? "Create a collection to attach."
      : same
        ? "No changes."
        : count === 0
          ? "All collections will be detached."
          : `${count} selected.`;
}

function renderAttachKnowledgeTable() {
  const empty = $("attachKnowledgeEmpty");
  const picker = $("attachKnowledgePicker");
  const tbody = $("attachKnowledgeTable");
  if (state.knowledgeBases.length === 0) {
    empty.hidden = false;
    picker.hidden = true;
    updateAttachKnowledgeFooter();
    return;
  }
  empty.hidden = true;
  picker.hidden = false;
  tbody.replaceChildren();
  const search = state.attachKnowledgeSearch.trim().toLowerCase();
  const rows = state.knowledgeBases.filter(
    (kb) =>
      !search ||
      String(kb.name || "").toLowerCase().includes(search) ||
      String(kb.description || "").toLowerCase().includes(search),
  );
  if (rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.className = "knowledge-empty-row";
    td.textContent = "No collections match that search.";
    tr.append(td);
    tbody.append(tr);
    updateAttachKnowledgeFooter();
    return;
  }
  const selected = state.attachKnowledgeSelection ?? new Set();
  for (const kb of rows) {
    const tr = document.createElement("tr");
    const checkCell = document.createElement("td");
    checkCell.className = "knowledge-check-cell";
    const input = document.createElement("input");
    input.type = state.collectionPickerMode === "destination" ? "radio" : "checkbox";
    input.name = "collectionChoice";
    input.checked = selected.has(kb.id);
    input.setAttribute(
      "aria-label",
      `${state.collectionPickerMode === "destination" ? "Use" : "Attach"} ${kb.name}`,
    );
    input.addEventListener("change", () => {
      if (state.collectionPickerMode === "destination") {
        state.attachKnowledgeSelection = new Set([kb.id]);
        renderAttachKnowledgeTable();
        return;
      }
      if (input.checked) selected.add(kb.id);
      else selected.delete(kb.id);
      updateAttachKnowledgeFooter();
    });
    checkCell.append(input);
    const nameCell = document.createElement("td");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    nameCell.append(name);
    if (kb.description) {
      const description = document.createElement("div");
      description.className = "meta knowledge-description";
      description.textContent = kb.description;
      nameCell.append(description);
    }
    const updated = relativeTime(kb.updated_at);
    const details = [
      countLabel(kb.document_count, "document"),
      countLabel(kb.chunk_count, "chunk"),
    ];
    if (updated) details.push(updated === "just now" ? "updated just now" : `updated ${updated} ago`);
    const detailsLine = document.createElement("div");
    detailsLine.className = "meta knowledge-collection-meta";
    detailsLine.textContent = details.join(" · ");
    nameCell.append(detailsLine);
    const statusCell = document.createElement("td");
    statusCell.append(knowledgeStatusBadge(kb));
    const actionsCell = document.createElement("td");
    actionsCell.className = "knowledge-actions-cell";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", () => openKnowledgePreview(kb.id));
    actionsCell.append(preview);
    tr.append(checkCell, nameCell, statusCell, actionsCell);
    tbody.append(tr);
  }
  updateAttachKnowledgeFooter();
}

async function openAttachKnowledgeDialog() {
  try {
    await refreshKnowledgeBases();
    state.collectionPickerMode = "attach";
    state.attachKnowledgeSelection = new Set(selectedAgentKnowledgeIds());
    state.attachKnowledgeSearch = "";
    $("attachKnowledgeTitle").textContent = "Attach collections";
    $("attachKnowledgeSearch").value = "";
    $("attachKnowledgeStatus").textContent = "";
    renderAttachKnowledgeTable();
    openDialog("attachKnowledgeDialog");
  } catch (error) {
    setAgentKnowledgeStatus(error.message);
  }
}

async function openCollectionDestinationPicker() {
  try {
    await refreshKnowledgeBases();
    await ensureDefaultCollection();
    state.collectionPickerMode = "destination";
    state.attachKnowledgeSelection = new Set(
      [state.uploadDestinationId || defaultCollection()?.id].filter(Boolean),
    );
    state.attachKnowledgeSearch = "";
    $("attachKnowledgeTitle").textContent = "Choose a collection";
    $("attachKnowledgeSearch").value = "";
    $("attachKnowledgeStatus").textContent = "";
    renderAttachKnowledgeTable();
    openDialog("attachKnowledgeDialog");
  } catch (error) {
    $("uploadKnowledgeStatus").textContent = error.message;
  }
}

function saveAttachKnowledge(event) {
  event?.preventDefault();
  const selected = [...(state.attachKnowledgeSelection ?? [])];
  if (state.collectionPickerMode === "destination") {
    if (!selected[0]) return;
    state.uploadDestinationId = selected[0];
    renderUploadDestination();
    closeDialog("attachKnowledgeDialog");
    return;
  }
  state.dialogConfig.knowledgeBaseIds = selected;
  renderAgentKnowledgeChoices();
  closeDialog("attachKnowledgeDialog");
  setAgentKnowledgeStatus("Collection selection updated. Save changes to apply.");
}

function renderKnowledgePreviewDocuments(documents) {
  const container = $("knowledgePreviewDocuments");
  container.replaceChildren();
  if (documents.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No documents in this collection yet.";
    container.append(empty);
    return;
  }
  for (const doc of documents) {
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = doc.filename;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${doc.status} · v${doc.current_version} · ${Math.round((doc.size_bytes || 0) / 1024)} KB`;
    text.append(name, meta);
    row.append(text);
    container.append(row);
  }
}

async function openKnowledgePreview(kbId) {
  const kb = state.knowledgeBases.find((entry) => entry.id === kbId);
  if (!kb) return;
  state.previewKnowledgeBaseId = kbId;
  $("knowledgePreviewTitle").textContent = kb.name;
  $("knowledgePreviewMeta").textContent = `${kb.status || "ready"} · ${kb.document_count ?? 0} documents · ${kb.chunk_count ?? 0} chunks${kb.description ? ` · ${kb.description}` : ""}`;
  $("knowledgePreviewQuery").value = "";
  $("knowledgePreviewResults").replaceChildren();
  $("knowledgePreviewDocuments").replaceChildren();
  openDialog("knowledgePreviewDialog");
  try {
    const payload = await api(
      "GET",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents?limit=20`,
    );
    renderKnowledgePreviewDocuments(payload.documents || []);
  } catch (error) {
    $("knowledgePreviewDocuments").textContent = error.message;
  }
}

async function searchKnowledgePreview() {
  const kbId = state.previewKnowledgeBaseId;
  const query = $("knowledgePreviewQuery").value.trim();
  if (!kbId || !query) return;
  const container = $("knowledgePreviewResults");
  container.replaceChildren();
  try {
    const result = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(kbId)}/search`,
      { query, debug: true },
    );
    if (result.noEvidence) {
      const empty = document.createElement("p");
      empty.className = "meta";
      empty.textContent = "No evidence found for that query.";
      container.append(empty);
      return;
    }
    for (const snippet of result.snippets || []) {
      const card = document.createElement("article");
      card.className = "knowledge-result";
      const title = document.createElement("div");
      title.className = "knowledge-name";
      title.textContent = snippet.title || snippet.source;
      const body = document.createElement("p");
      body.textContent = snippet.content;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${snippet.source}${snippet.score !== undefined ? ` · score ${Number(snippet.score).toFixed(2)}` : ""}`;
      card.append(title, body, meta);
      container.append(card);
    }
  } catch (error) {
    container.textContent = error.message;
  }
}

function renderUploadDestination() {
  const kb = state.knowledgeBases.find((entry) => entry.id === state.uploadDestinationId);
  $("uploadKnowledgeDestinationName").textContent = kb?.name || "No collection selected";
  $("uploadKnowledgeDestinationMeta").textContent = kb
    ? `${kb.is_default ? "Default collection" : "Collection"} · ${countLabel(kb.document_count, "document")}`
    : "Choose a collection before adding documents.";
}

function setUploadSourceMode(mode) {
  state.uploadSourceMode = mode;
  const filesActive = mode === "files";
  $("uploadSourceFilesTab").classList.toggle("is-active", filesActive);
  $("uploadSourceFilesTab").setAttribute("aria-selected", String(filesActive));
  $("uploadSourceTextTab").classList.toggle("is-active", !filesActive);
  $("uploadSourceTextTab").setAttribute("aria-selected", String(!filesActive));
  $("uploadSourceFilesPanel").hidden = !filesActive;
  $("uploadSourceTextPanel").hidden = filesActive;
  $("uploadKnowledgeSubmit").textContent = filesActive ? "Add documents" : "Add text";
}

function textDocumentFilename(title) {
  const base = String(title || "Pasted text")
    .replace(/[^a-z0-9 _-]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${base || "Pasted text"}.txt`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) {
    const kb = value / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function renderUploadFileList() {
  const list = $("uploadKnowledgeFileList");
  list.replaceChildren();
  const files = [...($("uploadKnowledgeFile").files || [])];
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "knowledge-file-item";
    const name = document.createElement("span");
    name.className = "knowledge-file-name";
    name.textContent = file.name;
    const size = document.createElement("span");
    size.className = "meta";
    size.textContent = formatBytes(file.size);
    row.append(name, size);
    list.append(row);
  }
}

function bindUploadDropZone() {
  const zone = $("uploadKnowledgeDropZone");
  const input = $("uploadKnowledgeFile");
  input.addEventListener("change", renderUploadFileList);
  zone.addEventListener("dragover", (event) => {
    event.preventDefault();
    zone.classList.add("is-dragging");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("is-dragging"));
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    zone.classList.remove("is-dragging");
    const dropped = [...(event.dataTransfer?.files || [])];
    if (dropped.length === 0) return;
    try {
      const transfer = new window.DataTransfer();
      for (const file of dropped) transfer.items.add(file);
      input.files = transfer.files;
      renderUploadFileList();
    } catch {
      // Fall back to the file picker if drag and drop is unavailable.
    }
  });
}

async function openUploadKnowledgeDialog() {
  try {
    await refreshKnowledgeBases();
    const fallback = await ensureDefaultCollection();
    const attached = selectedAgentKnowledgeIds();
    state.uploadDestinationId =
      attached.length === 1 ? attached[0] : fallback.id;
    renderUploadDestination();
    $("uploadKnowledgeFile").value = "";
    renderUploadFileList();
    $("uploadKnowledgeTextTitle").value = "";
    $("uploadKnowledgeText").value = "";
    $("uploadKnowledgeStatus").textContent = "";
    setUploadSourceMode("files");
    openDialog("uploadKnowledgeDialog");
  } catch (error) {
    setAgentKnowledgeStatus(error.message);
  }
}

async function uploadFileToKnowledgeBase(kbId, file, statusElement) {
  const partSize = 8 * 1024 * 1024;
  const partsTotal = Math.max(1, Math.ceil(file.size / partSize));
  const session = await api(
    "POST",
    `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions`,
    {
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      partsTotal,
    },
  );
  for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
    const start = (partNumber - 1) * partSize;
    const end = Math.min(file.size, start + partSize);
    const upload = await fetch(
      `/ui/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(session.uploadSession.id)}?part=${partNumber}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-csrf-token": state.csrfToken,
        },
        credentials: "same-origin",
        body: file.slice(start, end),
      },
    );
    if (!upload.ok) {
      const payload = await upload.json().catch(() => null);
      throw new Error(payload?.error?.message || `Upload failed: HTTP ${upload.status}`);
    }
    if (statusElement) {
      statusElement.textContent = `Uploading ${file.name}: ${Math.round((end / Math.max(1, file.size)) * 100)}%`;
    }
  }
  return api(
    "POST",
    `/v1/knowledge-bases/${encodeURIComponent(kbId)}/upload-sessions/${encodeURIComponent(session.uploadSession.id)}/complete`,
    {},
  );
}

async function uploadKnowledgeFromDialog(event) {
  event?.preventDefault();
  const mode = state.uploadSourceMode;
  let files;
  if (mode === "text") {
    const text = $("uploadKnowledgeText").value.trim();
    if (!text) {
      $("uploadKnowledgeStatus").textContent = "Paste some text first.";
      return;
    }
    const title = $("uploadKnowledgeTextTitle").value.trim();
    files = [new window.File([text], textDocumentFilename(title), { type: "text/plain" })];
  } else {
    files = [...($("uploadKnowledgeFile").files || [])];
    if (files.length === 0) {
      $("uploadKnowledgeStatus").textContent = "Choose at least one file.";
      return;
    }
  }
  try {
    if (!state.uploadDestinationId) {
      const fallback = await ensureDefaultCollection();
      state.uploadDestinationId = fallback.id;
    }
    const kbId = state.uploadDestinationId;
    const kb = state.knowledgeBases.find((entry) => entry.id === kbId);
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      $("uploadKnowledgeStatus").textContent = `Uploading ${index + 1} of ${files.length}: ${file.name}…`;
      const complete = await uploadFileToKnowledgeBase(kbId, file, $("uploadKnowledgeStatus"));
      await pollKnowledgeJob(kbId, complete.job.id, $("uploadKnowledgeStatus"));
    }
    state.dialogConfig.knowledgeBaseIds = [
      ...new Set([...(state.dialogConfig.knowledgeBaseIds || []), kbId]),
    ];
    await refreshKnowledgeBases();
    renderAgentKnowledgeChoices();
    setAgentKnowledgeStatus(
      `Added ${files.length} document${files.length === 1 ? "" : "s"} to ${kb?.name || "the collection"}. Save changes to apply.`,
    );
    closeDialog("uploadKnowledgeDialog");
  } catch (error) {
    $("uploadKnowledgeStatus").textContent = error.message;
  }
}

function openCreateCollectionDialog(returnTo) {
  state.createCollectionReturnTo = returnTo;
  $("createCollectionName").value = "";
  $("createCollectionDescription").value = "";
  $("createCollectionDefault").checked = false;
  $("createCollectionStatus").textContent = "";
  openDialog("createCollectionDialog");
}

async function createCollectionFromDialog(event) {
  event?.preventDefault();
  const name = $("createCollectionName").value.trim();
  if (!name) {
    $("createCollectionStatus").textContent = "Enter a collection name.";
    return;
  }
  try {
    const created = await api("POST", "/v1/knowledge-bases", {
      name,
      ...( $("createCollectionDescription").value.trim()
        ? { description: $("createCollectionDescription").value.trim() }
        : {}),
      ...( $("createCollectionDefault").checked ? { isDefault: true } : {}),
    });
    await refreshKnowledgeBases();
    const kb = created.knowledgeBase;
    closeDialog("createCollectionDialog");
    if (state.createCollectionReturnTo === "settings") {
      await loadKnowledge();
      return;
    }
    if (state.createCollectionReturnTo === "destination") {
      state.uploadDestinationId = kb.id;
      state.attachKnowledgeSelection = new Set([kb.id]);
      renderUploadDestination();
      closeDialog("attachKnowledgeDialog");
    } else {
      state.attachKnowledgeSelection = new Set([
        ...(state.attachKnowledgeSelection ?? []),
        kb.id,
      ]);
      if ($("attachKnowledgeDialog").open) renderAttachKnowledgeTable();
    }
    setAgentKnowledgeStatus(`Created ${kb.name}.`);
  } catch (error) {
    $("createCollectionStatus").textContent = error.message;
  }
}

async function saveAgent(event) {
  event?.preventDefault();
  if (state.saving) return;
  const name = $("agentName").value.trim();
  const instructions = $("instructions").value.trim();
  const tuning = $("agentTuning").value.trim();
  const model = $("model").value.trim();
  if (!name || !instructions) {
    toast("Name and instructions are required.");
    return;
  }
  state.saving = true;
  const editing = state.dialogMode === "edit" && state.agent;
  try {
    const base = editing ? structuredClone(state.agentDetail.versions?.[0]?.config || {}) : {};
    const config = {
      ...base,
      instructions,
      model: {
        ...(base.model || {}),
        ...(model ? { model } : {}),
      },
    };
    delete config.role;
    if (tuning) config.tuning = tuning;
    else delete config.tuning;
    if (!config.model?.model) {
      const fallback = state.provider?.model;
      if (!fallback) {
        toast("Choose a model for this agent.");
        return;
      }
      config.model = { model: fallback };
    }
    const toolIds = [...$("agentToolsList").querySelectorAll("input:checked")].map((input) => input.value);
    if (toolIds.length > 0) config.toolIds = toolIds;
    else delete config.toolIds;
    const delegates = [...$("delegationList").querySelectorAll("input:checked")].map((input) => {
      const delegateAgent = state.agents.find((item) => item.id === input.value);
      return {
        agentId: input.value,
        ...(delegateAgent?.name ? { name: delegateAgent.name } : {}),
        ...(delegateAgent?.description ? { description: delegateAgent.description } : {}),
      };
    });
    if (delegates.length > 0) config.delegates = delegates;
    else delete config.delegates;
    const knowledgeBaseIds = editing ? selectedAgentKnowledgeIds() : [];
    if (knowledgeBaseIds.length > 0) config.knowledgeBaseIds = knowledgeBaseIds;
    else delete config.knowledgeBaseIds;
    const maxTurns = Number($("maxTurns").value);
    const maxTotalTokens = Number($("maxTotalTokens").value);
    if (maxTurns > 0 || maxTotalTokens > 0) {
      config.limits = {
        ...(base.limits || {}),
        ...(maxTurns > 0 ? { maxTurns } : {}),
        ...(maxTotalTokens > 0 ? { maxTotalTokens } : {}),
      };
    }
    const toolMode = $("toolMode").value;
    if (toolMode && toolMode !== "auto") config.toolMode = toolMode;
    else delete config.toolMode;
    const maxLoadedTools = Number($("maxLoadedTools").value);
    if (maxLoadedTools > 0) config.maxLoadedTools = maxLoadedTools;
    else delete config.maxLoadedTools;

    if (!editing) {
      const created = await api("POST", "/v1/agents", { name, config });
      const deployed = await api("POST", `/v1/agents/${created.id}/deploy`, {});
      const conversation = await api("POST", "/v1/conversations", { deploymentId: deployed.id });
      closeAgentDialog();
      await Promise.all([loadAgents(), loadConversations()]);
      await selectConversation(conversation.id);
      setStatus(`agent ${name} deployed · conversation ready`);
      $("message").focus();
      return;
    }

    if (name !== state.agent.name) {
      await api("PATCH", `/v1/agents/${state.agent.id}`, {
        name,
        expectedUpdatedAt: state.agent.updated_at,
      });
    }
    const latestVersion = state.agentDetail.versions?.[0]?.version ?? 0;
    const version = await api("POST", `/v1/agents/${state.agent.id}/versions`, {
      config,
      expectedVersion: latestVersion,
    });
    await api("POST", `/v1/agents/${state.agent.id}/deploy`, { versionId: version.id });
    closeAgentDialog();
    await loadAgents();
    await loadAgentDetail(state.agent.id);
    setStatus(`configuration saved · version ${version.version} deployed`);
    toast("Configuration saved. New chats use the new version.");
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  } finally {
    state.saving = false;
  }
}

async function openActivity() {
  state.activityOpen = true;
  $("activity").hidden = false;
  document.querySelector(".app").classList.add("activity-open");
  await loadActivity();
}

function closeActivity() {
  state.activityOpen = false;
  $("activity").hidden = true;
  document.querySelector(".app").classList.remove("activity-open");
}

async function loadActivity({ quiet = false } = {}) {
  if (!state.runId) {
    $("runSummary").textContent = "No run selected.";
    $("runEvents").textContent = "";
  } else {
    const runPayload = await api("GET", `/v1/runs/${state.runId}`);
    state.run = runPayload.run;
    renderRun();
    const summary = $("runSummary");
    summary.innerHTML = "";
    const rows = [
      ["Status", state.run.status],
      ["Run", shortId(state.run.id)],
      ["Error", state.run.error?.message || state.run.error?.code || "None"],
      ["Approval", state.run.pending_approvals?.[0]?.toolName || "None"],
    ];
    for (const [label, value] of rows) {
      const row = document.createElement("div");
      row.className = "run-row";
      const key = document.createElement("span");
      key.textContent = label;
      const val = document.createElement("span");
      val.textContent = String(value || "—");
      row.append(key, val);
      summary.appendChild(row);
    }
    const events = runPayload.events || [];
    const eventList = $("runEvents");
    eventList.innerHTML = "";
    if (events.length === 0) eventList.textContent = "No events yet.";
    for (const event of events.slice(-80)) {
      const item = document.createElement("div");
      item.className = "event-item";
      const type = document.createElement("div");
      type.className = "event-type";
      type.textContent = event.type;
      const data = document.createElement("div");
      data.className = "event-data";
      data.textContent = summarizeEvent(event.data);
      item.append(type, data);
      eventList.appendChild(item);
    }
  }
  if (state.conversation) {
    const tree = await api("GET", `/v1/conversations/${state.conversation.id}/tree`);
    const sessions = tree.sessions || [];
    const list = $("tree");
    list.innerHTML = "";
    if (sessions.length === 0) list.textContent = "No specialist sessions yet.";
    for (const session of sessions) {
      const descriptor = session.descriptor || session;
      const item = document.createElement("div");
      item.className = "session-item";
      item.textContent = [
        descriptor.status || session.status || "unknown",
        descriptor.mode || session.mode || "session",
        descriptor.agentId || session.agentId || "",
        descriptor.sessionId || session.sessionId || "",
      ]
        .filter(Boolean)
        .join("  ");
      list.appendChild(item);
    }
  } else {
    $("tree").textContent = "No conversation selected.";
  }
  if (!quiet) scrollActivityToTop();
}

function summarizeEvent(data) {
  if (data === undefined || data === null) return "";
  try {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    return text.length > 180 ? `${text.slice(0, 180)}…` : text;
  } catch {
    return "";
  }
}

function scrollActivityToTop() {
  $("activity").querySelector(".activity-body").scrollTop = 0;
}

async function refresh() {
  try {
    if (state.conversation) await selectConversation(state.conversation.id, { updateLocation: false });
    if (state.runId) await loadActivity({ quiet: true });
    await loadConversations();
    if (!state.runId) setStatus("refreshed");
  } catch (error) {
    toast(error.message);
  }
}

async function loadIds(event) {
  event?.preventDefault();
  const conversationId = $("conversationIdInput").value.trim();
  const runId = $("runIdInput").value.trim();
  try {
    if (conversationId) {
      await selectConversation(conversationId);
    }
    if (runId) {
      const payload = await api("GET", `/v1/runs/${runId}`);
      state.run = payload.run;
      state.runId = runId;
      renderRun();
      if (state.conversation) await refreshConversation();
      if (!TERMINAL_RUN.includes(payload.run.status)) startPolling();
      setStatus(`run ${shortId(runId)}: ${payload.run.status}`);
    }
    if (conversationId) await loadActivity({ quiet: true });
    closeDialog("openIdDialog");
    closeSystem();
  } catch (error) {
    toast(error.message);
    setStatus(`error: ${error.message}`);
  }
}

async function listDeadJobs() {
  try {
    const payload = await api("GET", "/v1/outbox?status=dead");
    const jobs = payload.jobs || [];
    $("adminStatus").textContent = jobs.length
      ? jobs
          .map(
            (job) =>
              `${job.id}  run=${job.run_id}  attempts=${job.attempts}  ${job.last_error || ""}`,
          )
          .join("\n")
      : "No dead jobs.";
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function reclaimJobs() {
  try {
    const payload = await api("POST", "/v1/outbox/reclaim", {});
    $("adminStatus").textContent = `reclaimed ${payload.reclaimed} expired jobs`;
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function replayJob() {
  const id = $("jobId").value.trim();
  if (!id) {
    $("adminStatus").textContent = "Enter a job ID.";
    return;
  }
  try {
    await api("POST", `/v1/outbox/${encodeURIComponent(id)}/replay`, {});
    $("adminStatus").textContent = `replayed job ${id}`;
  } catch (error) {
    $("adminStatus").textContent = `error: ${error.message}`;
  }
}

async function loadProvider() {
  try {
    const payload = await api("GET", "/v1/providers");
    state.provider = payload.provider;
    state.providerPresets = payload.presets || [];
    renderProviderPresets();
    if (payload.provider) {
      $("providerEmpty").hidden = true;
      $("providerCard").hidden = false;
      $("configureProvider").textContent = "Configure provider";
      $("providerMark").textContent = String(payload.provider.name || "AI").slice(0, 1);
      $("providerName").textContent = payload.provider.name;
      $("providerMeta").textContent = "Configured";
      $("providerEndpointText").textContent = payload.provider.baseUrl;
      $("providerProtocolText").textContent = payload.provider.protocol;
      $("providerKeyText").textContent = payload.provider.hasApiKey ? "Saved" : "Missing";
      state.selectedProviderId = payload.provider.provider;
      updateProviderLabel();
      $("providerBaseUrl").value = payload.provider.baseUrl;
    } else {
      $("providerEmpty").hidden = false;
      $("providerCard").hidden = true;
      $("configureProvider").textContent = "Connect provider";
    }
  } catch {
    // non-admin members cannot read provider settings
  }
}

function providerDisplayName(id) {
  return state.providerPresets.find((preset) => preset.id === id)?.name || "";
}

function updateProviderLabel() {
  $("providerSelectLabel").textContent =
    providerDisplayName(state.selectedProviderId) || "Choose provider";
}

function renderProviderPresets(filter = "") {
  const container = $("providerOptions");
  container.innerHTML = "";
  const query = filter.trim().toLowerCase();
  const presets = (state.providerPresets || []).filter(
    (preset) =>
      !query ||
      preset.name.toLowerCase().includes(query) ||
      preset.id.toLowerCase().includes(query) ||
      preset.protocol.toLowerCase().includes(query),
  );
  const common = ["openai", "anthropic", "google", "openrouter", "opencode", "custom"];
  const commonPresets = presets.filter((preset) => common.includes(preset.id));
  const otherPresets = presets.filter((preset) => !common.includes(preset.id));
  if (commonPresets.length > 0) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = "Common";
    container.appendChild(group);
  }
  const append = (preset) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "provider-option" + (preset.id === state.selectedProviderId ? " active" : "");
    button.dataset.providerId = preset.id;
    const name = document.createElement("span");
    name.className = "provider-option-name";
    name.textContent = preset.apiKeyOptional ? `${preset.name} (key optional)` : preset.name;
    const protocol = document.createElement("small");
    protocol.textContent = preset.protocol;
    button.append(name, protocol);
    button.addEventListener("click", () => {
      state.selectedProviderId = preset.id;
      $("providerBaseUrl").value = "";
      $("providerAdvanced").open = preset.id === "custom";
      updateProviderLabel();
      closeProviderMenu();
    });
    container.appendChild(button);
  };
  commonPresets.forEach(append);
  if (otherPresets.length > 0) {
    const group = document.createElement("div");
    group.className = "provider-option-group";
    group.textContent = query ? "More" : "All providers";
    container.appendChild(group);
    otherPresets.forEach(append);
  }
  if (presets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No matching providers.";
    container.appendChild(empty);
  }
}

function openProviderMenu() {
  $("providerSelectMenu").hidden = false;
  $("providerSelectButton").setAttribute("aria-expanded", "true");
  $("providerSearch").value = "";
  renderProviderPresets();
  setTimeout(() => $("providerSearch").focus(), 10);
}

function closeProviderMenu() {
  $("providerSelectMenu").hidden = true;
  $("providerSelectButton").setAttribute("aria-expanded", "false");
}

function toggleProviderMenu() {
  if ($("providerSelectMenu").hidden) openProviderMenu();
  else closeProviderMenu();
}

function selectedProviderKind() {
  return state.selectedProviderId;
}

function providerDefaults(kind) {
  const preset = state.providerPresets.find((item) => item.id === kind);
  return { baseUrl: preset?.defaultBaseUrl || "" };
}

async function saveProvider(event) {
  event?.preventDefault();
  const provider = selectedProviderKind();
  const defaults = providerDefaults(provider);
  const apiKey = $("providerApiKey").value.trim();
  if (!provider) {
    $("providerDialogStatus").textContent = "Choose a provider.";
    return;
  }
  if (!apiKey && !state.provider) {
    $("providerDialogStatus").textContent = "Paste an API key first.";
    return;
  }
  try {
    const saved = await api("PUT", "/v1/providers", {
      provider,
      baseUrl: $("providerBaseUrl").value.trim() || defaults.baseUrl,
      ...(apiKey ? { apiKey } : {}),
    });
    state.provider = saved.provider;
    $("providerApiKey").value = "";
    $("providerDialogStatus").textContent = "Testing connection...";
    const tested = await api("POST", "/v1/providers/test", {});
    $("providerStatus").textContent = `Connected · ${tested.models} models available`;
    $("providerDialogStatus").textContent = "";
    await loadProvider();
    state.models = [];
    await loadModels();
    closeDialog("providerDialog");
    toast(`Provider connected · ${tested.models} models`);
  } catch (error) {
    $("providerDialogStatus").textContent = `error: ${error.message}`;
  }
}

async function loadApiKeys() {
  const payload = await api("GET", "/v1/api-keys");
  const list = $("apiKeysList");
  list.innerHTML = "";
  const keys = payload.keys || [];
  if (keys.length === 0) {
    list.textContent = "No API keys yet.";
    return;
  }
  for (const key of keys) {
    const row = document.createElement("div");
    row.className = "team-member";
    const label = document.createElement("span");
    label.textContent = `${key.label || "api-key"}${key.revoked_at ? " · revoked" : ""}`;
    const meta = document.createElement("span");
    meta.textContent = key.last_used_at
      ? `last used ${relativeTime(key.last_used_at)}`
      : key.expires_at
        ? `expires ${relativeTime(key.expires_at)}`
        : "active";
    row.append(label, meta);
    if (!key.revoked_at) {
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "text-button danger";
      revoke.textContent = "Revoke";
      revoke.addEventListener("click", () => revokeApiKey(key.key_hash));
      row.appendChild(revoke);
    }
    list.appendChild(row);
  }
}

async function createApiKey(event) {
  event?.preventDefault();
  try {
    const payload = await api("POST", "/v1/api-keys", {
      label: $("apiKeyLabel").value.trim() || "api-key",
    });
    $("apiKeyStatus").innerHTML = "";
    const label = document.createElement("div");
    label.textContent = "Copy this key now. It is not shown again.";
    const input = document.createElement("input");
    input.readOnly = true;
    input.value = payload.key;
    input.className = "invite-link-row";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn secondary";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(payload.key);
      copy.textContent = "Copied";
    });
    const row = document.createElement("div");
    row.className = "invite-link-row";
    row.append(input, copy);
    $("apiKeyStatus").append(label, row);
    $("apiKeyLabel").value = "";
    await loadApiKeys();
  } catch (error) {
    $("apiKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function revokeApiKey(hash) {
  try {
    await api("DELETE", `/v1/api-keys/${encodeURIComponent(hash)}`);
    await loadApiKeys();
  } catch (error) {
    $("apiKeyStatus").textContent = `error: ${error.message}`;
  }
}

async function loadCredentials() {
  const secretsPayload = await api("GET", "/v1/secret-refs");
  const secrets = $("credentialsList");
  secrets.innerHTML = "";
  const secretRows = secretsPayload.secrets || secretsPayload.secretRefs || secretsPayload.refs || [];
  if (secretRows.length === 0) {
    secrets.textContent = "No credential references yet.";
  } else {
    for (const secret of secretRows) {
      const row = document.createElement("div");
      row.className = "team-member";
      const name = document.createElement("span");
      name.textContent = secret.name;
      const detail = document.createElement("span");
      detail.textContent = `${secret.provider} · ${secret.reference}`;
      row.append(name, detail);
      secrets.appendChild(row);
    }
  }
}

async function createCredential(event) {
  event?.preventDefault();
  try {
    const name = $("credentialName").value.trim();
    const reference = $("credentialReference").value.trim();
    if (!name || !reference) {
      $("credentialStatus").textContent = "Name and reference are required.";
      return;
    }
    await api("POST", "/v1/secret-refs", {
      name,
      provider: $("credentialProvider").value,
      reference,
    });
    $("credentialName").value = "";
    $("credentialReference").value = "";
    $("credentialStatus").textContent = "Credential reference added.";
    await loadCredentials();
    closeDialog("credentialDialog");
    toast("Credential reference added.");
  } catch (error) {
    $("credentialStatus").textContent = `error: ${error.message}`;
  }
}

async function loadSystem() {
  const payload = await api("GET", "/v1/system");
  $("systemStatus").textContent = [
    `Database: ${payload.database}`,
    `Migrations: ${payload.migrations}`,
    `Accounts: ${payload.accounts}`,
    `Provider: ${payload.provider ? `${payload.provider.provider} · ${payload.provider.model}` : "not configured"}`,
    `Engine: ${payload.engine?.configured ? "configured" : "not configured"}`,
    `Execution mode: ${payload.executionMode}`,
  ].join("\n");
}

async function loadTeam() {
  if (state.session?.role !== "admin") return;
  const [usersPayload, invitesPayload] = await Promise.all([
    api("GET", "/v1/users"),
    api("GET", "/v1/users/invitations"),
  ]);
  const list = $("teamList");
  list.innerHTML = "";
  const users = usersPayload.users || [];
  for (const user of users) {
    const row = document.createElement("div");
    row.className = "team-member";
    const email = document.createElement("span");
    email.textContent = user.email;
    const role = document.createElement("span");
    role.textContent = user.role;
    row.append(email, role);
    list.appendChild(row);
  }
  if (users.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No accounts yet.";
    list.appendChild(empty);
  }
  const invites = invitesPayload.invitations || [];
  if (invites.length > 0) {
    const heading = document.createElement("div");
    heading.className = "muted-text";
    heading.textContent = "Pending invites";
    list.appendChild(heading);
    for (const invite of invites) {
      const row = document.createElement("div");
      row.className = "team-member";
      const email = document.createElement("span");
      email.textContent = invite.email;
      const role = document.createElement("span");
      role.textContent = `${invite.role} · pending`;
      row.append(email, role);
      list.appendChild(row);
    }
  }
}

async function createInvite(event) {
  event?.preventDefault();
  const email = $("inviteEmail").value.trim();
  if (!email) {
    $("inviteStatus").textContent = "Enter an email address.";
    return;
  }
  try {
    const payload = await api("POST", "/v1/users/invitations", {
      email,
      role: $("inviteRole").value,
    });
    $("inviteStatus").innerHTML = "";
    const label = document.createElement("div");
    label.textContent = `Invite for ${payload.email} (${payload.role}). Share this link:`;
    const row = document.createElement("div");
    row.className = "invite-link-row";
    const input = document.createElement("input");
    input.readOnly = true;
    input.value = payload.inviteUrl;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn secondary";
    copy.textContent = "Copy";
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(payload.inviteUrl);
      copy.textContent = "Copied";
      setTimeout(() => {
        copy.textContent = "Copy";
      }, 1500);
    });
    row.append(input, copy);
    $("inviteStatus").append(label, row);
    $("inviteEmail").value = "";
    await loadTeam();
  } catch (error) {
    $("inviteStatus").textContent = `error: ${error.message}`;
  }
}

function openDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
}

function closeDialog(id) {
  const dialog = $(id);
  if (dialog.open) dialog.close();
}

async function openProviderDialog() {
  if (state.providerPresets.length === 0) await loadProvider();
  renderProviderPresets();
  const kind = state.provider?.provider || "openai";
  state.selectedProviderId = kind;
  updateProviderLabel();
  $("providerBaseUrl").value = state.provider?.baseUrl || "";
  $("providerApiKey").value = "";
  $("providerDialogStatus").textContent = "";
  $("providerAdvanced").open = kind === "custom";
  closeProviderMenu();
  openDialog("providerDialog");
}

function openInviteDialog() {
  $("inviteStatus").textContent = "";
  openDialog("inviteDialog");
}

function renderKnowledgeBases() {
  const list = $("knowledgeList");
  list.replaceChildren();
  if (state.knowledgeBases.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No collections yet. Create one above.";
    list.append(empty);
    return;
  }
  for (const kb of state.knowledgeBases) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "knowledge-row";
    row.classList.toggle("active", kb.id === state.knowledgeBaseId);
    row.setAttribute("aria-pressed", String(kb.id === state.knowledgeBaseId));
    const name = document.createElement("span");
    name.className = "knowledge-name";
    name.textContent = kb.name;
    if (kb.is_default) name.append(" ", defaultBadge());
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${kb.status || "ready"} · ${kb.document_count ?? 0} docs · ${kb.chunk_count ?? 0} chunks · ${kb.citation_mode || "document"} citations`;
    row.append(name, meta);
    row.addEventListener("click", () => {
      state.knowledgeBaseId = kb.id;
      renderKnowledgeBases();
      loadKnowledgeDocuments().catch((error) => setKnowledgeStatus(error.message));
    });
    list.append(row);
  }
}

function setKnowledgeStatus(text) {
  $("knowledgeUploadStatus").textContent = text || "";
}

async function loadKnowledge() {
  setKnowledgeStatus("Loading collections…");
  const payload = await api("GET", "/v1/knowledge-bases");
  state.knowledgeBases = payload.knowledgeBases || [];
  if (!state.knowledgeBaseId && state.knowledgeBases[0]) {
    state.knowledgeBaseId = state.knowledgeBases[0].id;
  }
  renderKnowledgeBases();
  await loadKnowledgeAgents();
  if (state.knowledgeBaseId) {
    await loadKnowledgeDocuments();
    await loadKnowledgeEvents();
  }
  setKnowledgeStatus(state.knowledgeBases.length === 0 ? "Create a collection to begin." : "");
}

async function loadKnowledgeAgents() {
  if (state.agents.length === 0) {
    const payload = await api("GET", "/v1/agents");
    state.agents = payload.agents || [];
  }
  const select = $("knowledgeAgent");
  const current = select.value;
  select.replaceChildren();
  if (state.agents.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No agents yet";
    select.append(option);
    return;
  }
  for (const agent of state.agents) {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = agent.name || agent.id;
    select.append(option);
  }
  if (current && state.agents.some((agent) => agent.id === current)) select.value = current;
}

async function loadKnowledgeEvents() {
  if (!state.knowledgeBaseId) return;
  const container = $("knowledgeEvents");
  container.replaceChildren();
  const payload = await api(
    "GET",
    `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/events?limit=20`,
  );
  const events = (payload.events || []).slice().reverse();
  if (events.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No knowledge activity yet.";
    container.append(empty);
    return;
  }
  for (const event of events) {
    const row = document.createElement("div");
    row.className = "knowledge-result";
    const title = document.createElement("div");
    title.className = "knowledge-name";
    title.textContent = event.summary;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${event.type} · ${relativeTime(event.created_at)}`;
    row.append(title, meta);
    container.append(row);
  }
}

async function loadKnowledgeDocuments() {
  const container = $("knowledgeDocuments");
  container.replaceChildren();
  if (!state.knowledgeBaseId) return;
  const payload = await api(
    "GET",
    `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents?limit=50`,
  );
  const documents = payload.documents || [];
  if (documents.length === 0) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "No documents in this collection.";
    container.append(empty);
    return;
  }
  for (const doc of documents) {
    const row = document.createElement("div");
    row.className = "knowledge-document";
    const text = document.createElement("div");
    const name = document.createElement("div");
    name.className = "knowledge-name";
    name.textContent = doc.filename;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${doc.status} · v${doc.current_version} · ${Math.round((doc.size_bytes || 0) / 1024)} KB${doc.error ? ` · ${doc.error}` : ""}`;
    text.append(name, meta);
    const actions = document.createElement("div");
    actions.className = "knowledge-actions";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "text-button";
    preview.textContent = "Preview";
    preview.addEventListener("click", async () => {
      try {
        const payload = await api(
          "GET",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}/chunks?limit=20&includeParents=true`,
        );
        const container = $("knowledgeResults");
        container.replaceChildren();
        for (const chunk of payload.chunks || []) {
          const card = document.createElement("article");
          card.className = "knowledge-result";
          const title = document.createElement("div");
          title.className = "knowledge-name";
          title.textContent = `${chunk.metadata?.kind || "chunk"} · #${chunk.ordinal}`;
          const body = document.createElement("p");
          body.textContent = String(chunk.content || "").slice(0, 800);
          const meta = document.createElement("div");
          meta.className = "meta";
          meta.textContent = `${chunk.token_count} tokens${chunk.metadata?.heading ? ` · ${chunk.metadata.heading}` : ""}`;
          card.append(title, body, meta);
          container.append(card);
        }
        setKnowledgeStatus(`Showing ${payload.chunks?.length || 0} chunks for ${doc.filename}.`);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    const reindex = document.createElement("button");
    reindex.type = "button";
    reindex.className = "text-button";
    reindex.textContent = "Reindex";
    reindex.addEventListener("click", async () => {
      try {
        const result = await api(
          "POST",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}/reindex`,
          {},
        );
        setKnowledgeStatus(`Reindex queued (${result.job.status}).`);
        await pollKnowledgeJob(state.knowledgeBaseId, result.job.id);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "text-button danger";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Delete ${doc.filename}?`)) return;
      try {
        await api(
          "DELETE",
          `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/documents/${encodeURIComponent(doc.id)}`,
        );
        await loadKnowledgeDocuments();
        setKnowledgeStatus(`${doc.filename} deleted.`);
      } catch (error) {
        setKnowledgeStatus(error.message);
      }
    });
    actions.append(preview, reindex, remove);
    row.append(text, actions);
    container.append(row);
  }
}

async function createKnowledgeBase() {
  const name = $("knowledgeName").value.trim();
  const description = $("knowledgeDescription").value.trim();
  if (!name) {
    setKnowledgeStatus("Enter a collection name.");
    return;
  }
  try {
    const result = await api("POST", "/v1/knowledge-bases", {
      name,
      ...(description ? { description } : {}),
    });
    state.knowledgeBaseId = result.knowledgeBase.id;
    $("knowledgeName").value = "";
    $("knowledgeDescription").value = "";
    await loadKnowledge();
    setKnowledgeStatus(`Created ${result.knowledgeBase.name}.`);
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function pollKnowledgeJob(kbId, jobId, statusElement = $("knowledgeUploadStatus")) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      const payload = await api(
        "GET",
        `/v1/knowledge-bases/${encodeURIComponent(kbId)}/jobs?limit=25`,
      );
      const job = (payload.jobs || []).find((entry) => entry.id === jobId);
      if (!job) continue;
      statusElement.textContent = `${job.stage || job.type}: ${job.progress ?? 0}% (${job.status})`;
      if (["done", "failed", "dead", "cancelled"].includes(job.status)) {
        statusElement.textContent =
          job.status === "done"
            ? `Indexed successfully${job.metrics?.chunks ? ` · ${job.metrics.chunks} chunks` : ""}.`
            : `Ingestion ${job.status}: ${job.error || "unknown error"}`;
        await loadKnowledge();
        return;
      }
    } catch (error) {
      statusElement.textContent = error.message;
      return;
    }
  }
  statusElement.textContent = "Ingestion is still running. Check Jobs in the API.";
}

async function uploadKnowledgeFile() {
  const file = state.knowledgeDroppedFile || $("knowledgeFile").files?.[0];
  if (!state.knowledgeBaseId) {
    setKnowledgeStatus("Create or select a collection first.");
    return;
  }
  if (!file) {
    setKnowledgeStatus("Choose a file to upload.");
    return;
  }
  setKnowledgeStatus(`Uploading ${file.name}…`);
  try {
    const complete = await uploadFileToKnowledgeBase(
      state.knowledgeBaseId,
      file,
      $("knowledgeUploadStatus"),
    );
    state.knowledgeDroppedFile = null;
    $("knowledgeFile").value = "";
    setKnowledgeStatus("Upload complete. Indexing…");
    await pollKnowledgeJob(state.knowledgeBaseId, complete.job.id);
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function searchKnowledgeBase() {
  const query = $("knowledgeQuery").value.trim();
  const container = $("knowledgeResults");
  container.replaceChildren();
  if (!state.knowledgeBaseId || !query) {
    setKnowledgeStatus("Select a collection and enter a query.");
    return;
  }
  try {
    const filterText = $("knowledgeFilter").value.trim();
    let filter;
    if (filterText) {
      try {
        filter = JSON.parse(filterText);
      } catch {
        setKnowledgeStatus("Metadata filter must be valid JSON.");
        return;
      }
    }
    const result = await api(
      "POST",
      `/v1/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}/search`,
      {
        query,
        debug: true,
        citationMode: $("knowledgeCitationMode").value,
        ...(filter ? { filter } : {}),
      },
    );
    if (result.noEvidence) {
      const empty = document.createElement("p");
      empty.className = "meta";
      empty.textContent = "No evidence found. Try a different query or add documents.";
      container.append(empty);
      return;
    }
    for (const snippet of result.snippets || []) {
      const card = document.createElement("article");
      card.className = "knowledge-result";
      const title = document.createElement("div");
      title.className = "knowledge-name";
      title.textContent = snippet.title || snippet.source;
      const body = document.createElement("p");
      body.textContent = snippet.content;
      const meta = document.createElement("div");
      meta.className = "meta";
      const citation = (result.citations || []).find((entry) => entry.source === snippet.source);
      meta.textContent = `${snippet.source}${citation?.page ? ` · page ${citation.page}` : ""}${citation?.section ? ` · ${citation.section}` : ""}${snippet.score !== undefined ? ` · score ${Number(snippet.score).toFixed(2)}` : ""}`;
      card.append(title, body, meta);
      container.append(card);
    }
  } catch (error) {
    setKnowledgeStatus(error.message);
  }
}

async function attachKnowledgeToAgent() {
  const agentId = $("knowledgeAgent").value;
  if (!agentId || !state.knowledgeBaseId) {
    $("knowledgeAttachStatus").textContent = "Select an agent and a collection.";
    return;
  }
  try {
    await api("POST", `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases`, {
      kbId: state.knowledgeBaseId,
    });
    $("knowledgeAttachStatus").textContent = "Attached to the latest agent version.";
  } catch (error) {
    $("knowledgeAttachStatus").textContent = error.message;
  }
}

async function detachKnowledgeFromAgent() {
  const agentId = $("knowledgeAgent").value;
  if (!agentId || !state.knowledgeBaseId) {
    $("knowledgeAttachStatus").textContent = "Select an agent and a collection.";
    return;
  }
  try {
    const result = await api(
      "DELETE",
      `/v1/agents/${encodeURIComponent(agentId)}/knowledge-bases/${encodeURIComponent(state.knowledgeBaseId)}`,
    );
    $("knowledgeAttachStatus").textContent = result.detached
      ? "Detached from the latest agent version."
      : "No attachment found.";
  } catch (error) {
    $("knowledgeAttachStatus").textContent = error.message;
  }
}

async function runKnowledgeRetention() {
  try {
    const result = await api("POST", "/v1/knowledge/retention", {});
    $("knowledgeOpsStatus").textContent = `Retention: ${JSON.stringify(result.retention)}`;
    await loadKnowledge();
  } catch (error) {
    $("knowledgeOpsStatus").textContent = error.message;
  }
}

async function toggleKnowledgeLegalHold() {
  try {
    const tenant = await api("GET", "/v1/tenant");
    const enabled = !tenant.tenant?.legal_hold;
    await api("PUT", "/v1/tenant/legal-hold", { enabled });
    $("knowledgeOpsStatus").textContent = `Legal hold ${enabled ? "enabled" : "disabled"}.`;
  } catch (error) {
    $("knowledgeOpsStatus").textContent = error.message;
  }
}

function showSettingsTab(tab) {
  for (const button of document.querySelectorAll(".settings-tab")) {
    button.classList.toggle("active", button.dataset.settingsTab === tab);
  }
  for (const panel of document.querySelectorAll(".settings-panel")) {
    panel.hidden = panel.dataset.settingsPanel !== tab;
  }
  $("systemDialog").classList.toggle("tools-wide", tab === "tools");
}

function openSystem(tab) {
  $("sessionInfo").textContent = state.session
    ? `${state.session.email || state.session.principalId} · ${state.session.role} · ${state.session.tenantId}`
    : "";
  const admin = state.session?.role === "admin";
  for (const id of ["tabProvider", "tabApiKeys", "tabTools", "tabTeam", "tabSystem"]) {
    $(id).hidden = !admin;
  }
  showSettingsTab(tab ?? (admin ? "provider" : "advanced"));
  if (admin) {
    loadProvider().catch(() => undefined);
    loadTeam().catch(() => undefined);
    loadApiKeys().catch(() => undefined);
    loadCredentials().catch(() => undefined);
    loadSystem().catch(() => undefined);
    if (tab === "tools") loadMcp().catch(() => undefined);
  }
  if (!$("systemDialog").open) $("systemDialog").showModal();
}

function closeSystem() {
  for (const id of ["providerDialog", "apiKeyDialog", "credentialDialog", "inviteDialog", "openIdDialog", "deadJobsDialog"]) {
    closeDialog(id);
  }
  if ($("systemDialog").open) $("systemDialog").close();
}

function autosize() {
  const input = $("message");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 190)}px`;
}

function bindEvents() {
  bindModelMenus();
  $("loginForm").addEventListener("submit", emailLogin);
  $("registerForm").addEventListener("submit", registerAccount);
  $("apiKeyForm").addEventListener("submit", apiKeyLogin);
  $("showRegister").addEventListener("click", () => showAuthView("register"));
  $("useApiKey").addEventListener("click", () => showAuthView("apiKey"));
  $("backToLogin").addEventListener("click", () => showAuthView("login"));
  $("backToLoginApi").addEventListener("click", () => showAuthView("login"));
  $("providerForm").addEventListener("submit", saveProvider);
  $("apiKeyCreateForm").addEventListener("submit", createApiKey);
  $("credentialForm").addEventListener("submit", createCredential);
  $("inviteForm").addEventListener("submit", createInvite);
  $("openIdForm").addEventListener("submit", loadIds);
  $("configureProvider").addEventListener("click", openProviderDialog);
  $("createApiKeyButton").addEventListener("click", () => openDialog("apiKeyDialog"));
  $("addCredentialButton").addEventListener("click", () => openDialog("credentialDialog"));
  $("inviteButton").addEventListener("click", openInviteDialog);
  $("openIdButton").addEventListener("click", () => openDialog("openIdDialog"));
  $("deadJobsButton").addEventListener("click", () => openDialog("deadJobsDialog"));
  $("providerCancel").addEventListener("click", () => closeDialog("providerDialog"));
  $("providerClose").addEventListener("click", () => closeDialog("providerDialog"));
  $("apiKeyCancel").addEventListener("click", () => closeDialog("apiKeyDialog"));
  $("apiKeyClose").addEventListener("click", () => closeDialog("apiKeyDialog"));
  $("credentialCancel").addEventListener("click", () => closeDialog("credentialDialog"));
  $("credentialClose").addEventListener("click", () => closeDialog("credentialDialog"));
  $("inviteCancel").addEventListener("click", () => closeDialog("inviteDialog"));
  $("inviteClose").addEventListener("click", () => closeDialog("inviteDialog"));
  $("openIdCancel").addEventListener("click", () => closeDialog("openIdDialog"));
  $("openIdClose").addEventListener("click", () => closeDialog("openIdDialog"));
  $("deadJobsClose").addEventListener("click", () => closeDialog("deadJobsDialog"));
  $("createKnowledgeBaseButton").addEventListener("click", () => createKnowledgeBase());
  $("openAttachKnowledge").addEventListener("click", () => openAttachKnowledgeDialog());
  $("attachKnowledgeSearch").addEventListener("input", (event) => {
    state.attachKnowledgeSearch = event.target.value;
    renderAttachKnowledgeTable();
  });
  $("attachKnowledgeCreate").addEventListener("click", () => {
    openCreateCollectionDialog(state.collectionPickerMode);
  });
  $("attachKnowledgeCreateEmpty").addEventListener("click", () => {
    openCreateCollectionDialog(state.collectionPickerMode);
  });
  $("changeUploadKnowledgeDestination").addEventListener("click", () => {
    void openCollectionDestinationPicker();
  });
  $("createCollectionForm").addEventListener("submit", createCollectionFromDialog);
  $("createCollectionCancel").addEventListener("click", () => closeDialog("createCollectionDialog"));
  $("createCollectionClose").addEventListener("click", () => closeDialog("createCollectionDialog"));
  $("attachKnowledgeUpload").addEventListener("click", () => {
    closeDialog("attachKnowledgeDialog");
    void openUploadKnowledgeDialog();
  });
  $("knowledgePreviewClose").addEventListener("click", () => closeDialog("knowledgePreviewDialog"));
  $("knowledgePreviewCloseButton").addEventListener("click", () => closeDialog("knowledgePreviewDialog"));
  $("knowledgePreviewSearchButton").addEventListener("click", () => searchKnowledgePreview());
  $("knowledgePreviewQuery").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchKnowledgePreview();
    }
  });
  $("openUploadKnowledge").addEventListener("click", () => openUploadKnowledgeDialog());
  $("attachKnowledgeForm").addEventListener("submit", saveAttachKnowledge);
  $("attachKnowledgeCancel").addEventListener("click", () => closeDialog("attachKnowledgeDialog"));
  $("attachKnowledgeClose").addEventListener("click", () => closeDialog("attachKnowledgeDialog"));
  $("uploadKnowledgeForm").addEventListener("submit", uploadKnowledgeFromDialog);
  $("uploadSourceFilesTab").addEventListener("click", () => setUploadSourceMode("files"));
  $("uploadSourceTextTab").addEventListener("click", () => setUploadSourceMode("text"));
  $("uploadKnowledgeCancel").addEventListener("click", () => closeDialog("uploadKnowledgeDialog"));
  $("uploadKnowledgeClose").addEventListener("click", () => closeDialog("uploadKnowledgeDialog"));
  $("attachKnowledgeButton").addEventListener("click", () => attachKnowledgeToAgent());
  $("detachKnowledgeButton").addEventListener("click", () => detachKnowledgeFromAgent());
  $("runKnowledgeRetention").addEventListener("click", () => runKnowledgeRetention());
  $("toggleKnowledgeLegalHold").addEventListener("click", () => toggleKnowledgeLegalHold());
  const dropZone = $("knowledgeDropZone");
  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropZone.classList.add("drop-active");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drop-active"));
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropZone.classList.remove("drop-active");
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    state.knowledgeDroppedFile = file;
    setKnowledgeStatus(`Ready to upload ${file.name} (${Math.round(file.size / 1024)} KB).`);
  });
  $("uploadKnowledgeButton").addEventListener("click", () => uploadKnowledgeFile());
  $("searchKnowledgeButton").addEventListener("click", () => searchKnowledgeBase());
  $("knowledgeQuery").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      searchKnowledgeBase();
    }
  });
  for (const tab of document.querySelectorAll(".agent-tab")) {
    tab.addEventListener("click", () => showAgentTab(tab.dataset.agentTab));
  }
  for (const tab of document.querySelectorAll(".settings-tab")) {
    tab.addEventListener("click", () => {
      showSettingsTab(tab.dataset.settingsTab);
      if (tab.dataset.settingsTab === "knowledge") {
        loadKnowledge().catch((error) => setKnowledgeStatus(error.message));
      }
      if (tab.dataset.settingsTab === "tools") {
        loadMcp().catch((error) => setMcpStatus(error.message));
      }
    });
  }
  $("providerSelectButton").addEventListener("click", toggleProviderMenu);
  $("providerSearch").addEventListener("input", (event) => {
    renderProviderPresets(event.target.value);
  });
  $("providerSelectButton").addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeProviderMenu();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".provider-picker")) closeProviderMenu();
    if (!event.target.closest(".model-picker")) agentModelMenu?.close();
    if (!event.target.closest(".chat-model-picker")) chatModelMenu?.close();
    if (!event.target.closest(".approval-mode-picker")) closeApprovalModeMenu();
  });
  $("logout").addEventListener("click", logout);
  $("newAgent").addEventListener("click", () => openAgentDialog("create"));
  $("configureAgent").addEventListener("click", () => openAgentDialog("edit"));
  $("newConversation").addEventListener("click", () => newConversation().catch((error) => toast(error.message)));
  $("agentMenu").addEventListener("click", () => {
    if (window.innerWidth <= 980) document.body.classList.toggle("sidebar-open");
  });
  $("send").addEventListener("click", () => {
    if (isRunActive()) void cancelRun();
    else void sendMessage();
  });
  $("message").addEventListener("input", autosize);
  $("message").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendMessage();
    }
  });
  $("loadOlder").addEventListener("click", () => loadOlder().catch((error) => toast(error.message)));
  $("approve").addEventListener("click", () => decide(true));
  $("deny").addEventListener("click", () => decide(false));
  $("approvalModeButton").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleApprovalModeMenu();
  });
  $("approvalModeChip").addEventListener("click", () => toggleApprovalModeMenu());
  for (const option of document.querySelectorAll("[data-approval-mode]")) {
    option.addEventListener("click", () => void selectApprovalMode(option.dataset.approvalMode));
  }
  $("customPolicySave").addEventListener("click", () => void saveCustomPolicy());
  $("customPolicyCancel").addEventListener("click", () => $("customPolicyDialog").close());
  $("customPolicyClose").addEventListener("click", () => $("customPolicyDialog").close());
  $("openApprovals").addEventListener("click", () => openApprovalsInbox("pending"));
  $("approvalsClose").addEventListener("click", () => $("approvalsDialog").close());
  $("approvalsDone").addEventListener("click", () => $("approvalsDialog").close());
  $("approvalsTabPending").addEventListener("click", () => {
    state.approvalsTab = "pending";
    void loadApprovals();
  });
  $("approvalsTabHistory").addEventListener("click", () => {
    state.approvalsTab = "history";
    void loadApprovals();
  });
  $("approvalsSelectAll").addEventListener("change", (event) => {
    state.approvalsSelected = new Set();
    if (event.target.checked) {
      for (const row of state.approvalsCache || []) state.approvalsSelected.add(row.id);
    }
    for (const check of document.querySelectorAll(".approval-select")) {
      check.checked = event.target.checked;
    }
    updateApprovalSelection();
  });
  $("approvalsApproveSelected").addEventListener("click", () => void decideSelectedApprovals(true));
  $("approvalsDenySelected").addEventListener("click", () => void decideSelectedApprovals(false));
  $("approvalsRiskFilter").addEventListener("change", (event) => {
    state.approvalsRisk = event.target.value;
    void loadApprovals();
  });
  $("approvalsExport").addEventListener("click", () => {
    window.location.assign("/v1/approvals/audit?format=csv");
  });
  $("approvalsRevokeAll").addEventListener("click", () => {
    if (!window.confirm("Revoke all pending approvals for this tenant?")) return;
    api("POST", "/v1/approvals/revoke-all", {})
      .then(async () => {
        await loadApprovals();
        await refreshApprovalsBadge();
        toast("All pending approvals were revoked.");
      })
      .catch((error) => {
        $("approvalsStatus").textContent = error.message;
      });
  });
  $("refresh").addEventListener("click", refresh);
  $("runChip").addEventListener("click", openActivity);
  $("activityClose").addEventListener("click", closeActivity);
  $("liveActivityDetails").addEventListener("click", () => void openActivity());
  $("liveActivityToggle").addEventListener("click", () => {
    if (!state.activity) return;
    state.activity.collapsed = !state.activity.collapsed;
    state.activity.expandedRoot = !state.activity.collapsed;
    renderActivity();
  });
  $("openSystem").addEventListener("click", () => openSystem());
  $("systemClose").addEventListener("click", closeSystem);
  $("loadIds").addEventListener("click", loadIds);
  $("listDead").addEventListener("click", listDeadJobs);
  $("reclaim").addEventListener("click", reclaimJobs);
  $("replayJob").addEventListener("click", replayJob);
  $("agentForm").addEventListener("submit", saveAgent);
  $("agentDialogClose").addEventListener("click", closeAgentDialog);
  $("agentDialogCancel").addEventListener("click", closeAgentDialog);
  $("agentDialog").addEventListener("close", () => {});
  $("addCustomMcpButton").addEventListener("click", () => openMcpConnectionDialog());
  $("agentBrowseTools").addEventListener("click", () => void openToolsSettings());
  $("agentAddCustomMcp").addEventListener("click", () => openMcpConnectionDialog());
  $("mcpTabCatalogue").addEventListener("click", () => {
    state.mcpTab = "catalogue";
    renderMcp();
  });
  $("mcpTabConnected").addEventListener("click", () => {
    state.mcpTab = "connected";
    renderMcp();
  });
  $("mcpSearch").addEventListener("input", (event) => {
    state.mcpSearch = event.target.value;
    renderMcpCatalogue();
  });
  $("mcpConnectionForm").addEventListener("submit", submitMcpConnection);
  $("mcpConnectionCancel").addEventListener("click", () => closeDialog("mcpConnectionDialog"));
  $("mcpConnectionClose").addEventListener("click", () => closeDialog("mcpConnectionDialog"));
  $("mcpAuthType").addEventListener("change", updateMcpAuthFields);
  $("mcpIconFile").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      $("mcpConnectionStatus").textContent = "Choose a PNG, JPEG, or WebP image.";
      return;
    }
    if (file.size > 10 * 1024) {
      $("mcpConnectionStatus").textContent = "Icons must be 10 KB or smaller.";
      return;
    }
    const reader = new window.FileReader();
    reader.onload = () => {
      state.mcpIconData = String(reader.result || "");
      renderMcpIconPreview();
    };
    reader.readAsDataURL(file);
  });
  $("mcpIconClear").addEventListener("click", () => {
    state.mcpIconData = null;
    $("mcpIconFile").value = "";
    renderMcpIconPreview();
  });
  $("mcpDetailClose").addEventListener("click", () => closeDialog("mcpDetailDialog"));
  $("mcpDetailReconnect").addEventListener("click", () => {
    if (state.mcpDetailId) void startMcpOAuth(state.mcpDetailId);
  });
  $("mcpDetailRefresh").addEventListener("click", () => {
    if (state.mcpDetailId) void discoverMcp(state.mcpDetailId);
  });
  $("mcpDetailDisconnect").addEventListener("click", () => {
    if (state.mcpDetailId) void disconnectMcp(state.mcpDetailId);
  });
  $("mcpDetailDelete").addEventListener("click", () => {
    if (state.mcpDetailId) void deleteMcp(state.mcpDetailId);
  });
  bindUploadDropZone();
}

bindEvents();
restoreSession().catch((error) => {
  $("authError").textContent = error.message;
  loadAuthConfig().catch(() => undefined);
});
