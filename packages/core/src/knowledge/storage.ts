import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";

export interface KnowledgeStorage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export class LocalKnowledgeStorage implements KnowledgeStorage {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    const normalized = normalize(key).replace(/^([/\\])+/, "");
    const path = resolve(join(this.root, normalized));
    if (path !== this.root && !path.startsWith(`${this.root}${sep}`)) {
      throw new Error("invalid knowledge storage key");
    }
    return path;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.pathFor(key));
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}

export function knowledgeStorageKey(input: {
  tenantId: string;
  knowledgeBaseId: string;
  documentId: string;
  version: number;
  filename: string;
}): string {
  const safeName = input.filename.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-120) || "document";
  return [
    "tenants",
    input.tenantId,
    "knowledge",
    input.knowledgeBaseId,
    input.documentId,
    `v${input.version}`,
    safeName,
  ].join("/");
}
