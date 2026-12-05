import mammoth from "mammoth";
import { unzipSync } from "fflate";
import { extractText } from "unpdf";
import { detectLanguage, normalizeKnowledgeText, stripRepeatedPageFurniture } from "./language.js";

export const PARSER_VERSION = "2026-12-05.1";

export interface ParsedSection {
  text: string;
  page?: number;
  heading?: string;
  sectionPath?: string[];
  metadata?: Record<string, unknown>;
}

export interface ParsedDocument {
  parser: string;
  parserVersion: string;
  language: string;
  sections: ParsedSection[];
  metadata: {
    pageCount?: number;
    title?: string;
    warnings?: string[];
    ocrUsed?: boolean;
  };
}

export type OcrHook = (input: {
  data: Buffer;
  mimeType: string;
  filename: string;
}) => Promise<{ text: string; pages?: string[] }>;

export interface ParseOptions {
  ocr?: OcrHook;
  maxPages?: number;
}

export class KnowledgeParseError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "KnowledgeParseError";
  }
}

function extension(filename: string): string {
  return filename.toLowerCase().split(".").pop() ?? "";
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)));
}

interface HtmlToken {
  tag?: string;
  closing?: boolean;
  attributes?: string;
  text?: string;
}

function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const pattern = /<!--[\s\S]*?-->|<![^>]*>|<[^>]+>|[^<]+/g;
  for (const match of html.matchAll(pattern)) {
    const value = match[0];
    if (value.startsWith("<!--") || value.startsWith("<!")) continue;
    if (value.startsWith("</")) {
      const name = /^<\/\s*([a-zA-Z0-9]+)/.exec(value)?.[1]?.toLowerCase();
      if (name) tokens.push({ tag: name, closing: true });
      continue;
    }
    if (value.startsWith("<")) {
      const name = /^<\s*([a-zA-Z0-9]+)/.exec(value)?.[1]?.toLowerCase();
      if (!name) continue;
      const attributes = value.slice(1 + name.length, -1);
      tokens.push({ tag: name, attributes });
      continue;
    }
    tokens.push({ text: decodeEntities(value) });
  }
  return tokens;
}

function tableToText(rows: string[][]): string {
  return rows
    .map((cells) => `| ${cells.map((cell) => cell.replace(/\s+/g, " ").trim()).join(" | ")} |`)
    .join("\n");
}

function htmlSections(html: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  const headingStack: string[] = [];
  let buffer: string[] = [];
  let currentHeading: string | undefined;
  let kind: "text" | "table" | "code" | "list" = "text";
  let tableRows: string[][] = [];
  let tableRow: string[] | undefined;
  let tableCell: string[] | undefined;
  let linkHref: string | undefined;
  let inPre = false;

  const pushText = (text: string) => {
    if (tableCell) tableCell.push(text);
    else if (tableRow) tableRow.push(text);
    else buffer.push(text);
  };
  const flush = () => {
    const text = buffer.join("").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (text) {
      sections.push({
        text,
        ...(currentHeading ? { heading: currentHeading } : {}),
        ...(headingStack.length > 0 ? { sectionPath: [...headingStack] } : {}),
        metadata: { kind },
      });
    }
    buffer = [];
    kind = "text";
  };
  const flushTable = () => {
    if (tableRows.length > 0) {
      sections.push({
        text: tableToText(tableRows),
        ...(currentHeading ? { heading: currentHeading } : {}),
        ...(headingStack.length > 0 ? { sectionPath: [...headingStack] } : {}),
        metadata: { kind: "table", rows: tableRows.length, columns: tableRows[0]?.length ?? 0 },
      });
    }
    tableRows = [];
    tableRow = undefined;
    tableCell = undefined;
  };

  for (const token of tokenizeHtml(html)) {
    if (token.text !== undefined) {
      const text = inPre ? token.text : token.text.replace(/\s+/g, " ");
      if (tableCell !== undefined || tableRow !== undefined) pushText(text);
      else buffer.push(text);
      continue;
    }
    const tag = token.tag!;
    if (token.closing) {
      if (tag === "a" && linkHref && !tableCell && !tableRow) {
        buffer.push(` (${linkHref})`);
        linkHref = undefined;
      }
      if (tag === "td" || tag === "th") {
        if (tableRow && tableCell !== undefined) {
          tableRow.push(tableCell.join("").replace(/\s+/g, " ").trim());
          tableCell = undefined;
        }
      } else if (tag === "tr") {
        if (tableRow) {
          tableRows.push(tableRow);
          tableRow = undefined;
        }
      } else if (tag === "table") {
        flushTable();
      } else if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const headingText = buffer.join("").replace(/\s+/g, " ").trim();
        buffer = [];
        if (headingText) {
          currentHeading = headingText;
          headingStack.length = level - 1;
          headingStack[level - 1] = headingText;
          headingStack.length = level;
        }
      } else if (tag === "pre") {
        inPre = false;
        flush();
      } else if (["p", "div", "section", "article", "li", "ul", "ol", "br", "blockquote"].includes(tag)) {
        if (!tableRow && !tableCell) buffer.push("\n");
      }
      continue;
    }
    if (tag === "script" || tag === "style" || tag === "noscript") {
      // Tokenizer still yields the body as text; skip is handled by a coarse
      // pre-strip in htmlSections callers.
      continue;
    }
    if (tag === "table") {
      flush();
      kind = "table";
    } else if (tag === "tr") {
      tableRow = [];
    } else if (tag === "td" || tag === "th") {
      tableCell = [];
    } else if (/^h[1-6]$/.test(tag)) {
      flush();
      kind = "text";
    } else if (tag === "pre") {
      flush();
      inPre = true;
      kind = "code";
    } else if (tag === "li") {
      if (!tableRow && !tableCell) {
        kind = "list";
        buffer.push("\n- ");
      }
    } else if (tag === "a") {
      linkHref = /href\s*=\s*["']([^"']+)["']/i.exec(token.attributes ?? "")?.[1];
    } else if (tag === "br") {
      if (!tableRow && !tableCell) buffer.push("\n");
    }
  }
  flushTable();
  flush();
  return sections.length > 0 ? sections : [{ text: "", metadata: { kind: "text" } }];
}

function markdownSections(text: string): ParsedSection[] {
  const lines = text.split(/\r?\n/);
  const sections: ParsedSection[] = [];
  const headingStack: string[] = [];
  let buffer: string[] = [];
  let heading: string | undefined;
  let kind: "text" | "code" | "table" | "list" = "text";
  let inFence = false;
  let fence: string[] = [];

  const flush = () => {
    const content = buffer.join("\n").trim();
    if (content) {
      sections.push({
        text: content,
        ...(heading ? { heading } : {}),
        ...(headingStack.length > 0 ? { sectionPath: [...headingStack] } : {}),
        metadata: { kind },
      });
    }
    buffer = [];
    kind = "text";
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      if (inFence) {
        fence.push(line);
        buffer.push(fence.join("\n"));
        fence = [];
        inFence = false;
        kind = "code";
      } else {
        flush();
        inFence = true;
        fence = [line];
      }
      continue;
    }
    if (inFence) {
      fence.push(line);
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flush();
      const level = headingMatch[1]!.length;
      heading = headingMatch[2]!.trim();
      headingStack.length = level - 1;
      headingStack[level - 1] = heading;
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[index + 1] ?? "")) {
      flush();
      kind = "table";
      buffer.push(line);
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) kind = "list";
    buffer.push(line);
  }
  flush();
  return sections.length > 0 ? sections : [{ text: text.trim() }];
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        cell += character;
      }
    } else if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n") {
      row.push(cell.replace(/\r$/, ""));
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.replace(/\r$/, ""));
    if (row.some((value) => value.length > 0)) rows.push(row);
  }
  return rows;
}

function csvSections(text: string): ParsedSection[] {
  const rows = parseCsv(text);
  if (rows.length === 0) return [{ text: text.trim() }];
  const header = rows[0]!;
  const sections: ParsedSection[] = [];
  const groupSize = 25;
  for (let index = 1; index < rows.length; index += groupSize) {
    const group = [header, ...rows.slice(index, index + groupSize)];
    sections.push({
      text: tableToText(group),
      metadata: { kind: "table", rows: group.length, columns: header.length },
    });
  }
  return sections.length > 0 ? sections : [{ text: tableToText(rows), metadata: { kind: "table" } }];
}

function decodeQuotedPrintable(value: string): string {
  return value
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function emailSections(raw: string): ParsedSection[] {
  const separator = raw.indexOf("\n\n");
  const headers = (separator >= 0 ? raw.slice(0, separator) : raw).split(/\r?\n/);
  const body = separator >= 0 ? raw.slice(separator + 2) : "";
  const headerMap = new Map<string, string>();
  let currentHeader = "";
  for (const line of headers) {
    if (/^\s/.test(line) && currentHeader) {
      headerMap.set(currentHeader, `${headerMap.get(currentHeader) ?? ""} ${line.trim()}`);
      continue;
    }
    const match = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
    if (match) {
      currentHeader = match[1]!.toLowerCase();
      headerMap.set(currentHeader, match[2]!.trim());
    }
  }
  let content = body;
  if (/base64/i.test(headerMap.get("content-transfer-encoding") ?? "")) {
    content = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  } else if (/quoted-printable/i.test(headerMap.get("content-transfer-encoding") ?? "")) {
    content = decodeQuotedPrintable(body);
  }
  const contentType = headerMap.get("content-type") ?? "";
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (boundary) {
    const parts = content.split(`--${boundary}`);
    const chosen =
      parts.find((part) => /content-type:\s*text\/plain/i.test(part)) ??
      parts.find((part) => /content-type:\s*text\/html/i.test(part));
    if (chosen) {
      const partSeparator = chosen.indexOf("\n\n");
      content = partSeparator >= 0 ? chosen.slice(partSeparator + 2) : chosen;
    }
  }
  const text = /text\/html/i.test(contentType) || /<html|<p|<div/i.test(content)
    ? htmlSections(content).map((section) => section.text).join("\n\n")
    : content;
  const subject = headerMap.get("subject");
  const from = headerMap.get("from");
  const date = headerMap.get("date");
  return [
    {
      text: [
        ...(subject ? [`Subject: ${subject}`] : []),
        ...(from ? [`From: ${from}`] : []),
        ...(date ? [`Date: ${date}`] : []),
        "",
        text,
      ].join("\n"),
      ...(subject ? { heading: subject } : {}),
      metadata: { kind: "email" },
    },
  ];
}

function pptxSections(data: Buffer): ParsedSection[] {
  const files = unzipSync(new Uint8Array(data));
  const slides = Object.keys(files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const left = Number(/(\d+)/.exec(a)?.[1] ?? 0);
      const right = Number(/(\d+)/.exec(b)?.[1] ?? 0);
      return left - right;
    });
  const sections: ParsedSection[] = [];
  for (const [index, name] of slides.entries()) {
    const xml = new TextDecoder().decode(files[name]!);
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
      .map((match) => decodeEntities(match[1]!))
      .filter((value) => value.trim().length > 0);
    if (texts.length === 0) continue;
    const [heading, ...body] = texts;
    sections.push({
      text: body.length > 0 ? body.join("\n") : heading!,
      page: index + 1,
      ...(heading ? { heading } : {}),
      metadata: { kind: "slide" },
    });
  }
  if (sections.length === 0) {
    throw new KnowledgeParseError("presentation contains no extractable text", "empty_presentation", false);
  }
  return sections;
}

async function pdfSections(
  data: Buffer,
  options: ParseOptions,
): Promise<{ sections: ParsedSection[]; pageCount: number; ocrUsed: boolean; warnings: string[] }> {
  let result: { totalPages: number; text: string | string[] };
  try {
    result = await extractText(new Uint8Array(data), { mergePages: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/password|encrypted/i.test(message)) {
      throw new KnowledgeParseError("PDF is encrypted or password protected", "encrypted_pdf", false);
    }
    throw new KnowledgeParseError(`PDF parsing failed: ${message}`, "invalid_pdf", false);
  }
  const maxPages = options.maxPages ?? 2000;
  if (result.totalPages > maxPages) {
    throw new KnowledgeParseError(
      `PDF has ${result.totalPages} pages, above the ${maxPages} page limit`,
      "too_many_pages",
      false,
    );
  }
  const rawPages = Array.isArray(result.text) ? result.text : [result.text];
  let pages = stripRepeatedPageFurniture(rawPages.map((page) => normalizeKnowledgeText(page)));
  let ocrUsed = false;
  if (pages.every((page) => page.trim().length === 0)) {
    if (!options.ocr) {
      throw new KnowledgeParseError(
        "PDF contains no extractable text; configure KNOWLEDGE_OCR_ENDPOINT for scanned documents",
        "ocr_required",
        false,
      );
    }
    const ocr = await options.ocr({ data, mimeType: "application/pdf", filename: "document.pdf" });
    pages = ocr.pages ?? [ocr.text];
    ocrUsed = true;
  }
  const sections = pages
    .map((text, index) => ({
      text: text.trim(),
      page: index + 1,
      metadata: { kind: "text" },
    }))
    .filter((section) => section.text.length > 0);
  return {
    sections,
    pageCount: result.totalPages,
    ocrUsed,
    warnings: pages.some((page) => page.trim().length === 0) ? ["some pages had no extractable text"] : [],
  };
}

export async function parseKnowledgeDocument(
  data: Buffer,
  mimeType: string,
  filename: string,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  const ext = extension(filename);
  const mime = mimeType.toLowerCase();
  let parser: string;
  let sections: ParsedSection[];
  let metadata: ParsedDocument["metadata"] = {};

  if (mime.startsWith("image/")) {
    if (!options.ocr) {
      throw new KnowledgeParseError(
        "image documents require an OCR provider; configure KNOWLEDGE_OCR_ENDPOINT",
        "ocr_required",
        false,
      );
    }
    const ocr = await options.ocr({ data, mimeType: mime, filename });
    parser = "ocr";
    sections = (ocr.pages ?? [ocr.text])
      .map((text) => ({ text: text.trim(), metadata: { kind: "text" } }))
      .filter((section) => section.text.length > 0);
    metadata = { ocrUsed: true };
  } else if (ext === "pdf" || mime === "application/pdf") {
    const parsed = await pdfSections(data, options);
    parser = "unpdf";
    sections = parsed.sections;
    metadata = {
      pageCount: parsed.pageCount,
      ...(parsed.ocrUsed ? { ocrUsed: true } : {}),
      ...(parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {}),
    };
  } else if (ext === "docx" || mime.includes("wordprocessingml")) {
    try {
      const result = await mammoth.convertToHtml({ buffer: data });
      parser = "mammoth";
      sections = htmlSections(result.value);
      if (result.messages.length > 0) {
        metadata.warnings = result.messages.slice(0, 10).map((message) => message.message);
      }
    } catch (error) {
      throw new KnowledgeParseError(
        `DOCX parsing failed: ${error instanceof Error ? error.message : String(error)}`,
        "invalid_docx",
        false,
      );
    }
  } else if (ext === "pptx" || mime.includes("presentationml")) {
    parser = "pptx-xml";
    sections = pptxSections(data);
  } else if (ext === "md" || ext === "markdown" || mime === "text/markdown" || mime === "text/x-markdown") {
    parser = "markdown";
    sections = markdownSections(data.toString("utf8"));
  } else if (ext === "html" || ext === "htm" || mime === "text/html") {
    parser = "html";
    const html = data
      .toString("utf8")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
    sections = htmlSections(html);
    metadata.title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();
  } else if (ext === "csv" || mime === "text/csv") {
    parser = "csv";
    sections = csvSections(data.toString("utf8"));
  } else if (ext === "json" || mime === "application/json") {
    parser = "json";
    try {
      sections = [{ text: JSON.stringify(JSON.parse(data.toString("utf8")), null, 2) }];
    } catch {
      sections = [{ text: data.toString("utf8") }];
    }
  } else if (ext === "eml" || mime === "message/rfc822") {
    parser = "email";
    sections = emailSections(data.toString("utf8"));
  } else if (
    ["txt", "log", "xml", "yaml", "yml"].includes(ext) ||
    mime.startsWith("text/") ||
    mime === "application/xml" ||
    mime === "text/xml"
  ) {
    parser = "text";
    sections = [{ text: data.toString("utf8") }];
  } else {
    throw new KnowledgeParseError(
      `unsupported knowledge document type: ${mimeType || ext || "unknown"}`,
      "unsupported_type",
      false,
    );
  }

  const normalized = sections
    .map((section) => ({
      ...section,
      text: normalizeKnowledgeText(section.text),
    }))
    .filter((section) => section.text.length > 0);
  if (normalized.length === 0) {
    throw new KnowledgeParseError("document contains no extractable text", "empty_document", false);
  }
  const combined = normalized.map((section) => section.text).join("\n\n").slice(0, 200_000);
  return {
    parser,
    parserVersion: PARSER_VERSION,
    language: detectLanguage(combined),
    sections: normalized,
    metadata,
  };
}
