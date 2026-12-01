# Capabilities, models, and limits

The agent chooses capabilities for the task while the chosen model, account access, context, tools, and runtime determine the available execution envelope.

Canonical URL: /docs/capabilities/capabilities-models-and-limits
Product status: shipped
Publication state: reserved

## Prerequisites

- Sign in and open an editable task.

## Product flow

1. Choose an available model when the task exposes model selection.
2. Describe the outcome so the agent can choose relevant capabilities.
3. Review any plan, tool, or input limitation shown before or during the task.
4. Split or clarify oversized work when Studio requests it.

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

## Related capabilities

- related: /docs/capabilities/skills
