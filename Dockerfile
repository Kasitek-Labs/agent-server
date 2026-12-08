FROM node:24-alpine AS base
ARG REPO_DIR=agent-server
ENV CI=true
RUN corepack enable
WORKDIR /app

# Runtime dependency
COPY agent-runtime/package.json agent-runtime/pnpm-lock.yaml agent-runtime/tsconfig.json /app/agent-runtime/
COPY agent-runtime/src /app/agent-runtime/src
WORKDIR /app/agent-runtime
RUN pnpm install --frozen-lockfile && pnpm build

# Agent server
WORKDIR /app
COPY ${REPO_DIR}/package.json ${REPO_DIR}/pnpm-lock.yaml ${REPO_DIR}/tsconfig.json /app/agent-server/
COPY ${REPO_DIR}/apps /app/agent-server/apps
COPY ${REPO_DIR}/packages /app/agent-server/packages
COPY ${REPO_DIR}/ui /app/agent-server/ui
COPY ${REPO_DIR}/scripts /app/agent-server/scripts
WORKDIR /app/agent-server
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:24-alpine AS runtime
RUN corepack enable
WORKDIR /app
COPY --from=base /app/agent-runtime /app/agent-runtime
COPY --from=base /app/agent-server /app/agent-server
WORKDIR /app/agent-server
ENV NODE_ENV=production
CMD ["node", "dist/apps/api/src/api-main.js"]
