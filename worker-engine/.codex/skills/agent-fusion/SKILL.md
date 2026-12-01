---
name: agent-fusion
description: Multi-agent Fusion workflow for running repeated @codex and @claude participants, comparing independent outputs, handling degraded participants, and synthesizing a final answer.
---

# Agent Fusion

Use this skill when the user tags one or more runtime agents such as `@codex` or `@claude`, asks for multi-agent review, or asks to compare multiple independent agent runs.

## Participant Rules

- Treat every tag occurrence as a separate participant slot.
- A bare tag uses that provider's default model.
- When the user names a known model immediately after a tag (for example, `@codex Sol 5.6` or `@claude Opus 5`), use that model. Canonical `@provider/model-id` syntax remains supported for compatibility.
- Reject recognized provider-mismatched models and unknown slash-qualified models instead of silently falling back.
- Do not deduplicate repeated tags. `@codex @codex @claude` means Codex #1, Codex #2, and Claude #1.
- Preserve the user-specified order when presenting participants.
- At most 5 participants run. Tags beyond that are reported as not run, never silently dropped.
- Unknown tags are not dispatched. Mention them as unavailable rather than guessing a provider.
- Default participant mode is `read_only`.
- Use `workspace_write` only when the user explicitly asked to fix, edit, apply, or otherwise write changes.
- Allow many read-only participants to run in parallel.
- Allow at most one writer at a time. If the prompt implies multiple writers, choose one writer and make the rest reviewers unless the user explicitly chooses another policy.

## Workflow

1. Parse requested participants from the prompt.
2. Give each participant the same bounded task unless the user gave scoped instructions.
3. Keep each participant output independent.
4. Surface participant failures as degraded output. Do not hide a failed participant behind a generic summary.
5. Compare outputs for agreement, disagreement, evidence quality, risks, and suggested changes.
6. Produce a final fused answer.

## Judging Proposals

Proposals reach the synthesizer anonymized as `Proposal A`, `Proposal B`, and so on,
in dispatch order — `Proposal A` is the first agent the user tagged. The order they
appear in is rotated per session.

- Judge only on content. Do not guess, state, or imply which provider or model wrote a proposal.
- Refer to proposals by their letter.
- The runtime timeline already shows each participant's provider and model to the user.

## Synthesis Format

Return:

- Participants: each proposal letter, status, mode, and short result.
- Agreement: points all completed participants share.
- Disagreement: material differences and why they matter.
- Selected ideas: what the final answer adopts.
- Rejected alternatives: what was not used and why.
- Degraded participants: failed, interrupted, or timed-out slots.
- Final answer: the fused response.
- Verification: checks run, evidence used, and known gaps.

## Write-Mode Requirements

For write-mode runs:

- Name the chosen writer before edits begin.
- Keep reviewers read-only unless the user explicitly asks otherwise.
- Report file activity from the writer.
- If the writer fails after partial edits, include the dirty-file summary.
- Run focused verification before final synthesis when the workspace has a test command.

## Anti-Patterns

- Do not attribute a proposal to a provider or model, and do not ask which agent wrote one.
- Do not blend proposals on a request with one correct answer. Pick the strongest and say why.
- Do not collapse duplicate participants into a single provider result.
- Do not recursively invoke Agent Fusion from inside a Fusion participant.
- Do not call arbitrary binaries or arbitrary provider ids from tag text.
- Do not use OpenRouter model-backend calls for Fusion unless a separate privacy/product gate explicitly enables them.
