# How the agent works

Each request becomes a task with a chat history. The agent chooses from the capabilities available on that turn, may hand work to focused specialists, and records progress and tool results in the same task.

Canonical URL: /docs/capabilities/how-the-agent-works
Product status: shipped
Publication state: reserved

## Prerequisites

- Start or open a Studio task.

## Product flow

1. Send a clear outcome in the task chat.
2. Follow progress, questions, and visible plan updates.
3. Review generated files and respond in the same chat.
4. Continue until the result matches the requested outcome.

## Outcome

Understand what happens after you send a request and how to keep work in one continuous task.

## Conceptual flow

Your request becomes a task with a chat history and project workspace. The agent chooses the guidance and tools that fit the outcome from everything available on that turn; Studio does not pick them from your wording. It may break focused work into smaller specialist contributions, then returns progress, questions, files, and tool results to the same task.

## Expected result

You can review the visible plan and outputs, answer questions, and continue with follow-up messages without starting over.

## Recovery

If a turn fails, keep the task open and use its visible error or retry action. The existing chat and project files remain the context for the next supported step.

## Caveats

The exact tools and outputs depend on the request. A plan describes intended work, not proof that every step has completed.

## Last verified

2026-10-24

## Related capabilities

- inherits: /docs/capabilities/what-is-studio
