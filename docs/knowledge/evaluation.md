# Knowledge evaluation and quality gates

Retrieval quality is measured, not assumed. The evaluation harness runs a golden dataset against a knowledge base and stores the report so a release can be compared with its predecessor.

## Dataset format

```json
{
  "name": "refund policy golden set",
  "topK": 10,
  "gate": {
    "minRecallAtK": 0.9,
    "minCitationCorrectness": 0.9,
    "minNoEvidencePrecision": 0.9,
    "maxP95LatencyMs": 500
  },
  "cases": [
    {
      "id": "refund-window",
      "question": "How many days do customers have to request a refund?",
      "expectedDocumentIds": ["doc-123"],
      "expectedChunkIds": ["chunk-456"],
      "expectedSources": ["refund-policy.md"],
      "expectedAnswer": "30 days",
      "answer": "Customers have 30 days.",
      "filters": { "department": "support" }
    },
    {
      "id": "out-of-corpus",
      "question": "What is the share price of Kasitek?",
      "unanswerable": true
    }
  ]
}
```

- `expectedDocumentIds`, `expectedChunkIds`, and `expectedSources` are unioned into the relevant set.
- `unanswerable: true` tests no-evidence precision.
- `answer` is optional; when present, groundedness is computed against the retrieved snippets. Without an answer, the harness uses `expectedAnswer`.
- `filters` are passed through to retrieval.

## Metrics

| Metric | Definition | Target |
| -- | -- | -- |
| `recallAtK` | Relevant items retrieved in the top k / expected items | ≥ 0.90 |
| `mrr` | Mean reciprocal rank of the first relevant result | Report and trend |
| `ndcg` | Binary-relevance nDCG@k | Report and trend |
| `citationCorrectness` | Citations resolve to an expected document/source | ≥ 0.98 |
| `groundedness` | Answer tokens supported by retrieved snippets | ≥ 0.95 |
| `noEvidencePrecision` | Unanswerable cases correctly returning no evidence | ≥ 0.95 |
| `noEvidenceRecall` | Answerable cases that returned evidence | Report |
| `averageLatencyMs`, `p95LatencyMs` | End-to-end search latency | p95 ≤ 250 ms small/medium |

The report also contains per-case retrieval IDs, expected IDs, recall, reciprocal rank, nDCG, citation correctness, groundedness, and latency.

## Running an evaluation

Through the API:

```bash
curl -sS -X POST "http://localhost:3100/v1/knowledge-bases/$KB/evaluate" \
  -H "authorization: Bearer $SERVER_API_KEY" \
  -H "content-type: application/json" \
  -d @docs/knowledge/golden/refund-policy.json
```

Through the CLI:

```bash
SERVER_URL=http://localhost:3100 \
SERVER_API_KEY=$SERVER_API_KEY \
KNOWLEDGE_BASE_ID=$KB \
pnpm eval:knowledge docs/knowledge/golden/refund-policy.json
```

The CLI exits non-zero when a gate fails, so it can run in CI after a staging deploy.

## CI regression gate

`test/knowledge.test.ts` runs an end-to-end evaluation with a real ingestion path and asserts:

- `recallAtK = 1`
- `citationCorrectness = 1`
- `noEvidencePrecision = 1`
- the report passes its gate

`test/knowledge-units.test.ts` verifies metric math independently.

For a production corpus, keep the golden dataset in version control next to the content that it evaluates. Update expected IDs only when the corpus changes intentionally. A failing gate blocks the release.

## Comparing rerankers and embedding models

Reranker comparison:

```bash
SERVER_URL=http://localhost:3100 \
SERVER_API_KEY=$SERVER_API_KEY \
KNOWLEDGE_BASE_ID=$KB \
pnpm compare:knowledge docs/knowledge/golden/refund-policy.json
```

This runs the same dataset with reranking on and off, and reports the recall and p95 latency deltas.

Embedding-model comparison:

```bash
COMPARE_EMBEDDING_MODEL=text-embedding-3-large \
COMPARE_EMBEDDING_DIM=1536 \
... pnpm compare:knowledge docs/knowledge/golden/refund-policy.json
```

The script starts a blue/green reembed, waits for the job, evaluates the new index, and activates the previous index version again. It never deletes the old index during the comparison. For pgvector the dimension must remain 1536; use Qdrant for other dimensions.

## Adding a dataset

1. Copy `docs/knowledge/golden/refund-policy.json`.
2. Replace the cases with real questions from support, sales, or operations.
3. Add expected source filenames at minimum. Add document/chunk IDs when the corpus is stable.
4. Include at least five unanswerable questions that are plausible for the domain.
5. Run the evaluation against a staging knowledge base.
6. Commit the dataset and record the baseline metrics in the pull request.

## Quality process

- Every retrieval change runs the golden set before merge.
- Every embedding or reranker change runs the comparison harness and records recall and p95.
- No-evidence precision is a release gate for policy and support agents.
- Citation correctness is checked in the runtime sanitization tests and in the evaluation harness.
- Retrieval logs retain query, filters, candidates, selected chunks, scores, provenance, cache hit, and latency for offline analysis.
- Feedback is captured through `POST /v1/knowledge-bases/{id}/feedback` and can be triaged into new golden cases.
