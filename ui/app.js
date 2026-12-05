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
    throw new Error(payload?.error?.message || `HTTP ${response.status}`);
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
  await bootWorkspace();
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
  await loadProvider().catch(() => undefined);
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
  $("message").placeholder = `Message ${state.agent.name}...`;
  $("configureAgent").disabled = false;
  renderAgents();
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
  scrollToBottom();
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
  $("working").hidden = !active;
  $("cancelRun").hidden = !(active || waiting);
  $("send").disabled = Boolean(active);
  $("approval").hidden = !waiting;
  if (!$("approval").hidden) {
    const pending = run?.pending_approval;
    if (pending) {
      const args = pending.arguments ? JSON.stringify(pending.arguments) : "";
      $("approvalDetail").textContent = `${pending.toolName || "Tool"} ${args}`.trim();
    } else {
      $("approvalDetail").textContent = "This run is waiting for a decision.";
    }
  }
  if (run) {
    setStatus(`run ${shortId(run.id)}: ${run.status}`);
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
  renderRun();
  await refreshConversation();
  if (state.activityOpen) await loadActivity({ quiet: true });
  if (TERMINAL_RUN.includes(payload.run.status)) {
    stopPolling();
    await loadConversations();
  }
}

async function newConversation() {
  if (!state.agent) {
    toast("Choose an agent first.");
    return null;
  }
  if (!state.deploymentId) {
    const deployed = await api("POST", `/v1/agents/${state.agent.id}/deploy`, {});
    state.deploymentId = deployed.id;
    await loadAgentDetail(state.agent.id);
  }
  const created = await api("POST", "/v1/conversations", { deploymentId: state.deploymentId });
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
  const content = $("message").value.trim();
  if (!content) return;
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
    const result = await api("POST", `/v1/conversations/${state.conversation.id}/messages`, { content });
    state.runId = result.runId;
    state.run = { id: result.runId, status: result.runStatus || "accepted", pending_approval: null };
    renderRun();
    setStatus(`run ${shortId(result.runId)}: ${state.run.status}`);
    await refreshConversation({ scroll: true });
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

async function decide(approved) {
  if (!state.runId) return;
  try {
    const payload = await api("POST", `/v1/runs/${state.runId}/approve`, {
      approved,
      ...(approved ? {} : { reason: "Denied in the workspace" }),
    });
    setStatus(`run ${shortId(state.runId)}: ${payload.status}`);
    await pollRunOnce();
    startPolling();
  } catch (error) {
    toast(error.message);
  }
}

async function cancelRun() {
  if (!state.runId) return;
  try {
    await api("POST", `/v1/runs/${state.runId}/cancel`, { reason: "Cancelled in the workspace" });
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

function openAgentDialog(mode) {
  state.dialogMode = mode;
  const editing = mode === "edit" && state.agent && state.agentDetail;
  const config = editing ? structuredClone(state.agentDetail.versions?.[0]?.config || {}) : {};
  state.dialogConfig = config;
  $("agentDialogTitle").textContent = editing ? `Configure ${state.agent.name}` : "New agent";
  $("agentName").value = editing ? state.agent.name : "";
  $("instructions").value = config.instructions || "";
  $("model").value = config.model?.model || "";
  $("maxTurns").value = config.limits?.maxTurns ?? "";
  $("maxTotalTokens").value = config.limits?.maxTotalTokens ?? "";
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

function renderToolChoices() {
  const selected = new Set(state.dialogConfig.toolIds || []);
  const container = $("toolsList");
  container.innerHTML = "";
  if (state.tools.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "No tools are registered on this server yet.";
    container.appendChild(empty);
    $("toolsSummary").textContent = "None";
    return;
  }
  for (const tool of state.tools) {
    const label = document.createElement("label");
    label.className = "check-row";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = tool.id;
    input.checked = selected.has(tool.id);
    input.addEventListener("change", updateToolSummary);
    const text = document.createElement("span");
    const name = document.createElement("span");
    name.textContent = tool.name;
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
  const count = [...$("toolsList").querySelectorAll("input:checked")].length;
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
    if (!config.model?.model) {
      const fallback = state.provider?.model || (state.provider ? "" : "openrouter/free");
      if (!fallback) {
        toast("Enter a model for this agent.");
        return;
      }
      config.model = { model: fallback };
    }
    const toolIds = [...$("toolsList").querySelectorAll("input:checked")].map((input) => input.value);
    if (toolIds.length > 0) config.toolIds = toolIds;
    else delete config.toolIds;
    const delegates = [...$("delegationList").querySelectorAll("input:checked")].map((input) => ({
      agentId: input.value,
    }));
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
      ["Approval", state.run.pending_approval?.toolName || "None"],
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
  const [toolsPayload, secretsPayload] = await Promise.all([
    api("GET", "/v1/tools"),
    api("GET", "/v1/secret-refs"),
  ]);
  const tools = $("toolsList");
  tools.innerHTML = "";
  const toolRows = toolsPayload.tools || [];
  if (toolRows.length === 0) {
    tools.textContent = "No tools registered yet.";
  } else {
    for (const tool of toolRows) {
      const row = document.createElement("div");
      row.className = "team-member";
      const name = document.createElement("span");
      name.textContent = tool.name;
      const kind = document.createElement("span");
      kind.textContent = tool.kind || "tool";
      row.append(name, kind);
      tools.appendChild(row);
    }
  }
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
}

function openSystem() {
  $("sessionInfo").textContent = state.session
    ? `${state.session.email || state.session.principalId} · ${state.session.role} · ${state.session.tenantId}`
    : "";
  const admin = state.session?.role === "admin";
  for (const id of ["tabProvider", "tabApiKeys", "tabTools", "tabTeam", "tabSystem"]) {
    $(id).hidden = !admin;
  }
  showSettingsTab(admin ? "provider" : "advanced");
  if (admin) {
    loadProvider().catch(() => undefined);
    loadTeam().catch(() => undefined);
    loadApiKeys().catch(() => undefined);
    loadCredentials().catch(() => undefined);
    loadSystem().catch(() => undefined);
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
  });
  $("logout").addEventListener("click", logout);
  $("newAgent").addEventListener("click", () => openAgentDialog("create"));
  $("configureAgent").addEventListener("click", () => openAgentDialog("edit"));
  $("newConversation").addEventListener("click", () => newConversation().catch((error) => toast(error.message)));
  $("agentMenu").addEventListener("click", () => {
    if (window.innerWidth <= 980) document.body.classList.toggle("sidebar-open");
  });
  $("send").addEventListener("click", sendMessage);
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
  $("cancelRun").addEventListener("click", cancelRun);
  $("refresh").addEventListener("click", refresh);
  $("runChip").addEventListener("click", openActivity);
  $("activityClose").addEventListener("click", closeActivity);
  $("openSystem").addEventListener("click", openSystem);
  $("systemClose").addEventListener("click", closeSystem);
  $("loadIds").addEventListener("click", loadIds);
  $("listDead").addEventListener("click", listDeadJobs);
  $("reclaim").addEventListener("click", reclaimJobs);
  $("replayJob").addEventListener("click", replayJob);
  $("agentForm").addEventListener("submit", saveAgent);
  $("agentDialogClose").addEventListener("click", closeAgentDialog);
  $("agentDialogCancel").addEventListener("click", closeAgentDialog);
  $("agentDialog").addEventListener("close", () => {});
  bindUploadDropZone();
}

bindEvents();
restoreSession().catch((error) => {
  $("authError").textContent = error.message;
  loadAuthConfig().catch(() => undefined);
});
