import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

export interface FetchedPage {
  url: string;
  finalUrl: string;
  contentType: string;
  body: string;
  bytes: number;
  truncated: boolean;
}

export interface ExtractedPage {
  title?: string;
  content: string;
  contentHash: string;
  truncated: boolean;
}

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const ALLOWED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "application/json",
  "text/markdown",
];

function privateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function privateIpv6(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
    return true;
  }
  if (normalized.startsWith("ff")) return true;
  if (normalized.startsWith("2001:db8:")) return true;
  if (normalized.startsWith("::ffff:")) {
    return privateIpv4(normalized.slice("::ffff:".length));
  }
  return false;
}

function privateAddress(host: string): boolean {
  const version = isIP(host);
  if (version === 4) return privateIpv4(host);
  if (version === 6) return privateIpv6(host);
  return false;
}

export async function assertSafeFetchUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed");
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) {
    throw new Error(`URL port ${port} is not allowed`);
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal"
  ) {
    throw new Error(`URL host is not allowed: ${host}`);
  }
  if (privateAddress(host)) {
    throw new Error(`URL host is not allowed: ${host}`);
  }
  if (!isIP(host)) {
    const addresses = await lookup(host, { all: true, verbatim: true }).catch(() => []);
    if (addresses.length === 0) throw new Error(`URL host could not be resolved: ${host}`);
    for (const address of addresses) {
      if (privateAddress(address.address)) {
        throw new Error(`URL host resolves to a private address: ${host}`);
      }
    }
  }
  return url;
}

async function readLimited(response: Response): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!response.body) return { text: "", bytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (bytes + value.byteLength > MAX_BYTES) {
        const remaining = MAX_BYTES - bytes;
        if (remaining > 0) chunks.push(value.slice(0, remaining));
        bytes = MAX_BYTES;
        truncated = true;
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return { text: merged.toString("utf8"), bytes, truncated };
}

export async function fetchPage(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<FetchedPage> {
  let current = await assertSafeFetchUrl(rawUrl);
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const response = await fetchImpl(current.toString(), {
      redirect: "manual",
      headers: {
        accept: "text/html,application/xhtml+xml,text/plain,application/json,text/markdown;q=0.9,*/*;q=0.1",
        "user-agent": "KasitekAgent/1.0 (+https://kasitek.local)",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Redirect without a location from ${current.toString()}`);
      current = await assertSafeFetchUrl(new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      throw new Error(`Page fetch returned HTTP ${response.status}`);
    }
    const contentType = (response.headers.get("content-type") || "").split(";")[0]!.trim().toLowerCase();
    if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
      throw new Error(`Unsupported content type: ${contentType || "unknown"}`);
    }
    const body = await readLimited(response);
    return {
      url: rawUrl,
      finalUrl: current.toString(),
      contentType,
      body: body.text,
      bytes: body.bytes,
      truncated: body.truncated,
    };
  }
  throw new Error("Too many redirects");
}

function fallbackText(html: string): string {
  const document = parseHTML(html).document;
  for (const element of Array.from(document.querySelectorAll("script,style,noscript,svg"))) {
    element.remove();
  }
  return (document.body?.textContent || "").replace(/\s+/g, " ").trim();
}

export function extractPage(page: FetchedPage, format: "text" | "markdown", maxChars: number): ExtractedPage {
  let title: string | undefined;
  let content = page.body;
  if (page.contentType === "text/html" || page.contentType === "application/xhtml+xml") {
    try {
      const document = parseHTML(page.body).document;
      const article = new Readability(document as unknown as Document).parse();
      title = article?.title || document.title || undefined;
      if (article?.content) {
        content =
          format === "markdown"
            ? new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" }).turndown(
                article.content,
              )
            : article.textContent || "";
      } else {
        content = fallbackText(page.body);
      }
    } catch {
      content = fallbackText(page.body);
    }
  } else if (page.contentType === "application/json") {
    try {
      content = JSON.stringify(JSON.parse(page.body), null, 2);
    } catch {
      content = page.body;
    }
  }
  const normalized = content.replace(/\r\n/g, "\n").trim();
  const truncated = page.truncated || normalized.length > maxChars;
  const clipped = truncated ? normalized.slice(0, maxChars) : normalized;
  return {
    ...(title ? { title } : {}),
    content: clipped,
    contentHash: createHash("sha256").update(normalized).digest("hex"),
    truncated,
  };
}
