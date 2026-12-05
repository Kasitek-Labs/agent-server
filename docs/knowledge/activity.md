# Activity and provenance

Activity is a cross-cutting event model, not a knowledge-only feature. The same stream carries run, model, tool, knowledge, approval, child-agent, engine, session, and system activity.

## Event shape

```json
{
  "id": "1842",
  "tenantId": "tenant-a",
  "runId": "run-1",
  "conversationId": "conv-1",
  "sessionId": "sess-1",
  "agentId": "agent-1",
  "attempt": 1,
  "kind": "knowledge",
  "type": "search.completed",
  "summary": "Found 3 knowledge passages",
  "visibility": "user",
  "data": { "snippets": 3, "citations": 2, "latencyMs": 42 },
  "createdAt": "2026-12-05T12:00:00.000Z"
}
```

`kind` is one of `run`, `model`, `tool`, `knowledge`, `approval`, `child`, `engine`, `session`, `system`.

## Human-readable summaries

Summaries are stable, short, and safe for a user timeline:

- “Run started”, “Run completed”, “Run failed: …”
- “Calling search_knowledge”, “search_knowledge completed”
- “Retrieved 3 knowledge passages”, “No knowledge evidence found”
- “Waiting for approval: send_email”
- “Started task session with researcher”
- “Child agent asked: …”
- “Session sess-1 is idle”

Raw payloads remain in `data` for debugging. `visibility: internal` events (state transitions, deltas, token usage, step boundaries) are excluded from user queries unless an admin requests `includeInternal=true`.

## Persistence

Events are stored in `activity_events` with tenant, run, parent run, conversation, session, agent, attempt, kind, type, summary, visibility, data, and timestamp. `parent_run_id` links delegated child activity to the run that spawned it. Indexes support tenant + run + id, tenant + parent run + id, and tenant + conversation + id.

Knowledge ingestion and search also write `knowledge_events` with knowledge base, document, and job scope. These feed the knowledge event stream and the activity stream.

## Streaming and replay

- `GET /v1/activity/stream?runId=...` streams activity over SSE.
- `GET /v1/activity/stream?conversationId=...` streams a conversation.
- `GET /ui/activity/stream?conversationId=...` streams the same activity for the workspace UI using the HttpOnly UI session.
- `Last-Event-ID` or `?after=` replays from the last seen event.
- `GET /v1/runs/{id}/activity` and `GET /v1/conversations/{id}/activity` return persisted history.
- `GET /v1/knowledge-bases/{id}/events/stream` streams ingestion and search events.

The stream sends `event: activity` and a JSON `data` payload with the database ID. Clients should store the last ID and reconnect with it.

## Redaction and permissions

- Activity data passes through the server’s secret redaction before persistence.
- User-visible queries exclude `visibility: internal` unless the caller is an admin and explicitly requests internal events.
- Citations in activity are sanitized with the same citation mode as the run. Internal chunk IDs are never placed in user-visible citation fields.
- Tenant scoping is enforced on every query and stream.

## Internal provenance vs user-facing citations

Every retrieval records:

- knowledge base, document, document version, chunk, parent chunk
- source filename, page, section
- score, rank, filters, index version, latency

This provenance is stored in `knowledge_retrieval_logs` and returned only in debug search. User-facing citations are built from it according to the citation mode:

| Mode | Citation ID | Page/section | URI |
| -- | -- | -- | -- |
| `none` | none | no | no |
| `document` | document ID | no | no |
| `link` | document ID | no | authenticated document URL |
| `detailed` | document ID + page/section anchor | yes | authenticated document URL |

Chunk IDs never appear in user-facing citations. `run.completed` citations are sanitized before they are persisted or emitted.

## How each subsystem contributes

| Source | Examples |
| -- | -- |
| Runtime | run started/completed/failed, state transitions, model turns, tool calls, approvals, child sessions, handoffs |
| Knowledge | upload, parse, chunk, embed, index, ready, failed, reindex, delete, search start/completed/reranked/no-evidence, citation referenced, evaluation completed |
| Engine | engine run events projected through the existing event projector |
| Tools | requested, completed, denied, timed out, retried |
| Approvals | waiting, approved, denied, replay |
| Sessions | spawned, status, question, answer, result, error, closed |

## Testing

- `test/knowledge.test.ts` covers ingestion/search events and citation sanitization.
- `test/run-session.test.ts` covers run/session events.
- `test/engine-event-projector.test.ts` covers engine projection.
- Add ordering and replay assertions when changing the event schema.

## Client guidance

- Group by `kind` and collapse repetitive model/tool steps.
- Show `summary` by default; expand `data` only for admins.
- Keep a “knowledge” section that shows search start, completion, no-evidence, and citations.
- Never require a user to see a chunk ID.
- Use the final `run.completed` event for the complete citation set; interim citation events are advisory.
