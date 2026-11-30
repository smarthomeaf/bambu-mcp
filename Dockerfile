# syntax=docker/dockerfile:1
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS runtime
# ffmpeg: single-frame grabs from the X1 RTSPS camera (Phase 2).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    MCP_TRANSPORT=streamable-http \
    MCP_HTTP_HOST=0.0.0.0 \
    MCP_HTTP_PORT=3000 \
    BAMBU_MCP_CONFIG=/data/bambu-mcp.yaml
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY ui ./ui
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_HTTP_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/index.js"]

# Optional slicer image: docker build --target slicer -t bambu-mcp:slicer .
# Bambu Studio's Linux AppImage (x86-64 only), extracted so it needs no FUSE.
# The ubu22 build is the one whose glibc fits this Debian base. Pin the asset;
# bump both when upgrading. Set slicer.enabled: true in the config to use it.
# squashfs-root comes out root-only (0700); the server runs as `node`, hence chmod.
FROM runtime AS slicer
ARG BAMBU_STUDIO_URL=https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.62/BambuStudio_ubu22-v02.09.02.62-20261124164959.AppImage
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      curl libgtk-3-0 libwebkit2gtk-4.1-0 libgl1 libegl1 libglu1-mesa libgstreamer1.0-0 \
      libgstreamer-plugins-base1.0-0 libsecret-1-0 libsoup-3.0-0 libosmesa6 locales \
 && curl -fsSL -o /tmp/bs.AppImage "$BAMBU_STUDIO_URL" \
 && chmod +x /tmp/bs.AppImage \
 && cd /tmp && ./bs.AppImage --appimage-extract >/dev/null \
 && mv /tmp/squashfs-root /opt/bambustudio \
 && rm -f /tmp/bs.AppImage \
 && chmod -R a+rX /opt/bambustudio \
 && ls -la /opt/bambustudio /opt/bambustudio/bin \
 && test -x /opt/bambustudio/AppRun \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
ENV LC_ALL=C.UTF-8
USER node

# Default target (plain `docker build .`): the slim image, without Bambu Studio.
# BuildKit skips the slicer stage unless it's asked for.
FROM runtime AS default
