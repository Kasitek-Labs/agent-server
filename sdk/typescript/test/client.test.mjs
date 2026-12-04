import test from "node:test";
import assert from "node:assert/strict";
import { AgentServerClient } from "../dist/index.js";

test("client sends auth and parses responses", async () => {
  const calls = [];
  const client = new AgentServerClient({
    baseUrl: "http://example.test",
    apiKey: "key",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const result = await client.listAgents();
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].url, "http://example.test/v1/agents");
  assert.equal(calls[0].init.headers.authorization, "Bearer key");
});
