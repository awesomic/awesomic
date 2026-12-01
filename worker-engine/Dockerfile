# Stage 1: Compile and exercise the root-owned Landlock launcher.
FROM alpine:3.22 AS fs-confinement-build

RUN apk add --no-cache build-base linux-headers

WORKDIR /build
COPY worker-engine/native/fs-confinement/somic-fs-confinement.c ./somic-fs-confinement.c
RUN cc -static -std=c11 -O2 -Wall -Wextra -Werror somic-fs-confinement.c -o somic-fs-confinement \
    && strip somic-fs-confinement \
    && test "$(./somic-fs-confinement --version)" = "somic-fs-confinement-v1"

# Explicit smoke target for builders whose seccomp profile admits the Landlock
# syscalls. The runtime helper still fails closed when the syscall or ABI is
# unavailable; build systems that filter it must run this target in a matching
# Linux runtime test container before publishing the image.
FROM fs-confinement-build AS fs-confinement-smoke
RUN ./somic-fs-confinement --self-test \
    && mkdir -p /tmp/somic-confinement-smoke/project \
      /tmp/somic-confinement-smoke/context \
      /tmp/somic-confinement-smoke/temporary \
      /tmp/somic-confinement-smoke/sibling \
    && printf 'shared' > /tmp/somic-confinement-smoke/project/shared.txt \
    && printf 'context-secret' > /tmp/somic-confinement-smoke/context/secret.txt \
    && printf 'secret' > /tmp/somic-confinement-smoke/sibling/secret.txt \
    && ./somic-fs-confinement \
      --policy agent_project_and_context_v1 \
      --project-root /tmp/somic-confinement-smoke/project \
      --context-root /tmp/somic-confinement-smoke/context \
      --temporary-root /tmp/somic-confinement-smoke/temporary \
      --runtime-read-exec-root /bin \
      --runtime-read-exec-root /usr \
      --runtime-read-exec-root /lib \
      -- /bin/sh -ec \
      'test "$(cat /tmp/somic-confinement-smoke/project/shared.txt)" = shared; \
       printf changed > /tmp/somic-confinement-smoke/project/shared.txt; \
       if ln /tmp/somic-confinement-smoke/context/secret.txt /tmp/somic-confinement-smoke/project/context-link.txt; then exit 92; fi; \
       if cat /tmp/somic-confinement-smoke/sibling/secret.txt; then exit 91; fi' \
    && test "$(cat /tmp/somic-confinement-smoke/project/shared.txt)" = changed \
    && test "$(cat /tmp/somic-confinement-smoke/sibling/secret.txt)" = secret \
    && test ! -e /tmp/somic-confinement-smoke/project/context-link.txt \
    && rm -rf /tmp/somic-confinement-smoke

# Stage 2: Install worker dependencies from workspace lockfile
FROM oven/bun:1-alpine AS deps

WORKDIR /app

# Build context is repository root, so include workspace metadata.
COPY package.json bun.lock* ./
COPY worker-engine/package.json worker-engine/package.json
COPY ui/package.json ui/package.json
RUN bun install --frozen-lockfile --production --filter worker-engine

# Stage 3: Build runtime image
FROM oven/bun:1-alpine AS runtime

# This code runs as one of several workers per slot (WORKER_REPLICAS > 1): its
# queue cap counts every worker, boot migrations take a lock, and a task delete
# stops a turn on any worker. scripts/worker-handover.sh refuses to start more
# than one container per slot from an image without this label, so a rollback
# never runs older single-worker code at N > 1.
LABEL org.awesomic.worker.multi-replica="1"

RUN apk add --no-cache bash curl zip chromium ffmpeg git imagemagick py3-pillow python3

# Host chats run as their own Linux users (runtime/host-chat-launch.ts): the root
# prepare, launch and turn-end scripts need setpriv, useradd/groupadd, getent,
# flock, GNU find (-execdir and `,`) and pgrep -U. The image still runs as
# `worker` (Production); only the dev and self-host compose start it as root
# with the eight user-switch capabilities. Alpine's util-linux puts setpriv in
# /bin; the scripts call the fixed path /usr/bin/setpriv (HOST_CHAT_SETPRIV), so
# link it there and fail the build if it is missing.
RUN apk add --no-cache setpriv shadow musl-utils flock findutils procps-ng \
    && { [ -x /usr/bin/setpriv ] || ln -s "$(command -v setpriv)" /usr/bin/setpriv; } \
    && /usr/bin/setpriv --version

# Playwright uses system Chromium — no bundled browser download needed
ENV CHROMIUM_PATH=/usr/bin/chromium-browser

# Non-root user for security
RUN adduser -D -u 1001 worker

WORKDIR /app/worker-engine

# Dependencies live at their real paths. Production mounts nothing over them, so
# the container starts with node_modules already in place and the entrypoint has
# no work to do. Do not move these behind a symlink: filesystem-confinement.ts
# hands `join(process.cwd(), "node_modules")` to the Landlock launcher as a
# dependency root, and path-beneath rules do not follow symlinks.
#
# Every COPY under /app sets its owner inline. A trailing `chown -R /app` would
# rewrite the metadata of all 1.1 GB of dependencies in a new layer, and
# overlayfs copies up the file contents with it — measured at +1.47 GB on the
# final image.
COPY --from=deps --chown=worker:worker /app/node_modules /app/node_modules
COPY --from=deps --chown=worker:worker /app/worker-engine/node_modules /app/worker-engine/node_modules
COPY --from=deps --chown=worker:worker /app/worker-engine/package.json ./package.json

# Copy source code
COPY --chown=worker:worker worker-engine/src ./src
COPY --chown=worker:worker worker-engine/scripts ./scripts
COPY --chown=worker:worker worker-engine/native ./native
COPY --chown=worker:worker worker-engine/tsconfig.json ./
# The release this image is (`readAppVersion`: /health and the worker.started log line).
COPY --chown=worker:worker VERSION /app/VERSION

# The final image has no compiler. The launcher remains root-owned and cannot
# be replaced by the uid-1001 worker or tenant-authored code.
COPY --from=fs-confinement-build /build/somic-fs-confinement /usr/local/bin/somic-fs-confinement
RUN chown root:root /usr/local/bin/somic-fs-confinement \
    && chmod 0755 /usr/local/bin/somic-fs-confinement \
    && test "$(stat -c '%u:%g:%a' /usr/local/bin/somic-fs-confinement)" = "0:0:755"

# Entrypoint restores node_modules only when a mount masks them, then execs CMD
COPY worker-engine/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Ensure the app roots and the artifacts mount point are writable by the non-root
# user. Scoped on purpose — see the COPY --chown note above.
RUN mkdir -p /app/worker-engine/artifacts \
    && chown worker:worker /app /app/worker-engine /app/worker-engine/artifacts

USER worker

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -sf http://localhost:3000/health || exit 1

ENTRYPOINT ["/entrypoint.sh"]
CMD ["bun", "run", "src/main.ts"]

# Stage 4: local development image.
#
# docker-compose.yml bind-mounts the repository at /app and masks both
# node_modules directories with named volumes, which start empty. This stage
# keeps a pristine copy the entrypoint restores from on first start.
#
# Production must build `--target runtime`; docker-compose.prod.yml pins it.
# Without that pin Docker would build this last stage and ship 1.1 GB twice.
FROM runtime AS runtime-dev

COPY --from=deps /app/node_modules /deps/node_modules
COPY --from=deps /app/worker-engine/node_modules /deps/worker-node_modules
