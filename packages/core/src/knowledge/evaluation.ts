import type {
  EvaluationCase,
  EvaluationGate,
  EvaluationMetrics,
  EvaluationReport,
  KnowledgeSearchResult,
} from "./contracts.js";

export interface EvaluationSearchInput {
  query: string;
  limit: number;
  filter?: Record<string, unknown>;
  debug?: boolean;
}

export type EvaluationSearchFn = (
  input: EvaluationSearchInput,
) => Promise<KnowledgeSearchResult>;

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u00c0-\u024f]+/)
      .filter((token) => token.length > 2),
  );
}

function lexicalGroundedness(answer: string, snippets: readonly string[]): boolean {
  if (!answer.trim()) return false;
  const answerTokens = tokenize(answer);
  if (answerTokens.size === 0) return false;
  const evidence = tokenize(snippets.join(" "));
  let supported = 0;
  for (const token of answerTokens) if (evidence.has(token)) supported += 1;
  return supported / answerTokens.size >= 0.5;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export async function evaluateKnowledgeDataset(input: {
  cases: readonly EvaluationCase[];
  search: EvaluationSearchFn;
  gate?: EvaluationGate;
  topK?: number;
}): Promise<Omit<EvaluationReport, "id" | "knowledgeBaseId" | "name" | "createdAt">> {
  const topK = Math.max(1, input.topK ?? 10);
  const rows: EvaluationReport["cases"] = [];
  const latencies: number[] = [];
  let recallSum = 0;
  let mrrSum = 0;
  let ndcgSum = 0;
  let citationSum = 0;
  let groundedSum = 0;
  let answerable = 0;
  let unanswerable = 0;
  let noEvidenceTrue = 0;
  let noEvidenceFalse = 0;

  for (const testCase of input.cases) {
    const started = Date.now();
    const result = await input.search({
      query: testCase.question,
      limit: topK,
      ...(testCase.filters ? { filter: testCase.filters } : {}),
      debug: true,
    });
    const latency = Date.now() - started;
    latencies.push(latency);
    const expected = new Set([
      ...(testCase.expectedDocumentIds ?? []),
      ...(testCase.expectedChunkIds ?? []),
      ...(testCase.expectedSources ?? []),
    ]);
    const retrieved = result.provenance.map((entry) => entry.chunkId);
    const retrievedDocuments = result.provenance.map((entry) => entry.documentId);
    const retrievedSources = result.snippets.map((snippet) => snippet.source);
    const retrievedAll = new Set([...retrieved, ...retrievedDocuments, ...retrievedSources]);
    const relevantRanks = result.provenance
      .map((entry, index) => ({
        rank: index + 1,
        relevant:
          expected.size === 0
            ? false
            : expected.has(entry.chunkId) ||
              expected.has(entry.documentId) ||
              expected.has(entry.source),
      }))
      .filter((entry) => entry.relevant);
    const recall =
      expected.size === 0
        ? 1
        : [...expected].filter((id) => retrievedAll.has(id)).length / expected.size;
    const reciprocalRank = relevantRanks[0] ? 1 / relevantRanks[0].rank : 0;
    const dcg = relevantRanks.reduce(
      (sum, entry) => sum + 1 / Math.log2(entry.rank + 1),
      0,
    );
    const idealHits = Math.min(expected.size || 0, topK);
    const idcg = Array.from({ length: idealHits }, (_, index) => 1 / Math.log2(index + 2)).reduce(
      (sum, value) => sum + value,
      0,
    );
    const ndcg = idcg === 0 ? (expected.size === 0 ? 1 : 0) : dcg / idcg;
    const citationCorrect =
      expected.size === 0
        ? result.citations.length === 0
        : result.citations.some(
            (citation) => expected.has(citation.id) || expected.has(citation.source),
          );
    const grounded = testCase.unanswerable
      ? result.noEvidence
      : lexicalGroundedness(
          testCase.answer ?? testCase.expectedAnswer ?? "",
          result.snippets.map((snippet) => snippet.content),
        );
    if (testCase.unanswerable) {
      unanswerable += 1;
      if (result.noEvidence) noEvidenceTrue += 1;
    } else {
      answerable += 1;
      if (!result.noEvidence) noEvidenceFalse += 1;
    }
    recallSum += recall;
    mrrSum += reciprocalRank;
    ndcgSum += ndcg;
    citationSum += citationCorrect ? 1 : 0;
    groundedSum += grounded ? 1 : 0;
    rows.push({
      id: testCase.id,
      question: testCase.question,
      retrieved: [...retrievedAll],
      expected: [...expected],
      recall: round(recall),
      reciprocalRank: round(reciprocalRank),
      ndcg: round(ndcg),
      citationCorrect,
      grounded,
      latencyMs: latency,
    });
  }

  const metrics: EvaluationMetrics = {
    cases: input.cases.length,
    recallAtK: round(recallSum / Math.max(1, input.cases.length)),
    mrr: round(mrrSum / Math.max(1, input.cases.length)),
    ndcg: round(ndcgSum / Math.max(1, input.cases.length)),
    citationCorrectness: round(citationSum / Math.max(1, input.cases.length)),
    groundedness: round(groundedSum / Math.max(1, input.cases.length)),
    noEvidencePrecision: round(noEvidenceTrue / Math.max(1, unanswerable)),
    noEvidenceRecall: round(noEvidenceFalse / Math.max(1, answerable)),
    averageLatencyMs: round(latencies.reduce((sum, value) => sum + value, 0) / Math.max(1, latencies.length)),
    p95LatencyMs: percentile(latencies, 95),
  };
  const gate = input.gate ?? {};
  const failures: string[] = [];
  if (gate.minRecallAtK !== undefined && metrics.recallAtK < gate.minRecallAtK) {
    failures.push(`recall@k ${metrics.recallAtK} < ${gate.minRecallAtK}`);
  }
  if (gate.minMrr !== undefined && metrics.mrr < gate.minMrr) {
    failures.push(`mrr ${metrics.mrr} < ${gate.minMrr}`);
  }
  if (gate.minNdcg !== undefined && metrics.ndcg < gate.minNdcg) {
    failures.push(`ndcg ${metrics.ndcg} < ${gate.minNdcg}`);
  }
  if (
    gate.minCitationCorrectness !== undefined &&
    metrics.citationCorrectness < gate.minCitationCorrectness
  ) {
    failures.push(`citation correctness ${metrics.citationCorrectness} < ${gate.minCitationCorrectness}`);
  }
  if (gate.minGroundedness !== undefined && metrics.groundedness < gate.minGroundedness) {
    failures.push(`groundedness ${metrics.groundedness} < ${gate.minGroundedness}`);
  }
  if (
    gate.minNoEvidencePrecision !== undefined &&
    metrics.noEvidencePrecision < gate.minNoEvidencePrecision
  ) {
    failures.push(
      `no-evidence precision ${metrics.noEvidencePrecision} < ${gate.minNoEvidencePrecision}`,
    );
  }
  if (gate.maxP95LatencyMs !== undefined && metrics.p95LatencyMs > gate.maxP95LatencyMs) {
    failures.push(`p95 latency ${metrics.p95LatencyMs}ms > ${gate.maxP95LatencyMs}ms`);
  }
  return { metrics, gate, passed: failures.length === 0, failures, cases: rows };
}
