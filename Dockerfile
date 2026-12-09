FROM node:24-alpine AS base
ENV CI=true
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml tsconfig.json /app/
COPY apps /app/apps
COPY packages /app/packages
COPY ui /app/ui
COPY scripts /app/scripts
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:24-alpine AS runtime
RUN corepack enable
WORKDIR /app
COPY --from=base /app /app
LABEL org.opencontainers.image.source="https://github.com/Kasitek-Labs/agents" \
      org.opencontainers.image.licenses="SUL-1.0" \
      org.opencontainers.image.description="KasiTek Agents — self-hostable platform for deploying, managing, and operating AI agents"
ENV NODE_ENV=production
EXPOSE 3100
CMD ["node", "dist/apps/api/src/api-main.js"]
