import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(root, "ui/vendor");

await mkdir(target, { recursive: true });
await copyFile(
  resolve(root, "node_modules/marked/lib/marked.umd.js"),
  resolve(target, "marked.umd.js"),
);
await copyFile(
  resolve(root, "node_modules/dompurify/dist/purify.min.js"),
  resolve(target, "purify.min.js"),
);
console.log("UI vendor assets updated");
