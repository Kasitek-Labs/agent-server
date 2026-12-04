import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const spec = JSON.parse(fs.readFileSync(path.join(root, "docs/openapi.json"), "utf8"));
const operations = [];
for (const [url, methods] of Object.entries(spec.paths)) {
  for (const [method, operation] of Object.entries(methods)) {
    if (!["get", "post", "patch", "delete", "put"].includes(method)) continue;
    operations.push({ method: method.toUpperCase(), path: url, description: operation.description ?? null });
  }
}
const output = `// Generated from docs/openapi.json by scripts/generate-sdk.mjs. Do not edit.\n\nexport const openapiOperations = ${JSON.stringify(operations, null, 2)} as const;\n\nexport type OpenAPIOperation = (typeof openapiOperations)[number];\nexport type OpenAPIPath = OpenAPIOperation["path"];\n\nexport interface GeneratedClientOptions {\n  baseUrl: string;\n  apiKey: string;\n  fetchImpl?: typeof fetch;\n}\n\nexport class GeneratedAgentServerClient {\n  private readonly baseUrl: string;\n  private readonly apiKey: string;\n  private readonly fetchImpl: typeof fetch;\n\n  constructor(options: GeneratedClientOptions) {\n    this.baseUrl = options.baseUrl.replace(/\\/$/, "");\n    this.apiKey = options.apiKey;\n    this.fetchImpl = options.fetchImpl ?? fetch;\n  }\n\n  async call(operation: OpenAPIOperation, body?: unknown): Promise<unknown> {\n    const response = await this.fetchImpl(this.baseUrl + operation.path, {\n      method: operation.method,\n      headers: {\n        authorization: \`Bearer \${this.apiKey}\`,\n        ...(body !== undefined ? { "content-type": "application/json" } : {}),\n      },\n      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),\n    });\n    const payload = await response.json().catch(() => null);\n    if (!response.ok) throw new Error(\`agent server \${response.status}\`);\n    return payload;\n  }\n}\n`;
fs.writeFileSync(path.join(root, "sdk/typescript/src/generated.ts"), output);
console.log(`generated ${operations.length} operations`);
