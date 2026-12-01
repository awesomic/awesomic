import { shellSingleQuote } from "@/shared/shell-single-quote.ts";
import { CODEX_AGENTS_DIR, CODEX_SESSIONS_DIR } from "../provider-state-paths.ts";

/** The fixed stderr line a remote launch prints when one per-turn home link fails. */
export const CODEX_HOME_LINK_FAILED_MARKER = "SOMIC_CODEX_HOME_LINK_FAILED";
const CODEX_HOME_LINK_DIRS = [CODEX_SESSIONS_DIR, CODEX_AGENTS_DIR] as const;
const CODEX_HOME_LINK_FAILED_LINE = new RegExp(
  `^${CODEX_HOME_LINK_FAILED_MARKER} (${CODEX_HOME_LINK_DIRS.join("|")})$`,
  "gm",
);

/**
 * A personal Codex home lives for one turn and holds the login (`auth.json`),
 * so it links two folders to the chat's own Codex home: `sessions/`, so the
 * thread the next turn resumes outlives the credential, and `agents/`, the
 * Studio specialist roles Codex loads from `$CODEX_HOME/agents` (#3888). Codex
 * has no setting that moves either out of `CODEX_HOME`.
 *
 * The host links are made by the materializer before any agent runs: a failed
 * sessions link fails the materialization, a failed agents link warns and
 * continues (`linkChatCodexAgents`). These are the lines a remote launch runs,
 * as the chat, before `exec codex`. A relative chat home resolves against the
 * launch cwd. Both links are non-essential turn setup, so each fails open on its
 * own line: a failed sessions link only costs the resume (the next turn
 * self-heals from a recap), a failed agents link only costs this turn's
 * specialist roster. Neither failure is silent: the line prints
 * `CODEX_HOME_LINK_FAILED_MARKER <dir>` to stderr, which the adapters log as a
 * warning (`warnOnCodexHomeLinkFailures`).
 */
export function personalCodexHomeLinksCommand(chatCodexHome: string): string {
  return CODEX_HOME_LINK_DIRS.map((dir) => {
    const target = shellSingleQuote(`${chatCodexHome}/${dir}`);
    return `{ mkdir -p -- ${target} && ln -sfn -- "$(cd -- ${target} && pwd)" "$CODEX_HOME/${dir}"; } || printf '%s\\n' '${CODEX_HOME_LINK_FAILED_MARKER} ${dir}' >&2`;
  }).join("\n");
}

/** The per-turn home links a remote launch reported as failed in this stderr text. */
export function codexHomeLinkFailures(stderr: string): string[] {
  return [...stderr.matchAll(CODEX_HOME_LINK_FAILED_LINE)].map((match) => match[1] ?? "");
}

/** Logs each failed per-turn home link the launch reported; the turn itself continues. */
export function warnOnCodexHomeLinkFailures(
  stderr: string,
  warn: (message: string, fields: Record<string, unknown>) => void,
  fields: Record<string, unknown>,
): void {
  for (const dir of codexHomeLinkFailures(stderr)) {
    warn("personal Codex home link failed; the turn continues without it", { ...fields, dir });
  }
}
