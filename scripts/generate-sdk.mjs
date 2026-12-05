import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const spec = JSON.parse(fs.readFileSync(path.join(root, "docs/openapi.json"), "utf8"));
const operations = [];
for (const [url, methods] of Object.entries(spec.paths)) {
  for (const [method, operation] of Object.entries(methods)) {
    if (["parameters", "summary", "description", "servers"].includes(method)) continue;
    if (!["get", "post", "patch", "delete", "put"].includes(method)) continue;
    operations.push({ method: method.toUpperCase(), path: url, description: operation.description ?? null });
  }
}
const output = `// Generated from docs/openapi.json by scripts/generate-sdk.mjs. Do not edit.\n\nexport const openapiOperations = ${JSON.stringify(operations, null, 2)} as const;\n\nexport type OpenAPIOperation = (typeof openapiOperations)[number];\nexport type OpenAPIPath = OpenAPIOperation["path"];\n`;
fs.writeFileSync(path.join(root, "sdk/typescript/src/generated.ts"), output);
execFileSync(path.join(root, "node_modules/.bin/openapi-typescript"), [
  path.join(root, "docs/openapi.json"),
  "-o",
  path.join(root, "sdk/typescript/src/schema.ts"),
], { stdio: "inherit" });
console.log(`generated ${operations.length} operations and schema types`);
