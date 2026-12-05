import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import {
  BatchEmbedder,
  DeterministicEmbeddingProvider,
  EmbeddingProviderError,
  LruTtlCache,
  HttpReranker,
  LexicalReranker,
  LocalKnowledgeStorage,
  QdrantKnowledgeIndex,
  S3KnowledgeStorage,
  buildChunkGroups,
  estimateTokens,
  evaluateKnowledgeDataset,
  parseKnowledgeDocument,
  redactKnowledgeText,
  type KnowledgeSearchResult,
} from "../packages/core/src/knowledge/index.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function docx(text: string): Buffer {
  const files = {
    "[Content_Types].xml": new TextEncoder().encode(
      `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    "_rels/.rels": new TextEncoder().encode(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    "word/document.xml": new TextEncoder().encode(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${xmlEscape(text)}</w:t></w:r></w:p></w:body></w:document>`,
    ),
  };
  return Buffer.from(zipSync(files));
}

function minimalPdf(text: string): Buffer {
  const content = Buffer.from(`BT /F1 24 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`);
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"),
    Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`),
      content,
      Buffer.from("\nendstream"),
    ]),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
  ];
  const out: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")];
  const offsets: number[] = [0];
  let length = out[0]!.length;
  objects.forEach((object, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      object,
      Buffer.from("\nendobj\n"),
    ]);
    out.push(chunk);
    length += chunk.length;
  });
  const xref = length;
  const table = [Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`)];
  for (const offset of offsets.slice(1)) {
    table.push(Buffer.from(`${String(offset).padStart(10, "0")} 00000 n \n`));
  }
  table.push(Buffer.from(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat([...out, ...table]);
}

function pptx(slides: string[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  slides.forEach((text, index) => {
    files[`ppt/slides/slide${index + 1}.xml`] = new TextEncoder().encode(
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${xmlEscape(text)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
  });
  return Buffer.from(zipSync(files));
}

describe("knowledge parsing", () => {
  it("extracts markdown headings and section paths", async () => {
    const parsed = await parseKnowledgeDocument(
      Buffer.from(
        "# Guide\n\nThis guide explains the installation process for the application and the configuration options that are available to operators.\n\n## Install\n\nRun the installer and follow the prompts to finish the setup.",
      ),
      "text/markdown",
      "guide.md",
    );
    expect(parsed.parser).toBe("markdown");
    expect(parsed.sections.some((section) => section.heading === "Install")).toBe(true);
    expect(parsed.language).toBe("en");
  });

  it("extracts PDF text with page numbers", async () => {
    const parsed = await parseKnowledgeDocument(
      minimalPdf("Hello PDF warranty policy"),
      "application/pdf",
      "hello.pdf",
    );
    expect(parsed.parser).toBe("unpdf");
    expect(parsed.metadata.pageCount).toBe(1);
    expect(parsed.sections[0]?.page).toBe(1);
    expect(parsed.sections[0]?.text).toContain("Hello PDF warranty policy");
  });

  it("uses OCR for image uploads", async () => {
    const parsed = await parseKnowledgeDocument(
      Buffer.from("not-a-real-image"),
      "image/png",
      "scan.png",
      { ocr: async () => ({ text: "Invoice total is 42 dollars" }) },
    );
    expect(parsed.parser).toBe("ocr");
    expect(parsed.metadata.ocrUsed).toBe(true);
    expect(parsed.sections[0]?.text).toContain("Invoice total");
  });

  it("extracts HTML tables, links, and headings", async () => {
    const parsed = await parseKnowledgeDocument(
      Buffer.from(
        "<html><head><title>Pricing</title></head><body><h1>Plans</h1><p>See <a href='https://example.test/pricing'>pricing</a>.</p><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Starter</td><td>$10</td></tr></table></body></html>",
      ),
      "text/html",
      "pricing.html",
    );
    expect(parsed.parser).toBe("html");
    expect(parsed.metadata.title).toBe("Pricing");
    expect(parsed.sections.some((section) => section.metadata?.kind === "table")).toBe(true);
    expect(parsed.sections.map((section) => section.text).join("\n")).toContain(
      "https://example.test/pricing",
    );
  });

  it("extracts CSV rows with repeated headers", async () => {
    const parsed = await parseKnowledgeDocument(
      Buffer.from("name,role\nAda,Engineer\nGrace,Admiral\nLinus,Engineer"),
      "text/csv",
      "people.csv",
    );
    expect(parsed.parser).toBe("csv");
    expect(parsed.sections[0]?.text).toContain("| name | role |");
    expect(parsed.sections[0]?.text).toContain("Ada");
  });

  it("extracts JSON, email, DOCX, and PPTX text", async () => {
    const json = await parseKnowledgeDocument(
      Buffer.from(JSON.stringify({ policy: { refundDays: 30 } })),
      "application/json",
      "policy.json",
    );
    expect(json.sections[0]?.text).toContain("refundDays");

    const email = await parseKnowledgeDocument(
      Buffer.from(
        "From: Ada <ada@example.test>\nTo: team@example.test\nSubject: Launch\nDate: 2026-12-05\n\nLaunch is Friday.",
      ),
      "message/rfc822",
      "launch.eml",
    );
    expect(email.sections[0]?.text).toContain("Subject: Launch");
    expect(email.sections[0]?.text).toContain("Launch is Friday.");

    const doc = await parseKnowledgeDocument(docx("Document body"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "doc.docx");
    expect(doc.sections.map((section) => section.text).join("\n")).toContain("Document body");

    const presentation = await parseKnowledgeDocument(
      pptx(["Quarterly results", "Revenue grew 20 percent"]),
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "deck.pptx",
    );
    expect(presentation.sections[0]?.heading).toBe("Quarterly results");
    expect(presentation.sections[1]?.text).toContain("Revenue grew");
  });

  it("rejects unsupported and empty documents with typed errors", async () => {
    await expect(
      parseKnowledgeDocument(Buffer.from("MZ"), "application/x-msdownload", "malware.exe"),
    ).rejects.toMatchObject({ code: "unsupported_type", retryable: false });
    await expect(
      parseKnowledgeDocument(Buffer.from("   "), "text/plain", "empty.txt"),
    ).rejects.toMatchObject({ code: "empty_document", retryable: false });
  });

  it("uses the OCR hook when a PDF has no text layer", async () => {
    const emptyPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj\n4 0 obj << /Length 0 >> stream\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF",
    );
    const parsed = await parseKnowledgeDocument(emptyPdf, "application/pdf", "scan.pdf", {
      ocr: async () => ({ pages: ["Scanned page text"] }),
    });
    expect(parsed.metadata.ocrUsed).toBe(true);
    expect(parsed.sections[0]?.text).toBe("Scanned page text");
  });
});

describe("knowledge chunking", () => {
  it("builds parent and child chunks with context prefixes and hashes", () => {
    const sections = Array.from({ length: 8 }, (_, index) => ({
      text: `Section ${index}. ${"word ".repeat(120)}`,
      heading: `Heading ${index}`,
      sectionPath: ["Guide", `Heading ${index}`],
      metadata: { kind: "text" },
    }));
    const groups = buildChunkGroups(sections, { chunkSize: 100, overlap: 20, parentEvery: 3 });
    expect(groups.length).toBeGreaterThan(0);
    expect(groups[0]?.parent.metadata.kind).toBe("parent");
    expect(groups[0]?.children[0]?.metadata.kind).toBe("child");
    expect(groups[0]?.children[0]?.embeddingText).toContain("Guide > Heading 0");
    expect(groups[0]?.children[0]?.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(groups[0]?.children[0]?.tokenCount).toBeGreaterThan(0);
    expect(String(groups[0]?.children[0]?.metadata.summary)).toContain("Section 0");
  });

  it("keeps tables intact and splits large tables with repeated headers", () => {
    const rows = Array.from({ length: 40 }, (_, index) => `| item-${index} | ${index} |`).join("\n");
    const groups = buildChunkGroups([
      {
        text: `| item | price |\n| --- | --- |\n${rows}`,
        metadata: { kind: "table" },
      },
    ], { chunkSize: 100 });
    expect(groups[0]?.children.length).toBeGreaterThan(1);
    for (const child of groups[0]!.children) {
      expect(child.metadata.sectionKind).toBe("table");
      expect(child.content).toContain("| item | price |");
    }
  });

  it("keeps code blocks and multilingual text intact", () => {
    const groups = buildChunkGroups([
      {
        text: "```js\nconst total = items.reduce((sum, item) => sum + item.price, 0);\n```",
        heading: "Código",
        sectionPath: ["Guía", "Código"],
        metadata: { kind: "code" },
      },
      {
        text: "Los clientes pueden solicitar un reembolso dentro de los treinta días.",
        heading: "Reembolsos",
        sectionPath: ["Guía", "Reembolsos"],
        metadata: { kind: "text" },
      },
    ]);
    const children = groups.flatMap((group) => group.children);
    expect(children.some((child) => child.metadata.sectionKind === "code")).toBe(true);
    expect(children.map((child) => child.content).join("\n")).toContain("reduce");
    expect(children.map((child) => child.content).join("\n")).toContain("reembolso");
  });

  it("retries transient embedding failures", async () => {
    let calls = 0;
    const provider = {
      id: "flaky",
      model: "flaky-model",
      dimensions: 3,
      async embed(texts: readonly string[]) {
        calls += 1;
        if (calls === 1) throw new EmbeddingProviderError("rate limited", true, 429);
        return texts.map(() => [1, 0, 0]);
      },
    };
    const embedder = new BatchEmbedder(provider, { batchSize: 1, concurrency: 1, maxRetries: 2 });
    const usage = await embedder.embed(["first", "second"]);
    expect(usage.vectors).toHaveLength(2);
    expect(calls).toBe(3);
  });

  it("deduplicates near-identical chunks and strips repeated boilerplate", () => {
    const repeated = "Copyright 2026 Kasitek. All rights reserved.";
    const sections = Array.from({ length: 6 }, (_, index) => ({
      text: `Unique paragraph ${index} about topic ${index}.\n${repeated}`,
      metadata: { kind: "text" },
    }));
    const groups = buildChunkGroups(sections, { chunkSize: 120, dedupeThreshold: 0.9 });
    const contents = groups.flatMap((group) => group.children.map((child) => child.content));
    expect(contents.every((content) => !content.includes(repeated))).toBe(true);
    expect(new Set(contents).size).toBe(contents.length);
  });

  it("estimates tokens deterministically", () => {
    expect(estimateTokens("one two three four")).toBe(5);
    expect(estimateTokens("")).toBe(1);
  });
});

describe("knowledge redaction and embeddings", () => {
  it("redacts PII and secrets before indexing", () => {
    const result = redactKnowledgeText(
      "Email ada@example.test card 4111 1111 1111 1111 token api_key_abcdefghijklmnopqrstuvwxyz",
      { enabled: true, pii: true, secrets: true },
    );
    expect(result.text).toContain("[REDACTED:EMAIL]");
    expect(result.text).toContain("[REDACTED:CARD]");
    expect(result.text).toContain("[REDACTED:API_KEY]");
    expect(result.findings.length).toBeGreaterThanOrEqual(3);
  });

  it("produces deterministic, semantically useful embeddings", async () => {
    const provider = new DeterministicEmbeddingProvider(1536);
    const [a, b, c] = await provider.embed([
      "refund policy for damaged goods",
      "refund policy for damaged goods",
      "quarterly revenue forecast",
    ]);
    const dot = (left: number[], right: number[]) =>
      left.reduce((sum, value, index) => sum + value * right[index]!, 0);
    expect(dot(a!, b!)).toBeGreaterThan(0.99);
    expect(dot(a!, c!)).toBeLessThan(dot(a!, b!));
  });
});

describe("knowledge cache and adapters", () => {
  it("evicts LRU entries and expires TTL entries", async () => {
    const cache = new LruTtlCache<string, number>(2, 20);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(cache.get("a")).toBeUndefined();
    expect(cache.stats().evictions).toBeGreaterThan(0);
    expect(cache.stats().hits).toBeGreaterThan(0);
    expect(cache.stats().misses).toBeGreaterThan(0);
  });

  it("signs S3 presigned URLs and round-trips through local storage", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kasitek-storage-"));
    const local = new LocalKnowledgeStorage(dir);
    await local.put("a/b.txt", Buffer.from("hello"));
    expect((await local.get("a/b.txt")).toString()).toBe("hello");
    await local.delete("a/b.txt");
    await expect(local.get("a/b.txt")).rejects.toBeTruthy();

    const s3 = new S3KnowledgeStorage({
      endpoint: "https://s3.example.test",
      bucket: "knowledge",
      region: "us-east-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const url = await s3.presignPut("tenant/doc.txt", 60);
    expect(url).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("/knowledge/tenant/doc.txt");
  });

  it("uses the Qdrant adapter for upsert, search, and delete", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.endsWith("/points/search")) {
        return new Response(JSON.stringify({ result: [{ id: "chunk-1", score: 0.9 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/collections") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ result: { collections: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const index = new QdrantKnowledgeIndex({
      url: "https://qdrant.example.test",
      collectionPrefix: "test",
      dimensions: 3,
      fetchImpl,
    });
    await index.upsert([
      {
        chunkId: "chunk-1",
        tenantId: "tenant-a",
        knowledgeBaseId: "kb-1",
        documentId: "doc-1",
        documentVersionId: "ver-1",
        indexVersion: 1,
        embedding: [0.1, 0.2, 0.3],
        metadata: { department: "hr" },
        acl: {},
      },
    ]);
    expect(calls.some((call) => call.url.includes("/points?wait=true"))).toBe(true);
    const hits = await index.search({
      tenantId: "tenant-a",
      knowledgeBases: [{ id: "kb-1", indexVersion: 1 }],
      embedding: [0.1, 0.2, 0.3],
      limit: 5,
      filter: { department: "hr" },
      identity: { principalId: "principal-a", grants: [] },
    });
    expect(hits).toEqual([{ chunkId: "chunk-1", score: 0.9 }]);
    const searchCall = calls.find((call) => call.url.endsWith("/points/search"));
    expect(JSON.stringify(searchCall?.body)).toContain("metadata.department");
    await index.deleteDocument("tenant-a", "kb-1", "doc-1");
    expect(calls.some((call) => call.url.includes("/points/delete"))).toBe(true);
  });

  it("falls back to lexical reranking when the HTTP reranker fails", async () => {
    const reranker = new HttpReranker({
      endpoint: "https://rerank.example.test",
      fetchImpl: (async () => new Response("nope", { status: 503 })) as typeof fetch,
      fallback: new LexicalReranker(),
    });
    const results = await reranker.rerank({
      query: "refund policy",
      documents: [
        { id: "a", content: "Refund policy for damaged goods", score: 0.1 },
        { id: "b", content: "Quarterly revenue", score: 0.9 },
      ],
    });
    expect(results[0]?.id).toBe("a");
  });
});

describe("knowledge evaluation metrics", () => {
  it("computes recall, MRR, nDCG, and no-evidence precision", async () => {
    const result = (noEvidence: boolean, chunkId?: string): KnowledgeSearchResult => ({
      snippets: chunkId
        ? [{ id: chunkId, source: "doc.md", content: "evidence", score: 1 }]
        : [],
      citations: chunkId ? [{ id: "doc-1", source: "doc.md" }] : [],
      provenance: chunkId
        ? [
            {
              knowledgeBaseId: "kb-1",
              documentId: "doc-1",
              documentVersionId: "ver-1",
              chunkId,
              source: "doc.md",
              rank: 1,
              score: 1,
            },
          ]
        : [],
      noEvidence,
      latencyMs: 1,
      cacheHit: false,
      candidates: chunkId ? 1 : 0,
    });
    const evaluation = await evaluateKnowledgeDataset({
      cases: [
        {
          id: "1",
          question: "answerable",
          expectedChunkIds: ["chunk-1"],
          expectedAnswer: "evidence",
        },
        { id: "2", question: "unanswerable", unanswerable: true },
      ],
      search: async (input) =>
        input.query === "answerable" ? result(false, "chunk-1") : result(true),
      gate: { minRecallAtK: 0.9, minNoEvidencePrecision: 0.9 },
    });
    expect(evaluation.metrics.recallAtK).toBe(1);
    expect(evaluation.metrics.mrr).toBe(0.5);
    expect(evaluation.metrics.ndcg).toBe(1);
    expect(evaluation.metrics.noEvidencePrecision).toBe(1);
    expect(evaluation.passed).toBe(true);
  });
});
