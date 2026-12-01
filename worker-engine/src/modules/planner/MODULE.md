# planner

## Purpose

The planner harness (#4710, #4715, #4876, #4877): one Claude Haiku 5.5 call reads a task's first message and returns `{category, intent, task_type, complete, questions}`; the rules in
`domain/rules.ts` decide what is asked. Base questions for every request; a known **design** task
type adds its playbook topics as hints (not a gate). The **client basics** come first
(`CLIENT_BASICS` in `domain/catalog.ts`: `name` — a short text with "No name yet"; `website` — a
typed address that starts the brand lookup; `about_business` — an `open_text` card with hint
prompts), then what the deliverable must have, then what would only sharpen it (`orderRound`). A
basic the request or an earlier answer already settles is never asked; a saved brand settles the
name and the website, a URL in the request only the website (the name card stays, pre-filled in
the UI once the lookup finds a name);
a task type can skip a basic (`skipBasics`: a logo never asks for a website). The reply also says whether the words describe *this* business (`business_described`); a business
type alone never does, and when the model says so but left `about_business` out, the rules add that
card and drop the last nice-to-have to keep the round short (`applyQuestionRules`; not for a remix
or a team's saved brand; a brand a lookup found does not stop it). No words answer `about_business`
by themselves: "we are a bakery" names a kind of business, so the verdict decides. The model's topic
list always shows the client basics (the playbook's `website` included) for a design task. No product limit per
round: the prompt aims for what matters (usually 5–6 questions in all); code keeps only a safety
bound of `MAX_QUESTIONS_PER_PLAN` (12) across the plan, and at most 2 rounds. A choice has 2–5
options, the recommended one first, plus a free answer. A complete request goes straight to build.
A remix keeps its own topics (`REMIX_TOPICS`) and never asks the client basics: the template is
the starting point. A request with no design task type (a cold email's copy, a question) never asks
them either, whatever the model proposes. The system prompt (`PLANNER_SYSTEM_PROMPT`) is fixed for every call; everything per request
travels in the user turn.

**Triage and personas (#4877).** In the same call the model names the request's Awesomic task
category (`PLANNER_CATEGORIES` in `domain/personas.ts`: the human task form's categories, snake_case
ids with their labels, or `not_a_task`), parsed once in `parsePlannerReply` (an unknown or missing
category reads as none). The category is a different axis from the playbook's task type: the task
type picks the topics the rules allow (null for a question or a small edit), the category picks the
persona (`personaForCategory`, closed, fail-closed to `generalist`): `web_ui_designer` (Landing
Page, Website & App, Mobile App), `brand_designer` (Logo & Identity), `graphic_designer` (Banner &
Digital ads, Print & Packing, Presentation, Email, Book), `illustrator` (Custom illustration, Photo &
Image, AI Photo Session), `motion_designer` (Motion, 3D Motion, Video Production, AI Video, Video
Recording), `no_code_developer` (Webflow, WordPress, Webflow & App; Framer requests too) and
`copywriter` (Copywriting, SEO & AEO); the generalist keeps QA and Other. A persona changes which questions the
model proposes, never the rules. The intelligence lives in the guide files (`guides/`: `basics.md`
shared by every persona, one guide per persona, each under ~1.5k tokens), read once at module load
(`infra/planner-guides.ts`, which throws on a missing, empty or overlong guide). Every topic a guide's
checklist names must be one the rules keep for the task types that checklist maps to: the brief
planner's catalog test runs each checklist through the real rules. Every guide goes into the
fixed system prompt once, with the category list and the persona index, so the prompt stays the same
for every request and there is still one model call per round. Improving a persona means editing
its guide and measuring it with the eval set (`scripts/planner-eval.ts`: `--model haiku` for a
real key, `--model mcode` locally; JSON plus a Markdown table with p50/p90 time to first question,
`--diff` against an earlier run). The fixed system prompt is cached: one text block with
`cache_control: {type: "ephemeral"}` (`plannerRequest`). Claude Haiku 5.5's minimum cacheable
prefix is 512 tokens (Anthropic prompt-caching docs,
https://platform.claude.com/docs/en/build-with-claude/prompt-caching); with the eight guides the prompt
is about 6.3k tokens.
Each call's `cache_creation_input_tokens` / `cache_read_input_tokens` are kept on its round
in `rounds` and priced into its `cost_usd`, so a hit shows on the decision row.

**Pick for me colours (#4879).** The `colors` topic is asked only when no website and no saved brand
gives the colours (`topicKnown`: a brand, or a website the person gave, settles it; an answered website
card that said "no website" — `noWebsite` — does not): after "I don't have a website yet" (the follow-up
round) and, for a logo, in place of the website. The model writes the studio's own palette as the card's first option,
`PICK_FOR_ME_LABEL` + ": " + named hex colours (`guides/basics.md`), in the same call that asks the
round: no extra call and no new reply or wire field. A palette counts as chosen only when the person selected the
card's first option (typed words never do); it reaches the build as its own brief line
(`pickedPaletteLine`, `agent/brief-planner/compose-brief.ts`), reduced to at most five parsed
`name #RRGGBB` pairs and wrapped as untrusted data (model output written from the client's words).
The UI shows it as "Studio's pick" with swatches. Copy's basics are the model's call
(`basicsOptional`): the rules never add the about card to a personal text.

One model and one account for every customer (decision of 2026-11-12): Claude Haiku 5.5 on
Awesomic's own Anthropic account (the worker's key), whatever the customer's plan, connection or
provider. Customers are never charged; every call's tokens and estimated cost stay on the decision
row as Awesomic's spend. Adaptive thinking, shown summarized; no effort is forced. No product deadline:
the call is streamed and its summarized thinking reaches the caller as `PlannerProgress`. The
only bound is the SDK's 10-minute request timeout, kept explicit as a transport safety bound
(`PLANNER_TRANSPORT_TIMEOUT_MS`) so a dead connection cannot hold a worker; it ends as
`provider_error`. The SDK never retries on its own (`maxRetries: 0`): every paid call is one the
person chose and is recorded, a call that fails mid-stream included (with the tokens it had used). A model failure (`no_credit`, `provider_error`, `unusable_reply`) is
`failed`, never a silent build: the person retries or builds from the request as written.

`createPlannerModel` chooses the model: Haiku 5.5, or — in a local checkout only — the scripted
model (`infra/scripted-planner-model.ts`) behind three guards (`LOCAL_SCRIPTED_PLANNER=true`,
`NODE_ENV` not `production`, and the local-checkout opt-in `LOCAL_DEV_AUTH_SHORTCUTS=true`), so the
real app shows every planner flow without a working key.

`planRound` never touches the database, so no model call runs inside a transaction. The
playbook stays with the brief planner (`agent/brief-planner/playbook.ts`) and reaches the module
as a `PlannerCatalog` (`agent/brief-planner/planner.ts`). Import this module only through
`index.ts`.

## Tables

- `task_brief_plans` (migration 408): the plan row. `infra/brief-plan-repository.ts` holds the
  module's SQL on it (`infra/brief-plan-codec.ts` the stored shape). A failed round is a Ready plan
  whose `planner_error` holds the failure reason. Still outside: the open-plan `EXISTS` in
  `api/task-db.ts`, the submission read in `api/routes/agent-task-move.ts` and the account-deletion
  read in `account-deletion/storage-cleanup.ts` (to migrate with their owners).
- `task_planner_decisions` (migration 436): one decision per first message that reached the
  planner — outcome (`questions` / `complete` = straight to build / `failed`), reason,
  task type, latency, and every model call (rounds, retries) with its topics, layers, category and
  persona (#4877; null on a failed call and on rows from before), tokens and estimated cost, "The plan" the latest call wrote (`plan_steps`, shown on the brief and on a
  straight-to-build task), and how often the brief was adjusted. Only
  `infra/plan-decision-repository.ts` writes it; the Admin "Planner harness" block reads it through
  `readPlannerMetrics` (`infra/planner-metrics-repository.ts` for the numbers and
  `infra/planner-review-repository.ts` for what was asked, by persona and category, and the recent
  plans with their questions (#4878); a decision's persona, category and question count are those of
  the round-1 call its verdict was copied from). The planner's tokens are not in `usage_records`: Studio-funded rows there count against
  the customer's credits, and the planner never charges the customer.

## Events

None. Progress travels on the planning request itself (`api/routes/brief-planner-progress.ts`).
