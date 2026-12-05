import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve, sep } from "node:path";

export interface KnowledgeStorage {
  readonly id: string;
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** Returns a direct-upload URL when the backend supports it. */
  presignPut?(key: string, expiresSeconds?: number): Promise<string | undefined>;
  presignGet?(key: string, expiresSeconds?: number): Promise<string | undefined>;
  health?(): Promise<{ ok: boolean; detail?: string }>;
}

export class LocalKnowledgeStorage implements KnowledgeStorage {
  readonly id = "local";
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

  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
}

export interface S3KnowledgeStorageOptions {
  endpoint?: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  signedUrlTtlSeconds?: number;
  fetchImpl?: typeof fetch;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((key) => `${encodeRfc3986(key)}=${encodeRfc3986(params[key]!)}`)
    .join("&");
}

/**
 * Minimal S3-compatible client (AWS S3, R2, MinIO, Wasabi). It implements only
 * the operations the knowledge subsystem needs: put, get, delete, presigned
 * PUT/GET, and a health probe.
 */
export class S3KnowledgeStorage implements KnowledgeStorage {
  readonly id = "s3";
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly forcePathStyle: boolean;
  private readonly signedUrlTtlSeconds: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: S3KnowledgeStorageOptions) {
    this.endpoint = new URL(options.endpoint ?? `https://s3.${options.region}.amazonaws.com`);
    this.bucket = options.bucket;
    this.region = options.region;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.forcePathStyle = options.forcePathStyle ?? true;
    this.signedUrlTtlSeconds = options.signedUrlTtlSeconds ?? 900;
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!this.bucket) throw new Error("S3 knowledge storage requires a bucket");
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new Error("S3 knowledge storage requires accessKeyId and secretAccessKey");
    }
  }

  private target(key: string): { url: URL; host: string; canonicalUri: string } {
    const host = this.forcePathStyle ? this.endpoint.host : `${this.bucket}.${this.endpoint.host}`;
    const basePath = this.endpoint.pathname.replace(/\/$/, "");
    const canonicalUri = this.forcePathStyle
      ? `${basePath}/${this.bucket}/${key.split("/").map(encodeRfc3986).join("/")}`
      : `${basePath}/${key.split("/").map(encodeRfc3986).join("/")}`;
    const url = new URL(
      `${this.endpoint.protocol}//${host}${canonicalUri}`,
    );
    return { url, host, canonicalUri };
  }

  private signingKey(dateStamp: string): Buffer {
    const kDate = hmac(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, "s3");
    return hmac(kService, "aws4_request");
  }

  private signedHeaders(
    method: string,
    key: string,
    payloadHash: string,
    now = new Date(),
  ): { url: URL; headers: Record<string, string> } {
    const { url, host, canonicalUri } = this.target(key);
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [
      method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", this.signingKey(dateStamp))
      .update(stringToSign)
      .digest("hex");
    return {
      url,
      headers: {
        host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    };
  }

  async put(key: string, data: Buffer): Promise<void> {
    const signed = this.signedHeaders("PUT", key, sha256Hex(data));
    const response = await this.fetchImpl(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: new Uint8Array(data),
    });
    if (!response.ok) throw new Error(`S3 put failed: HTTP ${response.status}`);
  }

  async get(key: string): Promise<Buffer> {
    const signed = this.signedHeaders("GET", key, sha256Hex(""));
    const response = await this.fetchImpl(signed.url, {
      method: "GET",
      headers: signed.headers,
    });
    if (!response.ok) throw new Error(`S3 get failed: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const signed = this.signedHeaders("DELETE", key, sha256Hex(""));
    const response = await this.fetchImpl(signed.url, {
      method: "DELETE",
      headers: signed.headers,
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`S3 delete failed: HTTP ${response.status}`);
    }
  }

  async presignPut(key: string, expiresSeconds = this.signedUrlTtlSeconds): Promise<string> {
    return this.presign("PUT", key, expiresSeconds);
  }

  async presignGet(key: string, expiresSeconds = this.signedUrlTtlSeconds): Promise<string> {
    return this.presign("GET", key, expiresSeconds);
  }

  private presign(method: "PUT" | "GET", key: string, expiresSeconds: number): string {
    const { url, host, canonicalUri } = this.target(key);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const params: Record<string, string> = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(Math.max(1, Math.floor(expiresSeconds))),
      "X-Amz-SignedHeaders": "host",
    };
    const query = canonicalQuery(params);
    const canonicalRequest = [
      method,
      canonicalUri,
      query,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signature = createHmac("sha256", this.signingKey(dateStamp))
      .update(stringToSign)
      .digest("hex");
    url.search = `${query}&X-Amz-Signature=${signature}`;
    return url.toString();
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      const response = await this.fetchImpl(this.endpoint, { method: "HEAD" });
      return { ok: response.status < 500, detail: `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

const ENCRYPTION_MAGIC = Buffer.from("KSE1");

export class EncryptedKnowledgeStorage implements KnowledgeStorage {
  readonly id: string;
  private readonly key: Buffer;

  constructor(
    private readonly inner: KnowledgeStorage,
    secret: string,
  ) {
    this.id = `${inner.id}+encrypted`;
    this.key = createHash("sha256").update(secret).digest();
  }

  async put(key: string, data: Buffer): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    await this.inner.put(key, Buffer.concat([ENCRYPTION_MAGIC, iv, tag, encrypted]));
  }

  async get(key: string): Promise<Buffer> {
    const stored = await this.inner.get(key);
    if (!stored.subarray(0, 4).equals(ENCRYPTION_MAGIC)) return stored;
    const iv = stored.subarray(4, 16);
    const tag = stored.subarray(16, 32);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(stored.subarray(32)), decipher.final()]);
  }

  async delete(key: string): Promise<void> {
    await this.inner.delete(key);
  }

  async presignPut(key: string, expiresSeconds?: number): Promise<string | undefined> {
    return this.inner.presignPut?.(key, expiresSeconds);
  }

  async presignGet(key: string, expiresSeconds?: number): Promise<string | undefined> {
    return this.inner.presignGet?.(key, expiresSeconds);
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    return (await this.inner.health?.()) ?? { ok: true };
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

export function knowledgeUploadPartKey(input: {
  tenantId: string;
  knowledgeBaseId: string;
  sessionId: string;
  partNumber: number;
}): string {
  return [
    "tenants",
    input.tenantId,
    "knowledge",
    input.knowledgeBaseId,
    "uploads",
    input.sessionId,
    `part-${String(input.partNumber).padStart(6, "0")}`,
  ].join("/");
}
