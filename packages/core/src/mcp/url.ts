import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class McpUrlError extends Error {
  readonly code = "MCP_INVALID_URL";

  constructor(message: string) {
    super(message);
    this.name = "McpUrlError";
  }
}

export interface McpUrlPolicy {
  allowPrivateUrls: boolean;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parseIpv4(address: string): number[] | undefined {
  const parts = address.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return undefined;
  }
  return parts;
}

function isPrivateIpv4(address: string): boolean {
  const parts = parseIpv4(address);
  if (!parts) return false;
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(normalized)) return true;
  if (normalized.startsWith("ff")) return true;
  if (normalized.startsWith("2001:db8")) return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIpv4(mapped[1]!);
  return false;
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return false;
}

export function validateMcpUrlSyntax(raw: string, policy: McpUrlPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new McpUrlError("Enter a valid MCP server URL");
  }
  if (url.username || url.password) {
    throw new McpUrlError("MCP server URLs must not contain credentials");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new McpUrlError("MCP server URLs must use https");
  }
  if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname.toLowerCase()) && !policy.allowPrivateUrls) {
    throw new McpUrlError("MCP server URLs must use https outside local development");
  }
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname.toLowerCase()) && !policy.allowPrivateUrls) {
    throw new McpUrlError("Private and loopback MCP URLs are disabled on this server");
  }
  if (url.hash) {
    throw new McpUrlError("MCP server URLs must not contain a fragment");
  }
  return url;
}

export async function assertMcpUrlAllowed(raw: string, policy: McpUrlPolicy): Promise<URL> {
  const url = validateMcpUrlSyntax(raw, policy);
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname) && !policy.allowPrivateUrls) {
      throw new McpUrlError("MCP server URLs may not target private or loopback addresses");
    }
    return url;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new McpUrlError(`Could not resolve MCP server host ${hostname}`);
  }
  if (addresses.length === 0) {
    throw new McpUrlError(`Could not resolve MCP server host ${hostname}`);
  }
  if (!policy.allowPrivateUrls && addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new McpUrlError("MCP server URLs may not resolve to private or loopback addresses");
  }
  return url;
}

export function createGuardedFetch(
  policy: McpUrlPolicy,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
    await assertMcpUrlAllowed(rawUrl, policy);
    return fetchImpl(input, init);
  };
  return guarded as typeof fetch;
}
