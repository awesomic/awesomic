---
name: skill-creation
description: Create or update AI agent skills with lean SKILL.md instructions, correct metadata, optional resources, and validation that the skill triggers only for the intended work.
---

# Skill Creation

Create a focused skill that makes an agent better at a specific repeatable task. Keep the skill lean; do not turn it into general documentation.

## When to use

Use this when the user asks to create, update, scaffold, review, or improve an AI agent skill, a `SKILL.md`, or a skill bundle.

## Workflow

1. Inspect the target skill folder or nearest existing skills before writing.
2. Define the trigger: the exact user requests that should load the skill.
3. Write `SKILL.md` with only the essential workflow, rules, examples, and reference links.
4. Add bundled resources only when they materially improve reliability.
5. Validate that the skill is concise, self-contained, and does not trigger for unrelated work.
6. If the user wants a new skill saved in Awesomic, call `skill_create` with the complete `SKILL.md`; if they want an existing user-created skill edited in Awesomic, call `skill_update` with the complete revised `SKILL.md`.

## Chat-created skills

When a user asks to create a new reusable skill from chat:

1. Draft the skill content first.
2. Confirm the name, trigger description, visibility, and scope if they are unclear.
3. Call `skill_create` with:
   - `name`
   - `description`
   - `skillMd` containing the full `SKILL.md`
   - `visibility` (`private` unless the user asked otherwise)
   - `bindTo` (`task` by default, `project` when the user wants it project-wide, `none` only when explicitly requested)
4. Tell the user the returned slash name and whether it was pinned to the chat or enabled for the project.

Do not claim a skill is installed or saved unless `skill_create` succeeds.

## Chat-edited skills

When a user asks to edit an existing saved skill from chat:

1. Inspect the current skill content before changing it.
2. Preserve useful trigger language and remove stale or conflicting instructions.
3. Call `skill_update` with:
   - `skillRef` containing the existing slug or UUID
   - `skillMd` containing the full revised `SKILL.md`
   - metadata fields only when they should change
4. Tell the user the skill was updated only after the tool succeeds.

Do not update system or external skills; `skill_update` is only for user-created skills.

## Folder contract

Required:

```text
skill-name/
└── SKILL.md
```

Optional:

- `scripts/` for deterministic or repeated operations.
- `references/` for detailed material that should be loaded only when needed.
- `assets/` for templates, images, or files used in outputs.
- `agents/openai.yaml` only when the target runtime expects UI metadata.

Do not create extra README, changelog, quick-reference, or installation-guide files unless the user explicitly requested them.

## SKILL.md contract

Frontmatter must include:

```yaml
---
name: skill-name
description: Clear trigger description naming when the skill should be used.
---
```

Body should include:

- What the skill is for.
- The smallest reliable workflow.
- Fragile rules the agent must follow.
- Where to read optional references, if any.
- Validation steps or acceptance criteria.

## Quality bar

- Metadata drives routing. Make `description` specific enough to avoid broad accidental triggers.
- Prefer concise examples over long explanations.
- Keep detailed variants in `references/` and link them from `SKILL.md`.
- Do not duplicate the same guidance in both `SKILL.md` and references.
- Use scripts when exact behavior matters more than prose flexibility.
- If updating an existing skill, preserve its useful trigger language and remove stale or conflicting instructions.
