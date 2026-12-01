# Skills

Skills give the Studio agent task-specific instructions and workflows. The agent chooses relevant skills for the request, and you can add skills for just yourself, a project you can edit, or, as a team admin, the whole team from Explore.

Canonical URL: /docs/capabilities/skills
Product status: shipped
Publication state: reserved

## Prerequisites

- Have a task or project where the skill is relevant.

## Product flow

1. Describe the desired outcome rather than a hidden implementation.
2. Let the agent choose relevant built-in skills.
3. Add a skill from Explore for yourself, a project you can edit, or, as a team admin, the whole team when a repeatable custom workflow is needed.
4. Review the result and refine the task.

## Outcome

Understand when Studio uses a skill and when a repeatable project workflow needs one.

## Reference

Skills are focused instructions and workflows the agent can choose for relevant tasks. Built-in skills help with recurring work such as design, code, documents, or media. Skills you add from **Explore** for yourself, a project you can edit, or, as a team admin, the whole team can preserve a team-specific method without turning every prompt into a long checklist.

## Expected result

The task applies relevant guidance while keeping the user request and project files as the source of truth.

## Recovery

If a skill conflicts with the requested outcome, state the conflict and expected behavior in the task. Invalid skill configuration should be corrected before reuse.

## Caveats

Not every task needs a skill. A skill does not grant permissions, connect an account, or override higher-priority safety rules.

## Last verified

2026-10-24

## Related capabilities

- related: /docs/capabilities/apps-and-tools
