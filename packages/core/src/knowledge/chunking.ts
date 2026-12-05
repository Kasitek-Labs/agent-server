import { randomUUID } from "node:crypto";
import type { ParsedSection } from "./parsing.js";

export interface ChunkDraft {
  content: string;
  tokenCount: number;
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
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.trim().length / 4));
}

function splitLongText(text: string, maxTokens: number, overlapTokens: number): string[] {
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

function sectionChunks(
  section: ParsedSection,
  chunkSize: number,
  overlap: number,
): ChunkDraft[] {
  const paragraphs = section.text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  const chunks: ChunkDraft[] = [];
  let buffer: string[] = [];
  let tokens = 0;
  const flush = () => {
    const content = buffer.join("\n\n").trim();
    if (!content) return;
    chunks.push({
      content,
      tokenCount: estimateTokens(content),
      metadata: {
        kind: "child",
        ...(section.page ? { page: section.page } : {}),
        ...(section.heading ? { heading: section.heading } : {}),
        ...(section.metadata ? section.metadata : {}),
      },
    });
    buffer = [];
    tokens = 0;
  };
  for (const paragraph of paragraphs) {
    const paragraphTokens = estimateTokens(paragraph);
    if (paragraphTokens > chunkSize) {
      flush();
      for (const part of splitLongText(paragraph, chunkSize, overlap)) {
        chunks.push({
          content: part,
          tokenCount: estimateTokens(part),
          metadata: {
            kind: "child",
            ...(section.page ? { page: section.page } : {}),
            ...(section.heading ? { heading: section.heading } : {}),
          },
        });
      }
      continue;
    }
    if (tokens + paragraphTokens > chunkSize && buffer.length > 0) {
      const previous = buffer.slice(-1).join("\n\n");
      flush();
      if (overlap > 0 && previous) {
        buffer.push(previous);
        tokens = estimateTokens(previous);
      }
    }
    buffer.push(paragraph);
    tokens += paragraphTokens;
  }
  flush();
  return chunks;
}

export function buildChunkGroups(
  sections: readonly ParsedSection[],
  options: ChunkingOptions = {},
): ChunkGroup[] {
  const chunkSize = Math.max(100, options.chunkSize ?? 700);
  const overlap = Math.max(0, Math.min(options.overlap ?? 100, chunkSize - 1));
  const parentEvery = Math.max(2, options.parentEvery ?? 4);
  const children = sections.flatMap((section) => sectionChunks(section, chunkSize, overlap));
  const groups: ChunkGroup[] = [];
  for (let index = 0; index < children.length; index += parentEvery) {
    const groupChildren = children.slice(index, index + parentEvery);
    const parentContent = groupChildren.map((child) => child.content).join("\n\n");
    groups.push({
      parent: {
        content: parentContent,
        tokenCount: estimateTokens(parentContent),
        metadata: {
          kind: "parent",
          childCount: groupChildren.length,
          ...(groupChildren[0]?.metadata.heading
            ? { heading: groupChildren[0].metadata.heading }
            : {}),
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
