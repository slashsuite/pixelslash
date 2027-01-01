# The PixelSlash self-host (PS-240): the review app, server diff included, in one image, with the
# database (D1, a SQLite file under Miniflare), the shots (R2, files under Miniflare) and the
# generated secrets on one volume at /data. Built from the repo root:
#
#   docker build -f docker/self-host/Dockerfile -t pixelslash-self-host:dev .
#
# or `docker compose up` in this directory, which does the build. Never pushed to a registry.
# Config is the container's environment; see .env.example and apps/web/README.md, "Self-host in
# 5 minutes".
#
# CLOUDFLARE_ENV is the build's wrangler env. Empty (the default) is the production build, which
# signs in only through github.com (src/auth/stub-guard.ts). `e2e` is the test build, which may be
# pointed at the GitHub stand-in: apps/web/deploy/docker/self-host.spec.ts builds it for its sign-in check, and nothing else should.
#
# BUILD_COMMIT is the commit the pages name in their build-commit meta (apps/web/build-commit.ts).
# The image has no .git, so empty (the default) reads as unset and the meta says `unknown`; pass
# `--build-arg BUILD_COMMIT=$(git rev-parse HEAD)` to name it.

# Use the bundled Dockerfile frontend and Google mirror to avoid Docker Hub limits on shared runners.
FROM mirror.gcr.io/library/node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node
FROM mirror.gcr.io/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS base
WORKDIR /opt/pixelslash

FROM base AS build
# The Cloudflare config loader requires Node module hooks. Keep Bun for installation and runtime.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN node --version | grep -q "^v24\."
ARG CLOUDFLARE_ENV=
ARG BUILD_COMMIT=
COPY package.json bun.lock tsconfig.base.json ./
COPY patches patches/
COPY packages/engine/package.json packages/engine/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile
COPY packages/engine packages/engine
COPY apps/web apps/web
RUN cd apps/web && CLOUDFLARE_ENV=${CLOUDFLARE_ENV} BUILD_COMMIT=${BUILD_COMMIT} bun run build

FROM base
ENV NODE_ENV=production \
    PIXELSLASH_DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3000
# The Worker in dist is bundled, diff.wasm included, and start.ts needs only Miniflare to run it: so
# the runtime installs this directory's package.json alone (Miniflare, pinned as apps/web pins it),
# not the app's build and browser dependencies. Hoisted, so Miniflare sits in the root node_modules,
# where start.ts finds it: bun.lock's config would otherwise pick the isolated linker.
COPY package.json bun.lock ./
COPY patches patches/
COPY docker/self-host/package.json docker/self-host/
RUN bun install --frozen-lockfile --production --linker hoisted
COPY apps/web/deploy apps/web/deploy
COPY apps/web/drizzle apps/web/drizzle
COPY --from=build /opt/pixelslash/apps/web/dist apps/web/dist
RUN mkdir -p /data && chown bun:bun /data
USER bun
VOLUME /data
EXPOSE 3000
WORKDIR /opt/pixelslash/apps/web
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD ["bun", "-e", "try { const r = await fetch(`http://127.0.0.1:${process.env.PORT}/health`, { redirect: 'error', signal: AbortSignal.timeout(4000) }); process.exit(r.status === 200 && /^text\\/plain(?:\\s*;\\s*charset=[^;\\s,]+)?$/i.test(r.headers.get('content-type') ?? '') && Buffer.from(await r.arrayBuffer()).equals(Buffer.from('pixelslash-ok')) ? 0 : 1) } catch { process.exit(1) }"]
CMD ["bun", "deploy/docker/start.ts"]
