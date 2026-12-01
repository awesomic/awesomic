---
capability_id: capabilities-models-and-limits
template_kind: reference
---
## Outcome

Understand how task capabilities, model selection, account access, context, and tools shape what Studio can do.

## Reference

The agent chooses relevant capabilities from the requested outcome. The selected model and available tools define part of the execution envelope. Account state can limit model or action availability. Large or ambiguous requests may need clarification or smaller stages.

## Expected result

An eligible task uses the selected model and relevant capabilities, then reports progress, missing requirements, and completed outputs.

## Recovery

If a model or tool is unavailable, choose an available option or satisfy the named account or connection requirement. Split oversized work by independent outcome rather than by arbitrary file count.

## Caveats

Capability documentation describes supported product behavior, not entitlement for every account. Studio should say when a fact is unknown instead of confirming an undocumented feature.

## Last verified

2026-10-24
