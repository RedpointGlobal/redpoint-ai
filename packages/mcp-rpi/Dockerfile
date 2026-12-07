# mcp-rpi — compiled-binary image (multi-stage).
#
# The builder compiles a self-contained single-file binary via `bun build --compile`
# (all deps bundled in → NO node_modules), then the slim runtime just runs it:
# ~668 MB (interpreted `bun run` + full workspace install) -> ~106 MB.
#
# Why this works where a multi-stage `COPY --from` of node_modules does NOT: Bun
# workspace symlinks don't survive a cross-stage copy (the reason this file used to
# be single-stage). A compiled binary has no node_modules to lose, so it sidesteps
# that landmine — the full workspace is present in the *builder* (symlinks intact
# there) only long enough to compile; only the binary is forwarded.

FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS builder
WORKDIR /app
# python3/make/g++: the workspace-root better-sqlite3 fires node-gyp during bun install.
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY . .
RUN bun install --frozen-lockfile
RUN cd packages/mcp-rpi && bun run build:linux

# Slim runtime — glibc base (bun-compiled binaries are glibc, NOT musl/alpine) plus
# ca-certificates for outbound HTTPS to the RPI API. Just the binary: no node_modules,
# no source, no build tooling.
FROM debian:12-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /app/packages/mcp-rpi/dist/rp-rpi-mcp-linux-x64/rp-rpi-mcp-linux /app/rp-rpi-mcp
# The user rpi, uid/gid 7777: the uid RPI itself runs as, so one runAsUser fits the whole
# deployment. Numeric uid:gid, so Kubernetes runAsNonRoot can verify it and the process
# never runs in group 0.
RUN useradd -u 7777 -U rpi && chown -R 7777:7777 /app
USER 7777:7777

ENV NODE_ENV=production
ENV RPI_MCP_HTTP_PORT=3002
EXPOSE 3002

CMD ["/app/rp-rpi-mcp"]
