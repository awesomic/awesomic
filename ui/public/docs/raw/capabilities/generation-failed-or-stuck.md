# Generation failed or is stuck

Use the task status and error message to distinguish waiting, temporary connection loss, blocked input, account limits, and a failed turn before retrying.

Canonical URL: /docs/capabilities/generation-failed-or-stuck
Product status: shipped
Publication state: reserved

## Prerequisites

- Keep the affected task open and preserve its error message.

## Product flow

1. Read the visible task status and error.
2. Confirm the project, input, and usage requirements.
3. Retry only when the message identifies a temporary failure.
4. Continue in the same task when history and files remain available.
5. Escalate with the task identifier and safe error text when recovery fails.

## Outcome

Distinguish normal waiting from a blocked or failed task and choose a recovery step that preserves its history.

## Symptoms

Queued or running status means work is still active. A temporary connection notice does not by itself mean the task failed. A blocked message points to input, project, permission, or usage access.
A failed turn shows a stable error or retry action.

## Safe checks

Confirm the task, editable project, settled inputs, and account access. Read the visible error without copying private project content. Check whether generated files already exist before retrying.

## Resolution

Correct the named requirement and continue in the same task. Retry only when the error identifies a temporary failure or provides a supported retry action.

## Escalation

If recovery fails, provide the task identifier, safe error text, and time of the attempt. Do not include credentials, private files, or customer payloads.

## Last verified

2026-10-24

## Related capabilities

- related: /docs/capabilities/how-the-agent-works
