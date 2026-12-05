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
if (!Array.isArray(dataset.cases) || dataset.cases.length === 0) {
  throw new Error("dataset must contain a non-empty cases array");
}

const client = new AgentServerClient({ baseUrl, apiKey });
const result = await client.evaluateKnowledge(knowledgeBaseId, {
  name: dataset.name ?? "knowledge evaluation",
  dataset: dataset.cases,
  ...(dataset.gate ? { gate: dataset.gate } : {}),
  ...(dataset.topK ? { topK: dataset.topK } : {}),
});
console.log(JSON.stringify(result.evaluation, null, 2));
process.exit((result.evaluation as { passed?: boolean }).passed ? 0 : 1);
