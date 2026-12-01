# Awesomic — contributor guide for coding agents

Awesomic — Super Intelligence Platform. `worker-engine/` is the Bun backend (API, agent loop, queue);
`ui/` is React + Vite + Tailwind; `docs-content/` feeds the in-app docs.

## Rules
- Bun is the only package manager and test runner. Never commit `.env` files or secrets.
- English for code, docs and product copy.
- UI primitives come from `ui/src/components/ui/` (shadcn, Mira theme); design tokens only
  (`bash scripts/check-design-system.sh`).
- Kebab-case files, snake_case API wire payloads, camelCase frontend values.
- New pure logic gets a focused test. Agent child processes get an explicit env allowlist.
- `/.well-known/*` and `/api/network/*` are reserved.

## Commands
- Install: `bun install`
- Dev stack: `docker compose up -d worker postgres redis` and `bun run --cwd ui dev`
- Worker: `cd worker-engine && bunx tsc --noEmit && bun test`
- UI: `cd ui && bun run typecheck && bun test`
- Lint: `bun run lint`

The dev compose is never for a public host; self-hosting is described in `docs/self-hosting.md`.
