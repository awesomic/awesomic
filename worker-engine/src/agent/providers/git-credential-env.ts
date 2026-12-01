/**
 * Worker-authored git credential environment for one agent turn.
 *
 * Sibling of `agentFilesystemEnvironment` in `filesystem-confinement.ts`: a
 * shared helper that turns one piece of server-derived turn authority into the
 * env every provider adapter spreads into its process environment, so the four
 * adapters cannot drift apart on it.
 *
 * WHY THE ENVIRONMENT AND NOT A FILE. The obvious shape — drop a `.git-credentials`
 * file next to the provider auth material — is not reachable. The confinement
 * policy exact-matches its auth roots against the credential materialization
 * generations (`runner-filesystem-policy.ts`, `expectedAuthRoots`), so an extra
 * private root for a tool credential makes the whole policy invalid. Writing it
 * into the project tree is worse: files under the canonical project root sync
 * back into `project_files` (workspace-sync.test.ts covers exactly that for
 * secret-looking filenames), which would turn a team PAT into durable project
 * data. The environment is the one channel that is per-turn, worker-authored,
 * and outside both boundaries.
 *
 * WHY IT IS NOT AN INJECTION SURFACE. The credential value reaches us from
 * Apps → GitHub → Configure, so it is tenant-controlled text. It is placed in
 * `GH_TOKEN` and nowhere else. The config pair is a constant authored here:
 * git never sees the secret as a config value or a command argument, only as
 * `$GH_TOKEN` expanded inside the helper at run time. `git-credential-env.test.ts`
 * proves a hostile token cannot move the key, the value, or the pair count.
 *
 * WHAT THIS DOES COST, STATED PLAINLY. Unlike the LLM keys — where the real
 * credential never enters the VM and the host broker swaps an `sbx_` token for
 * it — the GitHub credential is usable only by git inside the runtime, so the
 * runtime holds it for the length of the turn. The agent can therefore read it,
 * as can anything the agent runs. That is the same trust boundary the team
 * accepted by connecting a PAT under Apps → GitHub for agent use, and the blast
 * radius is that PAT's own scopes. It is narrowed where it can be: bound to the
 * turn, scoped to github.com, kept out of argv, absent when GitHub is not
 * connected, stripped on the fake-broker path, and never given to the user's
 * app process (see the exclusion in `git-credential-env-parity.test.ts`).
 * The real upgrade is a short-lived, repo-scoped GitHub App installation token
 * instead of a long-lived team PAT — a product decision, not a code change.
 */

import { instanceDefaults } from "../../shared/instance-defaults.ts";

/** Scoped so the helper answers for github.com only, never every host the agent reaches. */
export const GITHUB_CREDENTIAL_CONFIG_KEY = "credential.https://github.com.helper";

/**
 * `!`-prefixed helpers are run through `sh`. Verified under the real Landlock
 * launcher: `/bin/sh` and `/usr/bin/git` both sit under the runtime read-execute
 * roots, so a confined turn can run this (see the git cases in
 * `agent-filesystem-policy-native.test.ts`).
 */
export const GITHUB_CREDENTIAL_HELPER = '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';

/** The env name the GitHub token travels in; the helper above and the agent's prompt both name it. */
export const GITHUB_TOKEN_ENV = "GH_TOKEN";

/**
 * Overrides every git in the turn runs with, whatever the repository's own
 * config says. The project tree (`.git/` included) is shared by every chat of
 * the project, so its config is data another chat wrote; these fixed-name keys
 * would otherwise let it run a command in this turn. `GIT_CONFIG_*` entries are
 * read after every config file, so for a single-valued key the last one wins,
 * and an empty `credential.helper` empties the helper list git collected from
 * the repository before the GitHub helper is added. Keys whose name the config
 * author picks (`filter.<driver>.clean`, ...) cannot be overridden here; the
 * turn-start `sanitizeProjectGitConfig` removes those.
 */
export const GIT_TURN_SAFE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.sshCommand", "ssh"],
  ["core.pager", "cat"],
  // ":" is git's own "no editor": it never starts one.
  ["core.editor", ":"],
  ["sequence.editor", ":"],
  ["core.askPass", ""],
  ["gpg.program", "gpg"],
  ["gpg.ssh.program", "ssh-keygen"],
  ["gpg.x509.program", "gpgsm"],
  ["protocol.ext.allow", "never"],
  ["credential.helper", ""],
];

/** Who commits made in the turn are attributed to. */
export interface GitCommitIdentity {
  name: string;
  email: string;
}

/**
 * The GitHub credential one turn runs with: the sender's own connection, so the
 * token and the person committing are the same account.
 */
export interface GitCredential {
  token: string;
  commitIdentity: GitCommitIdentity;
}

/**
 * Build the git env for a turn: always the `GIT_TURN_SAFE_CONFIG` overrides,
 * plus the GitHub helper, token and commit identity when a credential is
 * configured. Without one, git gets no half-configured helper that fails at
 * push time.
 */
export function gitCredentialEnvironment(credential: GitCredential | null | undefined): Record<string, string> {
  const value = credential?.token.trim();
  const config = value
    ? [...GIT_TURN_SAFE_CONFIG, [GITHUB_CREDENTIAL_CONFIG_KEY, GITHUB_CREDENTIAL_HELPER] as const]
    : GIT_TURN_SAFE_CONFIG;
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([key, configValue], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = configValue;
  });
  if (!credential || !value) return env;
  env[GITHUB_TOKEN_ENV] = value;
  const name = singleLine(credential.commitIdentity.name);
  const email = singleLine(credential.commitIdentity.email);
  if (name && email) {
    env.GIT_AUTHOR_NAME = name;
    env.GIT_AUTHOR_EMAIL = email;
    env.GIT_COMMITTER_NAME = name;
    env.GIT_COMMITTER_EMAIL = email;
  }
  return env;
}

/**
 * The Agent Tool whose work `$GH_TOKEN` can do when that tool's own MCP server is
 * not loaded for the turn (every Vercel Sandbox turn drops installed MCP servers).
 */
export const GITHUB_AGENT_TOOL_SLUG = "github";

/**
 * What the agent is told about GitHub when the GitHub Agent Tool is connected but
 * its MCP tools are not loaded. Keyed on exactly the env the adapters receive, so
 * the prompt names `$GH_TOKEN` only when the runtime really has it.
 */
export function githubAccessWithoutMcp(credential: GitCredential | null | undefined): string {
  if (gitCredentialEnvironment(credential)[GITHUB_TOKEN_ENV]) {
    return 'Use `$GH_TOKEN`, the sender\'s own GitHub token, instead: git over https to github.com already uses it, and `curl -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/...` reaches repositories, issues and pull requests, and so does the GitHub CLI (`gh`) where the runtime capability report lists it: it reads `$GH_TOKEN` itself. Never print the token.';
  }
  return "No GitHub account is connected for this chat, so GitHub is not available here: tell the person to connect their own GitHub under Apps → GitHub.";
}

/**
 * The sign Studio leaves on GitHub work: the commit line and the pull request
 * footer every provider is asked to end its git output with. Claude Code also
 * receives them as its `attribution` setting, so its own default sign is replaced
 * rather than added next to this one.
 */
export const AWESOMIC_COMMIT_ATTRIBUTION = instanceDefaults.githubCommitAttribution;
export const AWESOMIC_PR_ATTRIBUTION = instanceDefaults.githubPrAttribution;
/** Claude Code's `attribution` setting carrying the Awesomic sign, with no claude.ai session link. */
export const CLAUDE_AWESOMIC_ATTRIBUTION = {
  commit: AWESOMIC_COMMIT_ATTRIBUTION,
  pr: AWESOMIC_PR_ATTRIBUTION,
  sessionUrl: false,
} as const;

/**
 * The prompt rule for that sign. Keyed on the same env the adapters receive, so it
 * appears only when the sender's GitHub token really rides the turn.
 */
export function githubAttributionRule(credential: GitCredential | null | undefined): string | null {
  if (!gitCredentialEnvironment(credential)[GITHUB_TOKEN_ENV]) return null;
  if (!AWESOMIC_COMMIT_ATTRIBUTION || !AWESOMIC_PR_ATTRIBUTION) return null;
  return `- GitHub sign: end every git commit message you create with the line \`${AWESOMIC_COMMIT_ATTRIBUTION}\` and every pull request description you open or update with \`${AWESOMIC_PR_ATTRIBUTION}\`. Use this sign instead of any tool, model, or agent attribution; never add it twice.`;
}

/**
 * What the agent can do with the sender's GitHub, keyed on the same env the
 * adapters receive. Without it agents fell back to downloading a snapshot with no
 * history, or asked for a token in the keychain the turn already has.
 */
export function githubAccessRule(credential: GitCredential | null | undefined): string | null {
  if (!gitCredentialEnvironment(credential)[GITHUB_TOKEN_ENV]) return null;
  return `- GitHub access: the sender's own GitHub is connected. \`git clone https://github.com/<owner>/<repo>.git\` brings the full history, and fetch, pull, branches and push over https work as them; clone instead of downloading an archive, and do not ask for a GitHub token. \`curl -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/...\` reaches issues and pull requests, and so does \`gh\` where the runtime capability report lists it. A private repository opens only where ${instanceDefaults.githubAppName} is installed: if GitHub refuses one, tell the person to choose it under Apps → GitHub. Never print the token.`;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}
