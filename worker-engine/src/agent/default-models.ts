/**
 * The model each provider runs when a turn omits one. ONE declaration, for the
 * whole engine.
 *
 * There used to be five: this table plus a private literal inside every
 * adapter. Three of the copies happened to agree; Codex's said `gpt-5.5` while
 * this table said `gpt-5.6-terra`, so an `@codex` participant with no explicit
 * model was announced, authorized and billed as GPT-5.6 Terra and executed as
 * GPT-5.5 — a different model, at twice the token price
 * (monitoring/pricing-table.ts: $2.50/$15 vs $5/$30 per MTok). Equal copies are
 * not a fix; one declaration is.
 *
 * It lives here rather than in `turn-start.ts` (which re-exports it for its
 * existing callers) because the provider adapters need it and must not import
 * the HTTP-turn module. This file therefore stays a leaf: one type import,
 * nothing else.
 *
 * A value here must be a `selectable: true` row for that provider in
 * model-capabilities/catalog.ts. `model-capabilities/__tests__/default-model-parity.test.ts`
 * enforces that and fails if any adapter grows a second default again.
 */

import type { AgentProviderId } from "@/shared/types/events.ts";

export const DEFAULT_MODEL_BY_PROVIDER: Record<AgentProviderId, string> = {
  claude: "claude-sonnet-5-5",
  codex: "gpt-6.1-terra",
  opencode: "z-ai/glm-5.3",
  cursor: "cursor/composer-2.5",
};
