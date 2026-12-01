---
capability_id: scheduled-runs
template_kind: how-to
---
## Outcome

Have the Studio agent run a prompt later or on a recurring cadence, and review each execution.

## Steps

1. In the task chat, ask the agent for the future or recurring run.
2. When the agent asks, confirm the cadence, time, timezone, model, effort, and exact prompt.
3. Open **Scheduled** and confirm the schedule is active.
4. Review the account, project, and tool requirements the run depends on.
5. Review executions, and pause, resume, run now, or delete the schedule when needed.

## Expected result

Each run adds an execution to the schedule and continues the schedule's own chat at the configured time.

## Recovery

For a failed execution, choose **View log** to read the error, or **View chat** when the run reached its chat, and correct the reported input, access, or tool requirement before the next run. If the agent says it cannot create schedules in this chat, switch the chat to another model and ask again.

## Caveats

Scheduling does not bypass normal account, project, permission, or connected-app requirements. Time settings should be checked carefully before recurring use.

## Last verified

2026-10-24
