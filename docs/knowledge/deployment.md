# Knowledge deployment guide

## Compose

The repository Compose file uses `pgvector/pgvector:pg16`, an API service, a run worker, and a dedicated knowledge worker. All three application services share the `knowledgedata` volume.

```bash
docker compose up -d postgres api worker knowledge-worker
docker compose ps
curl -fsS http://localhost:3100/v1/knowledge/health \
  -H "authorization: Bearer dev-key" | jq
```

Production overrides:

```yaml
services:
  postgres:
    image: pgvector/pgvector:pg16
    command: ["postgres", "-c", "shared_buffers=2GB", "-c", "maintenance_work_mem=1GB"]
  api:
    environment:
      KNOWLEDGE_WORKER_INLINE: "false"
      KNOWLEDGE_EMBEDDING_PROVIDER: openai
      KNOWLEDGE_EMBEDDING_API_KEY: ${OPENAI_API_KEY}
      KNOWLEDGE_EMBEDDING_MODEL: text-embedding-3-small
      KNOWLEDGE_EMBEDDING_DIM: "1536"
      KNOWLEDGE_STORAGE_BACKEND: s3
      KNOWLEDGE_S3_ENDPOINT: https://s3.example.com
      KNOWLEDGE_S3_BUCKET: kasitek-knowledge
      KNOWLEDGE_S3_REGION: us-east-1
      KNOWLEDGE_S3_ACCESS_KEY_ID: ${S3_ACCESS_KEY_ID}
      KNOWLEDGE_S3_SECRET_ACCESS_KEY: ${S3_SECRET_ACCESS_KEY}
  knowledge-worker:
    deploy:
      replicas: 2
```

## Railway

Create these services in one project:

1. **Postgres** with the pgvector image/template, or a managed Postgres that supports `vector` and `pg_trgm`.
2. **API** from this repository, start command `node dist/apps/api/src/api-main.js`.
3. **Worker** start command `node dist/apps/worker/src/worker-main.js`, with `KNOWLEDGE_WORKER_INLINE=false`.
4. **Knowledge worker** start command `node dist/apps/worker/src/knowledge-worker-main.js`.
5. **Object storage** as an S3-compatible bucket (Railway bucket, R2, or S3).

Shared variables:

```text
DATABASE_URL=${{Postgres.DATABASE_URL}}
SERVER_API_KEY=<secret>
SECRETS_KEY=<32+ character secret>
PUBLIC_BASE_URL=https://api.example.com
KNOWLEDGE_STORAGE_BACKEND=s3
KNOWLEDGE_S3_ENDPOINT=${{Bucket.ENDPOINT}}
KNOWLEDGE_S3_BUCKET=${{Bucket.BUCKET}}
KNOWLEDGE_S3_REGION=auto
KNOWLEDGE_S3_ACCESS_KEY_ID=${{Bucket.ACCESS_KEY_ID}}
KNOWLEDGE_S3_SECRET_ACCESS_KEY=${{Bucket.SECRET_ACCESS_KEY}}
KNOWLEDGE_EMBEDDING_PROVIDER=openai
KNOWLEDGE_EMBEDDING_API_KEY=<secret>
```

Run `pnpm migrate` as a one-off deploy step before starting the API. Set `MIGRATE_ON_START=false` on long-running services after the first migration. Scale the knowledge worker independently from the API.

## Kubernetes

Use a managed Postgres with pgvector, or a StatefulSet. The API and workers are stateless except for the object-storage volume.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: knowledge-worker
spec:
  replicas: 2
  selector:
    matchLabels: { app: knowledge-worker }
  template:
    metadata:
      labels: { app: knowledge-worker }
    spec:
      containers:
        - name: knowledge-worker
          image: ghcr.io/example/kasitek-agent-server:latest
          command: ["node", "dist/apps/worker/src/knowledge-worker-main.js"]
          envFrom:
            - secretRef: { name: kasitek-secrets }
            - configMapRef: { name: kasitek-config }
          resources:
            requests: { cpu: "500m", memory: "1Gi" }
            limits: { cpu: "2", memory: "4Gi" }
          securityContext:
            runAsNonRoot: true
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
```

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: agent-api
spec:
  replicas: 3
  selector:
    matchLabels: { app: agent-api }
  template:
    metadata:
      labels: { app: agent-api }
    spec:
      containers:
        - name: api
          image: ghcr.io/example/kasitek-agent-server:latest
          command: ["node", "dist/apps/api/src/api-main.js"]
          ports: [{ containerPort: 3100 }]
          envFrom:
            - secretRef: { name: kasitek-secrets }
            - configMapRef: { name: kasitek-config }
          readinessProbe:
            httpGet: { path: /ready, port: 3100 }
            periodSeconds: 5
          livenessProbe:
            httpGet: { path: /health, port: 3100 }
            periodSeconds: 10
```

```yaml
apiVersion: v1
kind: Service
metadata:
  name: agent-api
spec:
  selector: { app: agent-api }
  ports:
    - port: 80
      targetPort: 3100
```

Notes:

- Set `KNOWLEDGE_WORKER_INLINE=false` on the API and run worker so ingestion scales separately.
- Use a `PodDisruptionBudget` and graceful termination (`terminationGracePeriodSeconds: 60`). The worker finishes the active job or lets its lease expire for another worker.
- Mount no local volume when `KNOWLEDGE_STORAGE_BACKEND=s3`.
- Put the API behind an ingress with request body limits above `KNOWLEDGE_MAX_FILE_BYTES` and proxy buffering disabled for SSE.
- Use a HorizontalPodAutoscaler on CPU or custom search-latency metrics for the API, and on queue age for the knowledge worker.

## Migration and rollout

1. Back up Postgres and object storage.
2. Run `pnpm migrate` (0011–0014).
3. Start the new knowledge worker; it is backward-compatible with existing jobs.
4. Roll the API.
5. Check `/v1/knowledge/health` and `/v1/knowledge/dashboard`.
6. Run a golden-set evaluation.
7. Keep the previous image available for rollback. Migrations are additive; no knowledge table is dropped.

## Health probes

- `/health` — process liveness.
- `/ready` — database connectivity.
- `/v1/knowledge/health` — storage, index, embeddings, and queue state.
- `/v1/knowledge/dashboard` — quality and queue counters for admins.

## Security

- Keep `SECRETS_KEY`, embedding keys, S3 keys, and webhook secrets in a secret manager.
- Use HTTPS everywhere; webhooks require HTTPS outside localhost.
- Restrict the metrics endpoint and admin routes at the ingress.
- Enable Postgres and object-storage encryption at rest.
- Run containers as non-root with a read-only root filesystem when using S3 storage.
