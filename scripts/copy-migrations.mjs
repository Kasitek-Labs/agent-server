import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const source = path.join(root, "packages/db/migrations");
const target = path.join(root, "dist/packages/db/migrations");
fs.mkdirSync(target, { recursive: true });
for (const name of fs.readdirSync(source)) {
  if (!name.endsWith(".sql")) continue;
  fs.copyFileSync(path.join(source, name), path.join(target, name));
}
console.log(`copied migrations to ${target}`);
