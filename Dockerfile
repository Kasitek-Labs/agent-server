FROM node:24-alpine AS base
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
COPY kasitek-agent-server/package.json kasitek-agent-server/pnpm-lock.yaml kasitek-agent-server/tsconfig.json /app/kasitek-agent-server/
COPY kasitek-agent-server/apps /app/kasitek-agent-server/apps
COPY kasitek-agent-server/packages /app/kasitek-agent-server/packages
COPY kasitek-agent-server/ui /app/kasitek-agent-server/ui
COPY kasitek-agent-server/scripts /app/kasitek-agent-server/scripts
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
