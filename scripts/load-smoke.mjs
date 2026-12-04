const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3100").replace(/\/$/, "");
const apiKey = process.env.API_KEY ?? "dev-key";
const path = process.env.PATH_TO_TEST ?? "/v1/agents";
const requests = Number(process.env.REQUESTS ?? 200);
const concurrency = Number(process.env.CONCURRENCY ?? 10);
const durationMs = Number(process.env.DURATION_MS ?? 0);
const thinkMs = Number(process.env.THINK_MS ?? 0);

const latencies = [];
let failures = 0;
let index = 0;

async function worker() {
  while (index < requests && (durationMs === 0 || performance.now() - started < durationMs)) {
    index += 1;
    const started = performance.now();
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      latencies.push(performance.now() - started);
      if (!response.ok) failures += 1;
      await response.arrayBuffer();
      if (thinkMs > 0) await new Promise((resolve) => setTimeout(resolve, thinkMs));
    } catch {
      failures += 1;
    }
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: concurrency }, () => worker()));
latencies.sort((a, b) => a - b);
const percentile = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0;
console.log(JSON.stringify({
  baseUrl,
  path,
  requests,
  concurrency,
  durationWindowMs: durationMs,
  failures,
  durationMs: Math.round(performance.now() - started),
  p50Ms: Math.round(percentile(0.5)),
  p95Ms: Math.round(percentile(0.95)),
  maxMs: Math.round(latencies.at(-1) ?? 0),
}));
if (failures > 0) process.exit(1);
