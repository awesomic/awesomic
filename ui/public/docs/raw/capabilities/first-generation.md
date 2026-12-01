# Start your first generation

Carry or enter a brief in the signed-in prompt box, confirm an editable project and model, then press Send. Studio opens the task chat after the task starts and reports progress, files, previews, and errors as they arrive.

Canonical URL: /docs/capabilities/first-generation
Product status: shipped
Publication state: reserved

## Prerequisites

- Sign in to Studio.
- Have an editable Studio project.
- Let uploads and imports finish before sending.

## Product flow

1. Enter a brief, or open a shared prompt link that carries its text into the signed-in prompt box.
2. Confirm an editable project and model while keeping the prompt editable during project loading.
3. Press Send to create the task and start the agent.
4. Follow queued, starting, and running activity in chat.
5. Review generated files and continue with follow-up messages.

## Outcome

Start a first Studio task from a clear brief, then follow its progress and
available outputs in the task chat.

## Steps

1. Open **New task** and write the brief in the signed-in prompt box. A shared
   prompt link carries its text through sign-in; it does not start the task.
2. In that prompt box, confirm an editable project and the model you want. You can
   keep editing the prompt while projects are still loading.
3. Let uploads, imports, voice input, and other attached inputs finish. Keep the
   brief non-empty.
4. Choose **Send**. This creates the task, sends the first message, and opens the
   task chat.
5. Follow queued, starting, and running activity in chat. Review files or previews
   when the task produces them, then continue with follow-up messages.

## Expected result

Studio opens the task chat and reports progress, messages, errors, and any
generated files or previews as they become available. A successful start does not
promise HTML or a fixed set of artifacts.

## Recovery

If projects are still loading, keep drafting and wait for the project selector to
settle. **No projects** means loading has finished without an editable project. If
**Send** remains unavailable, check that the prompt is non-empty, an editable
project is selected, no submission is already running, and uploads, voice input,
and attached files have finished without an upload error. If an import is still
running, **Send** shows a notice instead of starting; wait for it to finish.
While the task chat shows queued, starting, or running activity, wait. If it shows an error, follow that message and
correct the named input before another attempt. If the chat stays blank after
loading, return to **New task** and start again.

## Caveats

A prompt carried in a link only survives sign-in; it does not start anything.
Only **Send** starts the task. The request determines which files or previews, if
any, appear in the workspace.

## Last verified

2026-10-24

## Related capabilities

- related: /docs/capabilities/what-is-studio
