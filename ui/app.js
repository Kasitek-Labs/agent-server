const state = {
  csrfToken: "",
  authenticated: false,
  agentId: null,
  deploymentId: null,
  conversationId: null,
  runId: null,
  oldestSequence: null,
};
const $ = (id) => document.getElementById(id);
const status = (text) => { $("status").textContent = text; };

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
    state.authenticated = false;
    state.csrfToken = "";
    status("Session expired. Sign in again.");
  }
  if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
  return payload;
}

function signedIn(session) {
  state.authenticated = true;
  state.csrfToken = session.csrfToken;
  status(`signed in as ${session.principalId} (${session.role}) in ${session.tenantId}`);
}

async function restoreSession() {
  const response = await fetch("/ui/session", { credentials: "same-origin" });
  if (!response.ok) {
    state.authenticated = false;
    state.csrfToken = "";
    status("Sign in with an API key. The key is exchanged for an HttpOnly session.");
    return;
  }
  signedIn(await response.json());
}

async function login() {
  const apiKey = $("apiKey").value.trim();
  if (!apiKey) return status("Enter an API key.");
  const response = await fetch("/ui/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ apiKey }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(payload?.error?.message || `HTTP ${response.status}`);
  $("apiKey").value = "";
  signedIn(payload);
}

async function logout() {
  try {
    await fetch("/ui/session", {
      method: "DELETE",
      headers: state.csrfToken ? { "x-csrf-token": state.csrfToken } : {},
      credentials: "same-origin",
    });
  } finally {
    state.authenticated = false;
    state.csrfToken = "";
    state.agentId = null;
    state.deploymentId = null;
    state.conversationId = null;
    state.runId = null;
    status("Signed out.");
  }
}

function renderTranscript(messages) {
  $("transcript").innerHTML = "";
  for (const message of messages || []) {
    const div = document.createElement("div");
    div.className = `msg ${message.role || ""}`;
    div.textContent = `${message.role || "message"}: ${message.content || ""}`;
    $("transcript").appendChild(div);
  }
}

async function refresh() {
  if (!state.conversationId) return;
  const conversation = await api("GET", `/v1/conversations/${state.conversationId}?limit=100`);
  renderTranscript(conversation.messages);
  state.oldestSequence = conversation.messages?.[0]?.sequence ?? null;
  const tree = await api("GET", `/v1/conversations/${state.conversationId}/tree`);
  $("tree").textContent = tree.sessions.length
    ? tree.sessions.map((s) => `${s.status}  ${s.mode}  ${s.agentId}  ${s.sessionId}`).join("\n")
    : "No specialist sessions yet.";
  if (state.runId) {
    const run = await api("GET", `/v1/runs/${state.runId}`);
    status(`run ${state.runId}: ${run.run.status}`);
    const events = await api("GET", `/v1/runs/${state.runId}/events`);
    $("runEvents").textContent = events.events
      .slice(-20)
      .map((event) => `${event.id} ${event.type}`)
      .join("\n");
  }
}

async function loadOlder() {
  if (!state.conversationId || !state.oldestSequence) return status("No older messages to load.");
  const older = await api("GET", `/v1/conversations/${state.conversationId}?limit=100&before=${state.oldestSequence}`);
  if (!older.messages?.length) return status("No older messages.");
  state.oldestSequence = older.messages[0].sequence;
  const fragment = document.createDocumentFragment();
  for (const message of older.messages) {
    const div = document.createElement("div");
    div.className = `msg ${message.role || ""}`;
    div.textContent = `${message.role || "message"}: ${message.content || ""}`;
    fragment.appendChild(div);
  }
  $("transcript").prepend(fragment);
  status(`loaded ${older.messages.length} older messages`);
}

async function pollRun() {
  if (!state.runId) return;
  for (let i = 0; i < 120; i++) {
    const run = await api("GET", `/v1/runs/${state.runId}`);
    status(`run ${state.runId}: ${run.run.status}`);
    await refresh();
    if (["completed", "failed", "cancelled", "waiting", "handoff"].includes(run.run.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

$("saveKey").onclick = () => login().catch((error) => status(`error: ${error.message}`));
$("logout").onclick = () => logout().catch((error) => status(`error: ${error.message}`));

$("createAgent").onclick = async () => {
  try {
    status("creating agent...");
    const created = await api("POST", "/v1/agents", {
      name: $("agentName").value.trim(),
      config: { instructions: $("instructions").value, model: { model: $("model").value.trim() } },
    });
    state.agentId = created.id;
    const deployed = await api("POST", `/v1/agents/${created.id}/deploy`, {});
    state.deploymentId = deployed.id;
    status(`agent ${created.id} deployed as ${deployed.id}`);
  } catch (error) { status(`error: ${error.message}`); }
};

$("newConversation").onclick = async () => {
  if (!state.deploymentId) return status("Create and deploy an agent first.");
  try {
    const created = await api("POST", "/v1/conversations", { deploymentId: state.deploymentId });
    state.conversationId = created.id;
    state.runId = null;
    $("transcript").innerHTML = "";
    $("tree").textContent = "";
    status(`conversation ${created.id} active agent ${created.activeAgentId}`);
  } catch (error) { status(`error: ${error.message}`); }
};

$("send").onclick = async () => {
  if (!state.conversationId) return status("Create a conversation first.");
  try {
    const result = await api("POST", `/v1/conversations/${state.conversationId}/messages`, { content: $("message").value });
    state.runId = result.runId;
    $("message").value = "";
    await pollRun();
  } catch (error) { status(`error: ${error.message}`); }
};

$("loadIds").onclick = async () => {
  try {
    state.conversationId = $("conversationIdInput").value.trim() || null;
    state.runId = $("runIdInput").value.trim() || null;
    await refresh();
    if (state.runId) {
      const run = await api("GET", `/v1/runs/${state.runId}`);
      status(`run ${state.runId}: ${run.run.status}`);
    }
  } catch (error) { status(`error: ${error.message}`); }
};
$("refresh").onclick = () => refresh().catch((error) => status(`error: ${error.message}`));
$("loadOlder").onclick = () => loadOlder().catch((error) => status(`error: ${error.message}`));
$("listDead").onclick = async () => {
  try {
    const jobs = await api("GET", "/v1/outbox?status=dead");
    $("adminStatus").textContent = jobs.jobs.length
      ? jobs.jobs.map((job) => `${job.id} run=${job.run_id} attempts=${job.attempts} error=${job.last_error || ""}`).join("\n")
      : "No dead jobs.";
  } catch (error) { $("adminStatus").textContent = `error: ${error.message}`; }
};
$("reclaim").onclick = async () => {
  try {
    const result = await api("POST", "/v1/outbox/reclaim", {});
    $("adminStatus").textContent = `reclaimed ${result.reclaimed} expired jobs`;
  } catch (error) { $("adminStatus").textContent = `error: ${error.message}`; }
};
$("replayJob").onclick = async () => {
  const id = $("jobId").value.trim();
  if (!id) return $("adminStatus").textContent = "Enter a job ID.";
  try {
    await api("POST", `/v1/outbox/${encodeURIComponent(id)}/replay`, {});
    $("adminStatus").textContent = `replayed job ${id}`;
  } catch (error) { $("adminStatus").textContent = `error: ${error.message}`; }
};
$("approve").onclick = async () => { if (state.runId) { await api("POST", `/v1/runs/${state.runId}/approve`, { approved: true }); await pollRun(); } };
$("deny").onclick = async () => { if (state.runId) { await api("POST", `/v1/runs/${state.runId}/approve`, { approved: false }); await pollRun(); } };
$("cancelRun").onclick = async () => { if (state.runId) { await api("POST", `/v1/runs/${state.runId}/cancel`, { reason: "UI cancel" }); await pollRun(); } };

restoreSession().catch((error) => status(`error: ${error.message}`));
