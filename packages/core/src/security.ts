import type { JsonValue } from "kasitek-agent-runtime";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "sk-[REDACTED]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]"],
  [/("(?:api[_-]?key|auth[_-]?token|token|secret|password)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2"],
  [/\b(?:api[_-]?key|token|secret|password)=([^\s&]+)/gi, "secret=[REDACTED]"],
];

export function redactSecrets(value: string): string {
  let output = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function assertSafeToolUrl(raw: string, allowedHosts?: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid tool URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Tool URL must use http or https: ${raw}`);
  }
  const host = url.hostname.toLowerCase();
  if (allowedHosts && allowedHosts.length > 0) {
    if (!allowedHosts.includes(host)) {
      throw new Error(`Tool URL host is not in the allowlist: ${host}`);
    }
    return url;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1" || host === "[::1]") {
    throw new Error(`Tool URL target is not allowed: ${host}`);
  }
  if (isPrivateIpv4(host)) {
    throw new Error(`Tool URL target is not allowed: ${host}`);
  }
  return url;
}

export function wrapUntrustedToolOutput(source: string, output: JsonValue): JsonValue {
  return {
    trust: "untrusted",
    source,
    output,
  };
}
