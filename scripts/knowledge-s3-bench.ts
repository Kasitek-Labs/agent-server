import { createServer } from "node:http";
import { S3KnowledgeStorage } from "../packages/core/src/knowledge/index.js";

const objects = new Map<string, Buffer>();
const server = createServer((request, response) => {
  const key = decodeURIComponent((request.url ?? "/").split("?")[0]!);
  if (request.method === "PUT") {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk as Buffer));
    request.on("end", () => {
      objects.set(key, Buffer.concat(chunks));
      response.writeHead(200).end();
    });
    return;
  }
  if (request.method === "GET") {
    const body = objects.get(key);
    if (!body) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200).end(body);
    return;
  }
  if (request.method === "DELETE") {
    objects.delete(key);
    response.writeHead(204).end();
    return;
  }
  response.writeHead(405).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("server did not bind");
const storage = new S3KnowledgeStorage({
  endpoint: `http://127.0.0.1:${address.port}`,
  bucket: "knowledge",
  region: "us-east-1",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret",
  forcePathStyle: true,
});
const size = 1024 * 1024;
const files = 30;
const payload = Buffer.alloc(size, 97);
const putStarted = Date.now();
for (let index = 0; index < files; index += 1) {
  await storage.put(`bench/${index}.bin`, payload);
}
const putMs = Date.now() - putStarted;
const getStarted = Date.now();
for (let index = 0; index < files; index += 1) {
  await storage.get(`bench/${index}.bin`);
}
const getMs = Date.now() - getStarted;
const presignStarted = Date.now();
for (let index = 0; index < 1000; index += 1) {
  await storage.presignPut(`bench/${index}.bin`, 900);
}
const presignMs = Date.now() - presignStarted;
const output = {
  endpoint: "loopback S3-compatible test server",
  files,
  megabytes: (files * size) / (1024 * 1024),
  put: {
    milliseconds: putMs,
    megabytesPerSecond: ((files * size) / (1024 * 1024)) / (putMs / 1000),
  },
  get: {
    milliseconds: getMs,
    megabytesPerSecond: ((files * size) / (1024 * 1024)) / (getMs / 1000),
  },
  presign: {
    urls: 1000,
    milliseconds: presignMs,
    perSecond: (1000 / Math.max(1, presignMs)) * 1000,
  },
};
console.log(JSON.stringify(output, null, 2));
server.close();
