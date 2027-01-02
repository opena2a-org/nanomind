# The NanoMind daemon with its model inside. Build it from the repository root:
#
#   docker build -f packages/nanomind-daemon/Dockerfile -t nanomind-daemon .
#
# The daemon has no sign-in and the image listens on every address of its
# container: keep the container on a private network. README.md, "Container
# image", has the run command and the two folders the daemon writes.

# Debian and not Alpine: the prebuilt onnxruntime-node needs glibc. The digest
# is the multi-platform index of node:24-trixie-slim with Node 24.24.0.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
WORKDIR /app

# Only the daemon and the two workspace packages it needs.
COPY package.json package-lock.json ./
COPY packages/nanomind-engine/package.json packages/nanomind-engine/tsconfig.json packages/nanomind-engine/
COPY packages/nanomind-router/package.json packages/nanomind-router/tsconfig.json packages/nanomind-router/
COPY packages/nanomind-daemon/package.json packages/nanomind-daemon/tsconfig.json packages/nanomind-daemon/
# No install script runs. The one in the lock file, onnxruntime-node's, fetches
# GPU libraries; the CPU runtime is in the package itself.
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/nanomind-engine/src packages/nanomind-engine/src
COPY packages/nanomind-router/src packages/nanomind-router/src
COPY packages/nanomind-daemon/src packages/nanomind-daemon/src
RUN npm run build --workspace=@nanomind/engine \
 && npm run build --workspace=@nanomind/router \
 && npm run build --workspace=@nanomind/daemon

# Leave out the development packages and the runtime's libraries for other
# systems and processors.
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
 && find node_modules/onnxruntime-node/bin -mindepth 3 -maxdepth 3 -type d \
      ! -path "*/linux/$(node -p process.arch)" -exec rm -r {} +

# The daemon's own download: each file is checked against the SHA-256 in
# onnx-engine.ts before it is kept, and the three are checked again and loaded
# here. A file that does not match fails the build.
RUN NODE_ENV=production node -e "new (require('./packages/nanomind-daemon/dist/onnx-engine.js').OnnxEngine)({ modelDir: '/opt/nanomind/models' }).ensureReady().catch((err) => { console.error(err.message); process.exit(1); })" \
 && chmod -R a=rX /opt/nanomind

FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
WORKDIR /app

# Owned by root, so the daemon's user cannot change the program or the model.
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/nanomind-engine/package.json packages/nanomind-engine/package.json
COPY --from=build /app/packages/nanomind-engine/dist packages/nanomind-engine/dist
COPY --from=build /app/packages/nanomind-router/package.json packages/nanomind-router/package.json
COPY --from=build /app/packages/nanomind-router/dist packages/nanomind-router/dist
COPY --from=build /app/packages/nanomind-daemon/package.json packages/nanomind-daemon/package.json
COPY --from=build /app/packages/nanomind-daemon/dist packages/nanomind-daemon/dist
COPY LICENSE ./
COPY --from=build /opt/nanomind /opt/nanomind

# The only two folders the daemon writes: its PID file and its Unix socket.
RUN install -d -o 1000 -g 1000 -m 0700 /home/node/.nanomind /run/nanomind

ENV NODE_ENV=production \
    HOME=/home/node \
    NANOMIND_LISTEN_HOST=0.0.0.0 \
    NANOMIND_MODEL_DIR=/opt/nanomind/models \
    NANOMIND_IPC_PATH=/run/nanomind/nanomind.sock

# The base image's own unprivileged user, node, by number.
USER 1000:1000
EXPOSE 47200

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.NANOMIND_PORT ?? 47200}/health/ready`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["node", "/app/packages/nanomind-daemon/dist/cli.js"]
CMD ["start", "--no-download"]
