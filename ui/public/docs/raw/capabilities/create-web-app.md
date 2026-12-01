# Create a web app

Describe the users, workflows, data boundaries, and desired interface so Studio can create and validate a working web application in the project.

Canonical URL: /docs/capabilities/create-web-app
Product status: shipped
Publication state: reserved

## Prerequisites

- Have an editable project and a bounded application goal.

## Product flow

1. Describe the user, primary workflow, required states, and constraints.
2. Include reference material and existing code when relevant.
3. Send the task and review the running result and files.
4. Ask for corrections with the failing workflow and expected behavior.

## Outcome

Create a working web application around a bounded user workflow.

## Steps

1. Name the user, primary job, and successful end state.
2. Describe required screens, data boundaries, loading, empty, and error states.
3. Attach existing code or references when they are part of the source of truth.
4. Press Send and review the running preview and generated files.
5. Report defects with the action, observed result, and expected result.

## Expected result

You receive a project that can be inspected through its available preview and files, with the requested workflow implemented.

## Recovery

When the preview fails, keep the build error and affected route. Ask the task to fix the root cause, rerun its checks, and show the corrected workflow.

## Caveats

External services, credentials, and production actions keep their normal approval and setup requirements. A visual preview is not proof that every workflow is correct.

## Last verified

2026-10-24

## Related capabilities

- inherits: /docs/capabilities/first-generation
