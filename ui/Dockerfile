# Build context is the repository root (see ui/Dockerfile.dockerignore): the image
# installs from the same root bun.lock that CI and local dev install from, so the
# shipped bundle is built from the dependency graph CI tested.
FROM oven/bun:1-alpine AS deps

WORKDIR /app

# --frozen-lockfile: the image must build the tree CI verified. A floating
# install resolved @radix-ui/* into two parallel trees, giving Dialog and
# DropdownMenu separate copies of the module that owns
# `body { pointer-events }`, so closing a modal opened from a menu left the
# whole page unclickable in production only.
COPY package.json bun.lock ./
COPY worker-engine/package.json worker-engine/package.json
COPY ui/package.json ui/package.json
RUN bun install --frozen-lockfile --filter ui

# Fails the build when what was installed is not what bun.lock resolves, or when
# React or Radix would load twice. CI prints the same graph from its own install
# and diffs it against this stage (.github/workflows/ui-image-graph.yml).
COPY scripts/ui-dependency-graph.ts scripts/ui-dependency-graph.ts
RUN bun scripts/ui-dependency-graph.ts

FROM deps AS build
COPY ui/ ui/
WORKDIR /app/ui
ENV VITE_API_URL=/api
RUN bun run build

FROM alpine:3.20
RUN adduser -D -u 1001 ui
COPY --from=build --chown=ui:ui /app/ui/dist /dist
# A fresh named volume mounted here takes this owner, so the copy below can write to it.
RUN mkdir -p /output && chown ui:ui /output
USER ui
CMD ["sh", "-c", "set -eu; mkdir -p /output/assets; find /output -mindepth 1 -maxdepth 1 ! -name assets -exec rm -rf {} +; for item in /dist/*; do [ \"$(basename \"$item\")\" = index.html ] && continue; cp -R \"$item\" /output/; done; cp /dist/index.html /output/index.html; echo '[ui-v2] Build copied to /output; previous hashed assets preserved'"]
