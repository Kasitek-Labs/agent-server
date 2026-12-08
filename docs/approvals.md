# Approvals

Approvals gate every tool call, regardless of where the tool came from. The
host, not the model, enforces the policy.

## Modes

| Mode | Behavior |
| --- | --- |
| `ask` | Reads run; writes, deletes, external, financial, and admin tools ask. |
| `auto` | Low-risk actions are auto-reviewed; risky actions still ask. |
| `full` | Allowed tools run without prompts. Hard denies still apply. |
| `custom` | Rules decide. Anything unmatched asks. |

The composer selector stores the mode at conversation scope, or at agent scope
when no conversation exists. "Save as default for this agent" also writes an
agent policy.

## Policy precedence

`deny -> ask -> allow -> mode default`

Deny always wins across scopes. A locked org policy cannot be overridden by an
agent or conversation policy; the API returns `POLICY_LOCKED` for narrower
writes. Rules match `source`, `tool`, `connection`, `risk`, and `target`, with
glob support (`mcp_linear__*`).

Built-in hard denies cover secrets, credentials, API keys, database drops,
tenant deletion, system purge, and admin mutations. A hard deny cannot be
overridden by an approval or by full-access mode.

## Scopes

- `once` — this exact request
- `session` — this session (conversation), tool, and target; the legacy `conversation` value is still accepted
- `agent` — this agent, tool, and target
- `connection` — this connection and tool
- `tool` — this tool across the tenant
- `target` — this exact target
- `always` — this tool and target across the tenant

Approvals are bound to a SHA-256 fingerprint of source, tool, and canonical
arguments. Edited arguments are re-validated against the tool schema, get a new
fingerprint, re-run the hard-deny and policy checks, and do not re-run
auto-review. The model receives the edited arguments alongside the tool result:
`{ "result": ..., "editedArguments": ... }`. Sticky decisions are stored in
`approval_decisions` and re-applied to later matching calls.

## API

- `GET /v1/approvals?status=pending|history&runId=&agentId=&conversationId=&risk=&requester=&source=&connectionId=`
- `GET /v1/approvals/:id`
- `POST /v1/approvals/:id/decision`
- `POST /v1/approvals/decide` (batch)
- `POST /v1/approvals/preview` (policy explanation and dry run)
- `POST /v1/approvals/revoke-all` (admin kill switch)
- `GET /v1/approvals/audit?format=csv` (admin audit export)
- `GET/PUT /v1/approval-policies`
- `GET /v1/approval-dispatch` and `POST /v1/approval-dispatch/:id/replay` (engine mode)

The decision body only carries `requestId`, `approved`, optional `scope`,
optional `editedArguments`, and optional `reason`. The server owns the pending
request and authority. Decisions are consumed atomically; replays return `409`.

## Escalation and second approvers

Policies may set `escalation.afterSeconds`, `escalation.role`, and
`escalation.requireSecondApprover`. Overdue pending requests are marked
escalated and emit `approval.escalated`. When a second approver is required, the
first approval records an `approval_signoffs` row and the request stays pending
until a different authorized principal signs off. The same principal cannot
sign twice.

## Notifications

Set `APPROVAL_WEBHOOK_URL` (optional `APPROVAL_WEBHOOK_SECRET`). The server
POSTs an `approval.requested` payload with a Slack/Teams-compatible `text`
field. Integrations can route the hook to email or a chat channel. Failures are
logged and never block the run.

## Durability and expiry

Pending approvals live in `approval_requests`; the canonical run shape is
`pending_approvals` JSONB (there is no singular path). One assistant turn can
suspend with several pending approvals; the run resumes only after the batch is
decided, and decisions already recorded are applied together. Pending requests
expire after 24 hours by default. Expired requests emit `approval.expired` and fail
the waiting run with `APPROVAL_EXPIRED`. Engine mode uses `approval_dispatch`
with retries and statuses `pending`, `dispatching`, `delivered`, and `failed`.

## Security invariants

- The server authenticates and authorizes reviewers. Run ownership is not
  authorization by itself for escalated approvals.
- Hard deny rules cannot be approved away.
- Malformed arguments fail before policy evaluation; malformed persisted rules
  are dropped and the mode default fails closed.
- Arguments and tool descriptions are untrusted display content.
- Idempotency keys are deterministic: `sha256(runId + callId + source + tool +
  fingerprint)`. HTTP tools use the `idempotency-key` header and MCP tools use
  `_meta` when supported.

## Verification

- Runtime: `pnpm verify` (typecheck, build, 150 tests, pack check).
- Server: `pnpm lint`, `pnpm typecheck`, `pnpm test` with `DATABASE_URL` set (266 tests).
- UI: Playwright coverage in `test/server.test.ts` for mode selection, inline
  cards, approve, deny, scopes, batch inbox, history, mobile layout, and MCP
  approvals.
- Guard test: `test/approval-guard.test.ts` fails if legacy tables, dual-write,
  the connection-level toggle, or singular pending fields return.
