import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 8766);
const baseUrl = `http://mcp-mock:${port}`;
const mcpUrl = `${baseUrl}/mcp`;

function json(res, body, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

function mcpResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function handleMcp(req, res, raw) {
  const authorization = req.headers.authorization;
  if (authorization !== "Bearer smoke-access" && authorization !== "Bearer smoke-access-2") {
    res.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp"`,
    });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    json(res, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  if (message.method === "initialize") {
    res.setHeader("mcp-session-id", "compose-smoke-session");
    json(res, mcpResult(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2026-07-28",
      capabilities: { tools: {} },
      serverInfo: { name: "compose-mcp-mock", version: "1.0.0" },
    }));
    return;
  }
  if (message.method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }
  if (message.method === "tools/list") {
    json(res, mcpResult(message.id, {
      tools: [
        {
          name: "echo",
          title: "Echo",
          description: "Echo a value",
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
          annotations: { readOnlyHint: true },
        },
      ],
    }));
    return;
  }
  if (message.method === "tools/call") {
    json(res, mcpResult(message.id, {
      content: [{ type: "text", text: `smoke:${String(message.params?.arguments?.value ?? "")}` }],
      isError: false,
    }));
    return;
  }
  json(res, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
}

function handleOAuth(req, res, url, raw) {
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    json(res, {
      resource: mcpUrl,
      authorization_servers: [baseUrl],
      scopes_supported: ["mcp"],
    });
    return true;
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    json(res, {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/authorize`,
      token_endpoint: `${baseUrl}/token`,
      registration_endpoint: `${baseUrl}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: false,
      authorization_response_iss_parameter_supported: true,
    });
    return true;
  }
  if (url.pathname === "/register" && req.method === "POST") {
    const body = JSON.parse(raw || "{}");
    json(res, {
      client_id: "compose-smoke-client",
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: body.redirect_uris ?? [],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }, 201);
    return true;
  }
  if (url.pathname === "/authorize" && req.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    if (!redirectUri || !state) {
      res.writeHead(400);
      res.end("missing redirect_uri or state");
      return true;
    }
    const target = new URL(redirectUri);
    target.searchParams.set("code", "smoke-code");
    target.searchParams.set("state", state);
    target.searchParams.set("iss", baseUrl);
    redirect(res, target.toString());
    return true;
  }
  if (url.pathname === "/token" && req.method === "POST") {
    const params = new URLSearchParams(raw);
    if (params.get("grant_type") === "authorization_code") {
      if (params.get("code") !== "smoke-code" || !params.get("code_verifier")) {
        json(res, { error: "invalid_grant" }, 400);
        return true;
      }
      json(res, {
        access_token: "smoke-access",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "smoke-refresh",
        scope: "mcp",
      });
      return true;
    }
    if (params.get("grant_type") === "refresh_token") {
      if (params.get("refresh_token") !== "smoke-refresh") {
        json(res, { error: "invalid_grant" }, 400);
        return true;
      }
      json(res, {
        access_token: "smoke-access-2",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "smoke-refresh-2",
        scope: "mcp",
      });
      return true;
    }
    json(res, { error: "unsupported_grant_type" }, 400);
    return true;
  }
  return false;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", baseUrl);
  const raw = req.method === "POST" ? await readBody(req) : "";
  if (url.pathname === "/health") {
    json(res, { status: "ok" });
    return;
  }
  if (url.pathname === "/mcp" && req.method === "POST") {
    handleMcp(req, res, raw);
    return;
  }
  if (handleOAuth(req, res, url, raw)) return;
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(JSON.stringify({ service: "mcp-mock", port, mcpUrl }));
});
