import { createHash, randomUUID } from "node:crypto";
import type { ParsedSection } from "./parsing.js";

export interface ChunkSourceSpan {
  page?: number;
  section?: string;
  paragraphStart?: number;
  paragraphEnd?: number;
}

export interface ChunkDraft {
  content: string;
  embeddingText: string;
  tokenCount: number;
  contentHash: string;
  sourceSpan: ChunkSourceSpan;
  sectionPath: string[];
  metadata: Record<string, unknown>;
}

export interface ChunkGroup {
  parent: ChunkDraft;
  children: ChunkDraft[];
}

export interface ChunkingOptions {
  chunkSize?: number;
  overlap?: number;
  parentEvery?: number;
  documentTitle?: string;
  contextPrefix?: boolean;
  contextualSummaries?: boolean;
  dedupeThreshold?: number;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.trim().length / 4));
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^a-z0-9\u00c0-\u024f\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shingles(text: string, size = 3): Set<string> {
  const words = normalizeForComparison(text).split(" ").filter(Boolean);
  const result = new Set<string>();
  for (let index = 0; index + size <= words.length; index += 1) {
    result.add(words.slice(index, index + size).join(" "));
  }
  if (result.size === 0 && words.length > 0) result.add(words.join(" "));
  return result;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

function splitWords(text: string, maxTokens: number, overlapTokens: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const maxWords = Math.max(40, maxTokens * 4);
  const overlapWords = Math.max(0, Math.min(maxWords - 1, overlapTokens * 4));
  if (words.length <= maxWords) return [text.trim()];
  const chunks: string[] = [];
  let start = 0;
  while (start < words.length) {
    const end = Math.min(words.length, start + maxWords);
    chunks.push(words.slice(start, end).join(" "));
    if (end >= words.length) break;
    start = Math.max(start + 1, end - overlapWords);
  }
  return chunks;
}

function splitLines(text: string, maxTokens: number, overlapTokens: number): string[] {
  const lines = text.split("\n");
  const chunks: string[] = [];
  let buffer: string[] = [];
  let tokens = 0;
  const flush = () => {
    if (buffer.length === 0) return;
    chunks.push(buffer.join("\n"));
    if (overlapTokens > 0 && buffer.length > 1) {
      const overlap = buffer.slice(-Math.max(1, Math.min(buffer.length - 1, Math.ceil(overlapTokens / 8))));
      buffer = [...overlap];
      tokens = estimateTokens(buffer.join("\n"));
    } else {
      buffer = [];
      tokens = 0;
    }
  };
  for (const line of lines) {
    const lineTokens = estimateTokens(line);
    if (lineTokens > maxTokens) {
      flush();
      for (const part of splitWords(line, maxTokens, overlapTokens)) {
        chunks.push(part);
      }
      continue;
    }
    if (tokens + lineTokens > maxTokens && buffer.length > 0) flush();
    buffer.push(line);
    tokens += lineTokens;
  }
  flush();
  return chunks.filter((chunk) => chunk.trim().length > 0);
}

function splitTable(text: string, maxTokens: number): string[] {
  const lines = text.split("\n").filter(Boolean);
  if (lines.length <= 3) return [text];
  const header = lines.slice(0, 2);
  const body = lines.slice(2);
  const chunks: string[] = [];
  let buffer: string[] = [];
  let tokens = estimateTokens(header.join("\n"));
  for (const row of body) {
    const rowTokens = estimateTokens(row);
    if (tokens + rowTokens > maxTokens && buffer.length > 0) {
      chunks.push([...header, ...buffer].join("\n"));
      buffer = [];
      tokens = estimateTokens(header.join("\n"));
    }
    buffer.push(row);
    tokens += rowTokens;
  }
  if (buffer.length > 0) chunks.push([...header, ...buffer].join("\n"));
  return chunks.length > 0 ? chunks : [text];
}

function sectionKind(section: ParsedSection): string {
  const kind = section.metadata?.kind;
  return typeof kind === "string" ? kind : "text";
}

function sectionPrefix(section: ParsedSection, documentTitle?: string): string {
  const parts = [
    ...(documentTitle ? [documentTitle] : []),
    ...(section.sectionPath ?? (section.heading ? [section.heading] : [])),
  ];
  return parts.join(" > ");
}

export function extractiveSummary(text: string, maxCharacters = 320): string {
  const sentences = text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
  let summary = "";
  for (const sentence of sentences) {
    if (summary.length + sentence.length > maxCharacters && summary.length > 0) break;
    summary = summary ? `${summary} ${sentence}` : sentence;
  }
  return (summary || text).slice(0, maxCharacters).trim();
}

function paragraphUnits(section: ParsedSection): string[] {
  const kind = sectionKind(section);
  if (kind === "table") return splitTable(section.text, 10_000);
  if (kind === "code") return [section.text];
  if (kind === "list") {
    const items = section.text.split(/\n(?=\s*(?:[-*+]|\d+\.)\s+)/).map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : [section.text];
  }
  const paragraphs = section.text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  return paragraphs.length > 0 ? paragraphs : [section.text];
}

function sectionChunks(
  section: ParsedSection,
  chunkSize: number,
  overlap: number,
  options: ChunkingOptions,
): ChunkDraft[] {
  const kind = sectionKind(section);
  const prefix = sectionPrefix(section, options.documentTitle);
  const units = paragraphUnits(section);
  const chunks: string[] = [];
  if (kind === "table") {
    chunks.push(...splitTable(section.text, chunkSize));
  } else if (kind === "code") {
    chunks.push(...splitLines(section.text, chunkSize, 0));
  } else {
    let buffer: string[] = [];
    let tokens = 0;
    const flush = () => {
      if (buffer.length === 0) return;
      chunks.push(buffer.join("\n\n"));
      if (overlap > 0 && buffer.length > 1) {
        const keep = buffer.slice(-1);
        buffer = keep;
        tokens = estimateTokens(keep.join("\n\n"));
      } else {
        buffer = [];
        tokens = 0;
      }
    };
    for (const unit of units) {
      const unitTokens = estimateTokens(unit);
      if (unitTokens > chunkSize) {
        flush();
        chunks.push(...splitWords(unit, chunkSize, overlap));
        continue;
      }
      if (tokens + unitTokens > chunkSize && buffer.length > 0) flush();
      buffer.push(unit);
      tokens += unitTokens;
    }
    flush();
  }
  return chunks
    .map((content) => content.trim())
    .filter(Boolean)
    .map((content) => {
      const embeddingText = options.contextPrefix !== false && prefix ? `${prefix}\n\n${content}` : content;
      return {
        content,
        embeddingText,
        tokenCount: estimateTokens(embeddingText),
        contentHash: contentHash(content),
        sourceSpan: {
          ...(section.page ? { page: section.page } : {}),
          ...(section.heading ? { section: section.heading } : {}),
        },
        sectionPath: section.sectionPath ?? (section.heading ? [section.heading] : []),
        metadata: {
          ...(section.metadata ?? {}),
          kind: "child",
          sectionKind: kind,
          ...(section.page ? { page: section.page } : {}),
          ...(section.heading ? { heading: section.heading } : {}),
          ...(prefix ? { context: prefix } : {}),
          ...(options.contextualSummaries === false
            ? {}
            : { summary: extractiveSummary(content) }),
        },
      } satisfies ChunkDraft;
    });
}

/**
 * Remove running boilerplate lines that appear in almost every section. This
 * keeps repeated legal footers and navigation out of the index without
 * touching genuinely repeated short labels.
 */
export function stripBoilerplate(sections: readonly ParsedSection[]): ParsedSection[] {
  if (sections.length < 4) return [...sections];
  const counts = new Map<string, number>();
  for (const section of sections) {
    for (const line of new Set(section.text.split("\n").map((line) => line.trim()).filter(Boolean))) {
      if (line.length < 8 || line.length > 200) continue;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  const threshold = Math.max(3, Math.ceil(sections.length * 0.8));
  const boilerplate = new Set(
    [...counts.entries()].filter(([, count]) => count >= threshold).map(([line]) => line),
  );
  if (boilerplate.size === 0) return [...sections];
  return sections.map((section) => ({
    ...section,
    text: section.text
      .split("\n")
      .filter((line) => !boilerplate.has(line.trim()))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  })).filter((section) => section.text.length > 0);
}

export function buildChunkGroups(
  sections: readonly ParsedSection[],
  options: ChunkingOptions = {},
): ChunkGroup[] {
  const chunkSize = Math.max(100, options.chunkSize ?? 700);
  const overlap = Math.max(0, Math.min(options.overlap ?? Math.round(chunkSize * 0.15), chunkSize - 1));
  const parentEvery = Math.max(2, options.parentEvery ?? 4);
  const threshold = options.dedupeThreshold ?? 0.95;
  const cleaned = stripBoilerplate(sections);
  const allChildren = cleaned.flatMap((section) => sectionChunks(section, chunkSize, overlap, options));

  const seenHashes = new Set<string>();
  const seenShingles: Array<{ shingles: Set<string>; hash: string }> = [];
  const children = allChildren.filter((child) => {
    if (seenHashes.has(child.contentHash)) return false;
    const childShingles = shingles(child.content);
    for (const seen of seenShingles) {
      if (jaccard(childShingles, seen.shingles) >= threshold) return false;
    }
    seenHashes.add(child.contentHash);
    seenShingles.push({ shingles: childShingles, hash: child.contentHash });
    return true;
  });

  const groups: ChunkGroup[] = [];
  for (let index = 0; index < children.length; index += parentEvery) {
    const groupChildren = children.slice(index, index + parentEvery);
    const parentContent = groupChildren.map((child) => child.content).join("\n\n");
    const first = groupChildren[0]!;
    const prefix = first.sectionPath.join(" > ");
    groups.push({
      parent: {
        content: parentContent,
        embeddingText: prefix ? `${prefix}\n\n${parentContent}` : parentContent,
        tokenCount: estimateTokens(parentContent),
        contentHash: contentHash(parentContent),
        sourceSpan: first.sourceSpan,
        sectionPath: first.sectionPath,
        metadata: {
          kind: "parent",
          childCount: groupChildren.length,
          ...(first.metadata.heading ? { heading: first.metadata.heading } : {}),
          ...(options.contextualSummaries === false
            ? {}
            : { summary: extractiveSummary(parentContent) }),
        },
      },
      children: groupChildren,
    });
  }
  return groups;
}

export function newChunkId(): string {
  return randomUUID();
}
