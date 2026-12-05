import { readFile } from "node:fs/promises";
import { AgentServerClient } from "../sdk/typescript/src/index.js";

const baseUrl = process.env.SERVER_URL ?? "http://localhost:3100";
const apiKey = process.env.SERVER_API_KEY;
const knowledgeBaseId = process.env.KNOWLEDGE_BASE_ID;
const datasetPath = process.argv[2] ?? process.env.KNOWLEDGE_DATASET;
if (!apiKey) throw new Error("SERVER_API_KEY is required");
if (!knowledgeBaseId) throw new Error("KNOWLEDGE_BASE_ID is required");
if (!datasetPath) throw new Error("pass a dataset path or set KNOWLEDGE_DATASET");

const dataset = JSON.parse(await readFile(datasetPath, "utf8")) as {
  name?: string;
  gate?: Record<string, number>;
  topK?: number;
  cases: Array<Record<string, unknown>>;
};
const client = new AgentServerClient({ baseUrl, apiKey });
const base = await client.getKnowledgeBase(knowledgeBaseId);
const oldVersion = Number((base.knowledgeBase as { active_index_version?: number }).active_index_version ?? 1);

async function evaluate(label: string, rerank: boolean) {
  const result = await client.evaluateKnowledge(knowledgeBaseId!, {
    name: `${dataset.name ?? "comparison"} — ${label}`,
    dataset: dataset.cases,
    ...(dataset.gate ? { gate: dataset.gate } : {}),
    ...(dataset.topK ? { topK: dataset.topK } : {}),
    rerank,
  });
  return result.evaluation as Record<string, any>;
}

const withRerank = await evaluate("rerank on", true);
const withoutRerank = await evaluate("rerank off", false);
const output: Record<string, unknown> = {
  rerank: {
    on: withRerank.metrics,
    off: withoutRerank.metrics,
    latencyDeltaMs:
      (withRerank.metrics?.p95LatencyMs ?? 0) - (withoutRerank.metrics?.p95LatencyMs ?? 0),
    recallDelta:
      (withRerank.metrics?.recallAtK ?? 0) - (withoutRerank.metrics?.recallAtK ?? 0),
  },
};

const model = process.env.COMPARE_EMBEDDING_MODEL;
if (model) {
  const job = await client.reembedKnowledgeBase(knowledgeBaseId, {
    embeddingModel: model,
    ...(process.env.COMPARE_EMBEDDING_DIM
      ? { dimensions: Number(process.env.COMPARE_EMBEDDING_DIM) }
      : {}),
  });
  let status = job.job.status;
  const deadline = Date.now() + 60 * 60 * 1000;
  while (status !== "done" && status !== "dead" && status !== "failed" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const jobs = await client.listKnowledgeJobs(knowledgeBaseId, { limit: 5 });
    status = jobs.jobs.find((entry) => entry.id === job.job.id)?.status ?? status;
  }
  if (status !== "done") throw new Error(`reembed job finished with status ${status}`);
  output.embedding = {
    model,
    evaluation: await evaluate(`embedding ${model}`, true),
  };
  await client.activateKnowledgeIndexVersion(knowledgeBaseId, oldVersion);
}

console.log(JSON.stringify(output, null, 2));
