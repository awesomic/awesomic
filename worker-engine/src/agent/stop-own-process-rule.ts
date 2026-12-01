/**
 * How an agent stops a process it started from its shell tool.
 *
 * Stopping a process by its command line (`pkill -f`, or killing what
 * `pgrep -f` lists) also matches the shell running the agent's own command,
 * because the pattern is on that shell's command line: the command dies with
 * exit code 144 and the server it meant to restart stays down.
 *
 * `BASH_STOP_PROCESS_RULE` is the stop rule every agent with a shell follows. A
 * sub-agent never sees the root prompt, so Studio's own Bash sub-agents carry
 * it (`capabilities/runtime-config.ts`, `subagents/generate-codex.ts`). The root
 * pastes it, together with `BASH_TEMP_PATH_RULE`, as one paragraph into every
 * sub-agent prompt it writes.
 *
 * `STOP_OWN_PROCESS_RULE` is the root's line. It rides the rules block of every
 * turn, fresh and resumed (`workspace-prompt.ts`): a resumed session gets the
 * runtime capability prompt only when that prompt changes, and a CLI that
 * compacts its own history drops what the first turn said.
 *
 * `$TMPDIR` is private to the chat and inside the filesystem the turn may
 * write, so PID files never collide across chats: the session's temporary root
 * (`agentFilesystemEnvironment`), or for Cursor a per-turn folder under it that
 * is removed when the turn ends (`providers/cursor/adapter.ts`), where a later
 * turn has no PID file and starts the new process on a free port instead.
 */
export const BASH_STOP_PROCESS_RULE =
  'Never stop a process by matching its command line (`pkill -f`, `pkill -u "$(id -u)" -f`, or killing what `pgrep -f` or `ps | grep` returns): your own shell carries that text, so it is killed too (exit code 144). `killall` also stops other chats\' processes on this shared machine. Stop it by the PID saved at start with its start time, in files named by its port or purpose: `cmd >"$TMPDIR/srv-8765.log" 2>&1 & echo $! >"$TMPDIR/srv-8765.pid"; ps -o lstart= -p $! >"$TMPDIR/srv-8765.start"`; later kill it only if that PID still has that start time (a reused PID does not): `p=$(cat "$TMPDIR/srv-8765.pid"); s=$(ps -o lstart= -p "$p"); [ -n "$s" ] && [ "$s" = "$(cat "$TMPDIR/srv-8765.start")" ] && kill "$p"`.';

/**
 * How an agent opens a file it wrote under `$TMPDIR`.
 *
 * `$TMPDIR` is the session's temporary root, never `/tmp`, and Read takes a
 * literal path: agents wrote `"$TMPDIR/x.png"` and then Read a guessed
 * `/tmp/x.png` (production 24-31.10: 350 failing Reads, 31% in sub-agents).
 * The root's own prompt names the folder (`temporaryFolderRule`), but a
 * sub-agent sees only what the root pastes (and a Fusion proposer only
 * `buildAgentFusionChildPrompt`), so this sentence names no folder: whichever
 * agent runs `echo "$TMPDIR"` reads its own environment, the right folder on
 * every lane, Cursor's per-turn private home and a child's own root included.
 */
export const BASH_TEMP_PATH_RULE =
  '`$TMPDIR` is not `/tmp`: Read and other file tools do not expand it, so run `echo "$TMPDIR"` and pass the full path of a file you wrote there, never a guessed `/tmp/…`.';

export const STOP_OWN_PROCESS_RULE = `- To stop or restart a process you started from your shell (a server, build or watcher), or to open a file you wrote under \`$TMPDIR\`, follow this paragraph: <<<${BASH_STOP_PROCESS_RULE} ${BASH_TEMP_PATH_RULE}>>> With no PID file, do not list or search processes to find it (on a shared machine that shows other chats' commands): leave it running and start the new one on a free port, saving its PID and start time. A bracketed pattern such as \`[h]ttp.server\` does not avoid the self-kill whenever the same command also names the process, for example to restart it. Sub-agents never see these rules: every prompt you write for a sub-agent (Task, or any agent you hand work to) must include the paragraph between <<< and >>> verbatim.`;
