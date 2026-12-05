import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "docs/openapi.source.json");
const outputPath = path.join(root, "docs/openapi.json");
const spec = JSON.parse(fs.readFileSync(sourcePath, "utf8"));

if (!spec.openapi || !spec.info?.title || !spec.paths) {
  throw new Error("openapi source is missing openapi/info.paths");
}
for (const [url, methods] of Object.entries(spec.paths)) {
  if (!url.startsWith("/")) throw new Error(`invalid path ${url}`);
  for (const method of Object.keys(methods)) {
    if (["parameters", "summary", "description", "servers"].includes(method)) continue;
    if (!["get", "post", "put", "patch", "delete"].includes(method)) {
      throw new Error(`invalid method ${method} on ${url}`);
    }
  }
}

fs.writeFileSync(outputPath, `${JSON.stringify(spec, null, 2)}\n`);
console.log(`generated ${Object.keys(spec.paths).length} OpenAPI paths`);
