# The OpenWITSML daemon (API + screen) on Linux. Build from the repository root:
#   docker build -f deploy/Dockerfile -t openwitsml .
# Run (data in a volume, API on 7391):
#   docker run -d --name openwitsml -p 7391:7391 -v openwitsml-data:/data openwitsml
# Then create the first admin from inside the container (the daemon serves other machines only once one exists):
#   docker exec openwitsml node tools/first-admin.mjs admin 'a-good-password'
FROM node:24-bookworm-slim AS build
RUN corepack enable && corepack prepare pnpm@12.15.0 --activate
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=768 \
    OPENWITSML_HOST=0.0.0.0 \
    OPENWITSML_PORT=7391 \
    OPENWITSML_DATA_DIR=/data
WORKDIR /app
COPY --from=build /src /app
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 7391
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:7391/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "apps/daemon/dist/index.js"]
