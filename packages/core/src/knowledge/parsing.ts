import mammoth from "mammoth";
import { extractText } from "unpdf";

export interface ParsedSection {
  text: string;
  page?: number;
  heading?: string;
  metadata?: Record<string, unknown>;
}

export interface ParsedDocument {
  parser: string;
  sections: ParsedSection[];
}

function extension(filename: string): string {
  return filename.toLowerCase().split(".").pop() ?? "";
}

function stripHtml(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function markdownSections(text: string): ParsedSection[] {
  const lines = text.split(/\r?\n/);
  const sections: ParsedSection[] = [];
  let heading: string | undefined;
  let buffer: string[] = [];
  const flush = () => {
    const content = buffer.join("\n").trim();
    if (content) sections.push({ text: content, ...(heading ? { heading } : {}) });
    buffer = [];
  };
  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+)$/.exec(line);
    if (match) {
      flush();
      heading = match[2]!.trim();
      continue;
    }
    buffer.push(line);
  }
  flush();
  return sections.length > 0 ? sections : [{ text: text.trim() }];
}

export async function parseKnowledgeDocument(
  data: Buffer,
  mimeType: string,
  filename: string,
): Promise<ParsedDocument> {
  const ext = extension(filename);
  const mime = mimeType.toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") {
    const result = await extractText(new Uint8Array(data), { mergePages: false });
    const pages = Array.isArray(result.text) ? result.text : [result.text];
    return {
      parser: "unpdf",
      sections: pages
        .map((text, index) => ({ text: text.trim(), page: index + 1 }))
        .filter((section) => section.text.length > 0),
    };
  }
  if (ext === "docx" || mime.includes("wordprocessingml")) {
    const result = await mammoth.extractRawText({ buffer: data });
    return { parser: "mammoth", sections: [{ text: result.value.trim() }] };
  }
  if (ext === "md" || ext === "markdown" || mime === "text/markdown") {
    return { parser: "markdown", sections: markdownSections(data.toString("utf8")) };
  }
  if (ext === "html" || ext === "htm" || mime === "text/html") {
    return { parser: "html", sections: [{ text: stripHtml(data.toString("utf8")) }] };
  }
  if (ext === "csv" || mime === "text/csv") {
    return { parser: "csv", sections: [{ text: data.toString("utf8").trim() }] };
  }
  if (ext === "json" || mime === "application/json") {
    try {
      return { parser: "json", sections: [{ text: JSON.stringify(JSON.parse(data.toString("utf8")), null, 2) }] };
    } catch {
      return { parser: "json", sections: [{ text: data.toString("utf8") }] };
    }
  }
  if (
    ["txt", "log", "xml", "yaml", "yml"].includes(ext) ||
    mime.startsWith("text/") ||
    mime === "application/xml"
  ) {
    return { parser: "text", sections: [{ text: data.toString("utf8").trim() }] };
  }
  throw new Error(`unsupported knowledge document type: ${mimeType || ext || "unknown"}`);
}
