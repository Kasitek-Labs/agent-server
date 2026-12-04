FROM node:24-alpine AS base
ARG REPO_DIR=kasitek-agent-server
ENV CI=true
RUN corepack enable
WORKDIR /app

# Runtime dependency
COPY kasitek-agent-runtime/package.json kasitek-agent-runtime/pnpm-lock.yaml kasitek-agent-runtime/tsconfig.json /app/kasitek-agent-runtime/
COPY kasitek-agent-runtime/src /app/kasitek-agent-runtime/src
WORKDIR /app/kasitek-agent-runtime
RUN pnpm install --frozen-lockfile && pnpm build

# Agent server
WORKDIR /app
COPY ${REPO_DIR}/package.json ${REPO_DIR}/pnpm-lock.yaml ${REPO_DIR}/tsconfig.json /app/kasitek-agent-server/
COPY ${REPO_DIR}/apps /app/kasitek-agent-server/apps
COPY ${REPO_DIR}/packages /app/kasitek-agent-server/packages
COPY ${REPO_DIR}/ui /app/kasitek-agent-server/ui
COPY ${REPO_DIR}/scripts /app/kasitek-agent-server/scripts
WORKDIR /app/kasitek-agent-server
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:24-alpine AS runtime
RUN corepack enable
WORKDIR /app
COPY --from=base /app/kasitek-agent-runtime /app/kasitek-agent-runtime
COPY --from=base /app/kasitek-agent-server /app/kasitek-agent-server
WORKDIR /app/kasitek-agent-server
ENV NODE_ENV=production
CMD ["node", "dist/apps/api/src/api-main.js"]
