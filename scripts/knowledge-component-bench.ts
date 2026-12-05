import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeterministicEmbeddingProvider,
  LocalKnowledgeStorage,
  parseKnowledgeDocument,
} from "../packages/core/src/knowledge/index.js";

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const storageDir = await mkdtemp(join(tmpdir(), "kasitek-component-bench-"));
const storage = new LocalKnowledgeStorage(storageDir);
const fileSize = 1024 * 1024;
const fileCount = 50;
const payload = Buffer.alloc(fileSize, 97);
const uploadStarted = Date.now();
for (let index = 0; index < fileCount; index += 1) {
  await storage.put(`bench/${index}.bin`, payload);
}
for (let index = 0; index < fileCount; index += 1) {
  await storage.get(`bench/${index}.bin`);
}
for (let index = 0; index < fileCount; index += 1) {
  await storage.delete(`bench/${index}.bin`);
}
const uploadMs = Date.now() - uploadStarted;

const paragraph =
  "This policy explains the handling rules for customer requests and the escalation path for exceptions. ";
const markdown = `# Policy\n\n${paragraph.repeat(Math.ceil(fileSize / paragraph.length))}`;
const parseStarted = Date.now();
const parseRuns = 10;
let sections = 0;
for (let index = 0; index < parseRuns; index += 1) {
  const parsed = await parseKnowledgeDocument(
    Buffer.from(markdown),
    "text/markdown",
    "policy.md",
  );
  sections += parsed.sections.length;
}
const parseMs = Date.now() - parseStarted;

const provider = new DeterministicEmbeddingProvider(1536);
const texts = Array.from(
  { length: 1000 },
  (_, index) => `Policy ${index}: ${paragraph.repeat(4)}`,
);
const embedStarted = Date.now();
const vectors = await provider.embed(texts);
const embedMs = Date.now() - embedStarted;
const tokens = texts.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);

const output = {
  upload: {
    files: fileCount,
    megabytes: (fileCount * fileSize * 3) / (1024 * 1024),
    milliseconds: uploadMs,
    megabytesPerSecond: ((fileCount * fileSize * 3) / (1024 * 1024)) / (uploadMs / 1000),
  },
  parse: {
    runs: parseRuns,
    inputMegabytes: (Buffer.byteLength(markdown) * parseRuns) / (1024 * 1024),
    milliseconds: parseMs,
    megabytesPerSecond:
      ((Buffer.byteLength(markdown) * parseRuns) / (1024 * 1024)) / (parseMs / 1000),
    sections,
  },
  embeddings: {
    texts: texts.length,
    vectors: vectors.length,
    tokens,
    milliseconds: embedMs,
    textsPerSecond: (texts.length / Math.max(1, embedMs)) * 1000,
    tokensPerSecond: (tokens / Math.max(1, embedMs)) * 1000,
    costUsd: 0,
    costPer1000PagesUsd: 0,
  },
  process: {
    rssMb: process.memoryUsage().rss / (1024 * 1024),
    heapUsedMb: process.memoryUsage().heapUsed / (1024 * 1024),
  },
  latency: {
    p50: percentile([uploadMs, parseMs, embedMs], 50),
    p95: percentile([uploadMs, parseMs, embedMs], 95),
  },
};
console.log(JSON.stringify(output, null, 2));
await rm(storageDir, { recursive: true, force: true });
