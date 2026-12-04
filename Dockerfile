FROM node:24-alpine AS base
ENV CI=true
RUN corepack enable
WORKDIR /app
COPY kasitek-agent-runtime /app/kasitek-agent-runtime
COPY kasitek-agent-server/package.json kasitek-agent-server/pnpm-lock.yaml /app/kasitek-agent-server/
WORKDIR /app/kasitek-agent-runtime
RUN pnpm install --frozen-lockfile && pnpm build
WORKDIR /app/kasitek-agent-server
RUN pnpm install --frozen-lockfile
COPY kasitek-agent-server /app/kasitek-agent-server
RUN pnpm build

FROM node:24-alpine AS runtime
RUN corepack enable
WORKDIR /app
COPY --from=base /app/kasitek-agent-runtime /app/kasitek-agent-runtime
COPY --from=base /app/kasitek-agent-server /app/kasitek-agent-server
WORKDIR /app/kasitek-agent-server
ENV NODE_ENV=production
CMD ["node", "dist/api-main.js"]
