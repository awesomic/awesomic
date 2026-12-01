# Awesomic documentation style

This guide governs the four Phase 1A capability articles. It is the shared
contract for writers, editors, fact-checkers, and the docs owner. Templates are
prompts for consistent drafting; the capability catalog and its public registry
projection remain the product-fact source.

## Reader and outcome

- Write for a developer or marketing manager using Studio for the first time.
- Lead with the outcome the reader can reach, then explain the current path.
- Prefer short sentences, direct verbs, and current interface labels.
- Explain a necessary term on first use. Do not make the reader infer an internal
  subsystem from a product label.
- Keep documentation instructional. Calls to open Studio are secondary to the
  answer.

## Canonical facts

Frontmatter contains only `capability_id` and `template_kind`. Do not repeat the
title, summary, product or publication status, prerequisites, states,
relationships, or canonical URL in frontmatter or a second data file. The build
joins those fields from the public capability registry.

Use the dated code-grounded walkthrough for procedural wording. Current labels
are case-sensitive:

- Homepage **Generate** carries a non-empty prompt through sign-in. It does not
  start a task.
- Signed-in **Send** starts a task after the editable project, prompt, and input
  requirements have settled.
- **Landing page** fills and focuses the general prompt box. It does not submit,
  enable a dedicated mode, promise HTML, or publish anything.
- **Publish preview**, project **Settings** -> **Publishing**, and **Domains &
  Pages** are separate publishing entry points.

## Truth and disclosure

- Describe conditional behavior as conditional. Use "may," "when available," or
  "if the task produces HTML" where the public record does.
- Do not promise a duration, price, output type, quality level, provider, model,
  tool, or publication result.
- Do not expose internal routes, prompts, agents, runtime topology, repository
  paths, evidence paths, email-shaped account or customer data, operational
  notes, credentials, or environment names.
- Do not use production or development hostnames in Phase 1A prose.
- Keep every capability in the `reserved` documentation state. A reserved
  documentation path or Studio link is not proof that content is live.
- Never leave unresolved verification markers in a page. If a fact cannot be
  verified, remove it or stop the page for fact-checking.

## State language

Keep these states distinct:

- **Loading:** required data or inputs have not settled yet.
- **Empty:** loading has finished and no usable item or message exists.
- **Blocked:** a known account, project, input, permission, or DNS requirement
  prevents the action.
- **Error:** an attempted action failed or Studio reported a task or chat error.
- **Ready:** the action's prerequisites have settled.
- **Reserved:** a link or path exists but is not yet a current publish.
- **Current:** the active publish matches the selected content.
- **Unpublished changes:** changed content requires another publish when
  automatic publishing does not apply.

Do not collapse these into a generic "try again." Recovery guidance should tell
the reader which visible state to check and what can safely be corrected.

## Required article shape

Every source body uses these level-two sections in order:

1. `Outcome`
2. `Conceptual flow` for the concept template, or `Steps` for procedural templates
3. `Expected result`
4. `Recovery`
5. `Caveats`
6. `Last verified`

The build adds the canonical prerequisites, public states, related pages, and raw
Markdown link from the joined public record. The source must not create parallel
versions of those fields.

Use ordered lists for a sequence and bullets for non-sequential choices. Keep
headings descriptive and hierarchy sequential. Pages must remain understandable
without images, color, position, animation, or JavaScript.

## Safe Markdown

The supported source surface is intentionally small:

- paragraphs;
- level-two required headings;
- ordered and unordered lists;
- inline emphasis and code when they clarify a visible label or literal;
- links to exact generated documentation routes or canonical HTTPS resources.

Do not add raw HTML, images, embeds, media, forms, SVG, tables, blockquotes,
fenced code, author scripts, styles, remote assets, query-bearing links, or
fragment aliases. Link text must describe the destination without relying on
"click here."

## Review roles

### Writer

- Reverify labels and flow against the current cited source.
- Check every sentence for an unsupported guarantee or internal disclosure.
- Confirm the outcome, procedure, expected result, recovery, caveats, and
  verification date are complete.
- Record a compact self-review and claim ledger in the run's gitignored evidence
  directory, never in public content.

### Independent editor

- Read as a first-day user without the writer's conversation history.
- Mark ambiguous terms, hidden prerequisites, skipped transitions, and recovery
  that does not identify a visible state.
- Block wording that can create any of the four false beliefs: **Generate**
  started a task; **Landing page** submitted or guaranteed HTML; a reserved link
  is live; or a custom-domain site auto-publishes.

### Independent fact-checker

- Resolve product claims to the public record and current source or dated
  walkthrough.
- Reject stale labels and unsupported availability, output, price, time, quality,
  permission, and publication claims.
- Confirm private catalog changes cannot affect the parsed public page.

### Docs owner

- Review the rendered article, raw Markdown, parser evidence, editor findings,
  and fact-check ledger on the exact integration head.
- Accept only when every blocking finding is resolved. Human usability evidence
  is a later progression gate and must not be invented by an author or reviewer.

## Accessibility

- Use one generated H1 and logical level-two sections.
- Write link text that makes sense out of context.
- Do not use color, screen position, hover, or a screenshot as the only
  instruction.
- Keep steps concise enough to reflow at narrow widths and high zoom.
- Prefer product labels in bold over quotation marks or all caps.
- Avoid directional language such as "the button on the right" when the label is
  sufficient.
