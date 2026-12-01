/**
 * The binding half of the capability contract: the boundary that turns a
 * declared policy into an actual refusal.
 *
 * Before this existed, effort was validated only as a VALUE — "is it one of
 * low/medium/high/xhigh?" — never against the model it was sent with. So a
 * caller could pair any effort with any model and be accepted, after which the
 * tier was quietly discarded (`gpt-5.3-codex`, which Studio exposes no tier
 * for) or quietly overridden (`moonshotai/kimi-k3`, pinned to xhigh). Both are
 * the same defect the routing contract exists to stop: the request said one
 * thing and the run did another, with nothing telling the user.
 *
 * Refusing before the turn is queued is the point. A rejected pair costs
 * nothing; an accepted-then-altered pair costs a provider call and a wrong
 * answer.
 */

import { ValidationError } from "@/shared/index.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { acceptsRequestedEffort, capabilityRow } from "./catalog.ts";
import type { StudioEffort } from "./types.ts";

/**
 * Reject a reasoning effort the selected model cannot express.
 *
 * Deliberately silent when the model is unknown to the catalog: model validity
 * is `assertSupportedModel`'s job, and duplicating it here would produce two
 * different errors for the same mistake.
 */
export function assertRequestedEffortSupported(
  model: string | undefined,
  provider: AgentProviderId,
  effort: StudioEffort | undefined,
): void {
  if (effort === undefined) return;
  if (model === undefined) return;
  const row = capabilityRow(model);
  if (!row || row.provider !== provider) return;
  if (acceptsRequestedEffort(row, effort)) return;

  if (row.effort.fixed !== null) {
    throw new ValidationError("reasoning_effort is fixed for this model", {
      reasoning_effort: `${row.displayName} always runs at ${row.effort.fixed}; omit reasoning_effort or send ${row.effort.fixed}`,
    });
  }
  // A token-encoded tier lives in the model id itself, so the row has no
  // selectable list to offer — `cursorTokenEffort` always sets `selectable: []`.
  // That made the empty list look like "this model has no reasoning tier", which
  // is the opposite of what happened: `cursor/claude-fable-5-high` does run a
  // tier, the caller just asked for a different one. Telling them to omit the
  // field named the wrong mistake and hid the value they could have sent.
  const encoded = row.effort.expression === "token_encoded" ? row.effort.whenOmitted : null;
  if (encoded !== null && encoded !== "provider_managed") {
    throw new ValidationError("reasoning_effort conflicts with the tier this model encodes", {
      reasoning_effort: `${row.displayName} encodes ${encoded} in its model id and always runs at ${encoded}; omit reasoning_effort or send ${encoded}`,
    });
  }
  const supported = row.effort.selectable.join(", ");
  throw new ValidationError("reasoning_effort is not supported for this model", {
    reasoning_effort: supported
      ? `${row.displayName} supports ${supported}`
      : `${row.displayName} does not expose a Studio reasoning tier; omit reasoning_effort`,
  });
}
