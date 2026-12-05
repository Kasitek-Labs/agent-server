import { decryptUiSecret, encryptUiSecret } from "../ui-auth.js";
import type { McpCredentials } from "./types.js";

export function encryptMcpCredentials(secret: string, credentials: McpCredentials): string {
  return encryptUiSecret(secret, JSON.stringify(credentials));
}

export function decryptMcpCredentials(secret: string, value: string | null | undefined): McpCredentials {
  if (!value) return {};
  try {
    return JSON.parse(decryptUiSecret(secret, value)) as McpCredentials;
  } catch {
    return {};
  }
}

export function mergeMcpCredentials(
  secret: string,
  encrypted: string | null | undefined,
  patch: Partial<McpCredentials>,
): string {
  const current = decryptMcpCredentials(secret, encrypted);
  return encryptMcpCredentials(secret, {
    ...current,
    ...patch,
    tokens: patch.tokens ?? current.tokens,
    client: patch.client ?? current.client,
    headers: patch.headers ?? current.headers,
  });
}
