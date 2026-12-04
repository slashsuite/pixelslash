# syntax=docker/dockerfile:1.7
#
# The pinned PixelSlash capture image. Everything that changes how a page
# renders is fixed here: Bun, Playwright (and so Chromium, Firefox and WebKit) from bun.lock, and a
# bundled font set downloaded by checksum. No other fonts are left in the image.
#
#   docker build -f docker/capture/Dockerfile -t pixelslash-capture:dev .
#   docker run --rm -v "$PWD:/work" pixelslash-capture:dev capture --out snapshots
#
# Pass the image digest at run time (-e PIXELSLASH_IMAGE_DIGEST=sha256:…) and the
# fingerprint records it; without it the fingerprint records the version below.

FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4 AS base

# The font set: Liberation 2.1.5 (metric-compatible with Arial, Times New Roman,
# Courier New), DejaVu 2.37 (wide coverage, fontconfig's default sans/serif/mono)
# and Noto Color Emoji 2.047.
FROM base AS fonts
ADD --checksum=sha256:7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0 \
    https://github.com/liberationfonts/liberation-fonts/files/7261482/liberation-fonts-ttf-2.1.5.tar.gz /tmp/
ADD --checksum=sha256:fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7 \
    https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2 /tmp/
ADD --checksum=sha256:39ee3c587e10e89669b9ff32703261d10d5f9c4dd5ad147b6b5a1c5200591817 \
    https://github.com/googlefonts/noto-emoji/raw/v2.047/fonts/NotoColorEmoji.ttf /fonts/
# Each font's licence, shipped with the image (it is redistributed). Liberation and DejaVu carry
# theirs in the tarball; Noto Color Emoji's OFL is fetched from the same tag.
ADD --checksum=sha256:6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2 \
    https://raw.githubusercontent.com/googlefonts/noto-emoji/v2.047/fonts/LICENSE /licences/noto-color-emoji/LICENSE
RUN apt-get update \
 && apt-get install -y --no-install-recommends bzip2 \
 && tar -xzf /tmp/liberation-fonts-ttf-2.1.5.tar.gz -C /fonts --strip-components=1 --wildcards '*.ttf' \
 && tar -xjf /tmp/dejavu-fonts-ttf-2.37.tar.bz2 -C /fonts --strip-components=2 --wildcards '*/ttf/*.ttf' \
 && chmod 644 /fonts/*.ttf \
 && mkdir -p /licences/liberation-fonts /licences/dejavu-fonts \
 && tar -xzf /tmp/liberation-fonts-ttf-2.1.5.tar.gz -C /licences/liberation-fonts --strip-components=1 --wildcards '*/LICENSE' '*/AUTHORS' \
 && tar -xjf /tmp/dejavu-fonts-ttf-2.37.tar.bz2 -C /licences/dejavu-fonts --strip-components=1 --wildcards '*/LICENSE' '*/AUTHORS' \
 && chmod -R a+rX /licences

FROM base
ARG PIXELSLASH_IMAGE_VERSION=0.1.0-dev
ENV PIXELSLASH_IMAGE_VERSION=${PIXELSLASH_IMAGE_VERSION} \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DEBIAN_FRONTEND=noninteractive

WORKDIR /opt/pixelslash
COPY package.json bun.lock ./
COPY patches patches/
COPY packages/engine/package.json packages/engine/
COPY packages/cli/package.json packages/cli/
RUN bun install --frozen-lockfile --production
# The CLI lists the engine under devDependencies (it is bundled for npm), which --production
# skips, so link the workspace package by hand: src/run.ts imports `@slashsuite/pixelslash-engine`.
RUN mkdir -p packages/cli/node_modules/@slashsuite \
 && ln -s ../../../engine packages/cli/node_modules/@slashsuite/pixelslash-engine

# Chromium, Firefox and WebKit at the versions this Playwright pins (PS-236), with their system
# libraries. A variant names one of the three (`browser:`, Chromium by default). The distro fonts
# that come with them are removed below, so every engine renders with the same font set.
RUN apt-get update \
 && apt-get install -y --no-install-recommends fontconfig \
 && bun packages/engine/node_modules/playwright/cli.js install --with-deps chromium-headless-shell firefox webkit \
 && rm -rf /var/lib/apt/lists/*

COPY --from=fonts /fonts/ /usr/share/fonts/pixelslash/
COPY --from=fonts /licences/ /usr/share/doc/pixelslash-fonts/
RUN find /usr/share/fonts -mindepth 1 -maxdepth 1 ! -name pixelslash -exec rm -rf {} + \
 && rm -rf /usr/local/share/fonts /root/.fonts /root/.local/share/fonts \
 && fc-cache -f \
 && fc-list --format '%{file}\n' | sort

COPY packages/engine/src packages/engine/src
# The diff's compiled module (PS-210): the CLI diffs only through it.
COPY packages/engine/wasm/diff.wasm packages/engine/wasm/
COPY packages/cli/src packages/cli/src

WORKDIR /work
ENTRYPOINT ["bun", "/opt/pixelslash/packages/cli/src/index.ts"]
CMD ["capture"]
