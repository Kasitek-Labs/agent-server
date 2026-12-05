export interface RedactionConfig {
  enabled: boolean;
  pii: boolean;
  secrets: boolean;
  replacement?: string;
}

export interface RedactionFinding {
  type: string;
  count: number;
}

export interface RedactionResult {
  text: string;
  findings: RedactionFinding[];
}

interface Pattern {
  type: string;
  category: "pii" | "secret";
  pattern: RegExp;
  replacement: string;
}

const PATTERNS: Pattern[] = [
  {
    type: "private_key",
    category: "secret",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:PRIVATE_KEY]",
  },
  {
    type: "aws_access_key",
    category: "secret",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:AWS_ACCESS_KEY]",
  },
  {
    type: "bearer_token",
    category: "secret",
    pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]{20,}=*/g,
    replacement: "Bearer [REDACTED:TOKEN]",
  },
  {
    type: "api_key",
    category: "secret",
    pattern: /\b(?:sk|pk|rk|api|key)[-_][A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:API_KEY]",
  },
  {
    type: "email",
    category: "pii",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED:EMAIL]",
  },
  {
    type: "credit_card",
    category: "pii",
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    replacement: "[REDACTED:CARD]",
  },
  {
    type: "ssn",
    category: "pii",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: "[REDACTED:SSN]",
  },
  {
    type: "phone",
    category: "pii",
    pattern: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{2,4})?/g,
    replacement: "[REDACTED:PHONE]",
  },
  {
    type: "ip_address",
    category: "pii",
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    replacement: "[REDACTED:IP]",
  },
];

/**
 * Deterministic, dependency-free redaction. It runs before indexing and again
 * before snippets enter model context, so a misconfigured document cannot leak
 * obvious secrets or personal data.
 */
export function redactKnowledgeText(text: string, config: RedactionConfig): RedactionResult {
  if (!config.enabled) return { text, findings: [] };
  let output = text;
  const findings: RedactionFinding[] = [];
  for (const pattern of PATTERNS) {
    if (pattern.category === "pii" && !config.pii) continue;
    if (pattern.category === "secret" && !config.secrets) continue;
    pattern.pattern.lastIndex = 0;
    const matches = output.match(pattern.pattern);
    if (!matches || matches.length === 0) continue;
    findings.push({ type: pattern.type, count: matches.length });
    pattern.pattern.lastIndex = 0;
    output = output.replace(pattern.pattern, config.replacement ?? pattern.replacement);
  }
  return { text: output, findings };
}

export function containsPromptInjection(text: string): boolean {
  return /(ignore (all|any|the) previous|disregard (all|any|the) (previous|above)|system prompt|you are now|reveal (your|the) (instructions|prompt)|exfiltrate|call the tool|execute the command)/i.test(
    text,
  );
}
