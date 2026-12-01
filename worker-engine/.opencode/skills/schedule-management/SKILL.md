---
name: schedule-management
description: Create and manage scheduled (cron-like) agent runs from chat using the schedule_* tools — parse natural-language cadences, confirm timing, and analyze run logs.
---

# Schedule Management

Use the `schedule_*` tools to set up runs that fire automatically on a cadence (a daily digest, a weekly report, a one-off reminder). Each schedule drives one persistent chat — every fire appends a follow-up message to the same conversation, so context accumulates.

## When to use

The user wants something to happen on a timer, repeatedly, or at a future time: "every morning", "each weekday at 9", "every 2 hours", "on the 1st", "once next Monday", "remind me to…", "set up a digest".

## Parse natural language → recurrence

`recurrence` is one of these shapes:

- `{ "kind": "once", "runAt": "2026-06-02T15:00:00Z" }` — a single future run ("tomorrow 3pm", "next Monday 10am"). Convert to an absolute ISO instant in the user's timezone.
- `{ "kind": "interval", "everyMinutes": 120 }` — "every 2 hours", "every 30 minutes". Minimum 15 minutes.
- `{ "kind": "daily", "hour": 9, "minute": 0 }` — "every day at 9am".
- `{ "kind": "weekly", "days": [1,2,3,4,5], "hour": 9, "minute": 0 }` — "every weekday at 9". `days` are `0=Sunday … 6=Saturday`. "every Monday" → `[1]`.
- `{ "kind": "monthly", "day": 1, "hour": 8, "minute": 0 }` — "on the 1st of each month". Day clamps to the month length (31 → last day).
- `{ "kind": "cron", "expression": "0 9 * * 1-5" }` — a standard five-field cron (`minute hour day-of-month month day-of-week`), evaluated in `timezone`. Use it when the user gives a cron string or a cadence the shapes above cannot express ("9:00 and 17:30 on weekdays" → two schedules, or `30 9,17 * * 1-5` when the minutes match). Supports `*`, lists, ranges, steps, `JAN`–`DEC`, `SUN`–`SAT` (0 or 7 = Sunday), and `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly`. Runs must be at least 15 minutes apart.

"a few times" / "5 times" → also pass `maxRuns` (the schedule completes after N fires).

## Timezone

Always resolve the timezone. If the user gives a bare local time, ask which timezone they mean (or use a timezone you already know for them); pass a valid IANA `timezone` like `America/New_York`. Bare times default to `UTC`.

## Model and effort

Always set the scheduled run's `model` and `reasoningEffort`. If the user does not care, use `model: "claude-opus-4-8[1m]"` and `reasoningEffort: "high"`. If the user asks for GPT/Codex, pass `provider: "codex"` with a supported Codex model such as `gpt-6.1-sol`.

## Confirm before mutating

Before `schedule_create`, `schedule_update`, or `schedule_delete`, confirm the **cadence, time, timezone, model, effort, and the exact prompt** with the user — use `ask_user_question` when anything is ambiguous. The system does NOT auto-prompt for these, so the confirmation is your responsibility. `schedule_list` and `schedule_get_runs` are read-only and need no confirmation.

## Writing the schedule's prompt

`schedule_create.prompt` is the instruction the agent runs on every fire. Write it self-contained and explicit about the output (e.g. "Review yesterday's merged GitHub PRs and post a 1–2 sentence + screenshot digest per feature to the #ship-it Slack channel"). The fired run inherits this project's connected tools (MCP), so name the tools/destinations you expect it to use.

## Analyze logs

Use `schedule_list` to show the user their schedules and `schedule_get_runs` to inspect recent executions (status, cost, tokens, errors). Summarize the results — don't dump raw rows.
