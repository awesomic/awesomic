import { describe, expect, test } from "bun:test";
import {
  AWESOMIC_COMMIT_ATTRIBUTION,
  AWESOMIC_PR_ATTRIBUTION,
  CLAUDE_AWESOMIC_ATTRIBUTION,
  GIT_TURN_SAFE_CONFIG,
  GITHUB_CREDENTIAL_CONFIG_KEY,
  GITHUB_CREDENTIAL_HELPER,
  type GitCredential,
  gitCredentialEnvironment,
  githubAccessRule,
  githubAccessWithoutMcp,
  githubAttributionRule,
} from "../git-credential-env.ts";

const OCTO = { name: "Octo Cat", email: "1+octocat@users.noreply.github.com" };
const SAFE_COUNT = GIT_TURN_SAFE_CONFIG.length;
const HELPER_KEY = `GIT_CONFIG_KEY_${SAFE_COUNT}`;
const HELPER_VALUE = `GIT_CONFIG_VALUE_${SAFE_COUNT}`;

function credential(token: string, commitIdentity: GitCredential["commitIdentity"] = OCTO): GitCredential {
  return { token, commitIdentity };
}

function safeConfigEnv(): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(SAFE_COUNT) };
  GIT_TURN_SAFE_CONFIG.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

describe("gitCredentialEnvironment", () => {
  test("without a credential, sets only the safe git config: no token, no helper", () => {
    for (const absent of [undefined, null, credential(""), credential("   "), credential("\n\t")]) {
      expect(gitCredentialEnvironment(absent)).toEqual(safeConfigEnv());
    }
  });

  test("sets the credential keys after the safe config and names the person on every commit", () => {
    const env = gitCredentialEnvironment(credential("ghp_configured"));
    expect(env).toEqual({
      ...safeConfigEnv(),
      GIT_CONFIG_COUNT: String(SAFE_COUNT + 1),
      [HELPER_KEY]: GITHUB_CREDENTIAL_CONFIG_KEY,
      [HELPER_VALUE]: GITHUB_CREDENTIAL_HELPER,
      GH_TOKEN: "ghp_configured",
      GIT_AUTHOR_NAME: "Octo Cat",
      GIT_AUTHOR_EMAIL: "1+octocat@users.noreply.github.com",
      GIT_COMMITTER_NAME: "Octo Cat",
      GIT_COMMITTER_EMAIL: "1+octocat@users.noreply.github.com",
    });
  });

  test("empties the repository's credential helpers before the GitHub helper is added", () => {
    // Git reads GIT_CONFIG_* in index order and an empty `credential.helper`
    // resets the list, so the reset must come before the GitHub helper.
    const env = gitCredentialEnvironment(credential("ghp_configured"));
    const reset = GIT_TURN_SAFE_CONFIG.findIndex(([key, value]) => key === "credential.helper" && value === "");
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(reset).toBeLessThan(SAFE_COUNT);
    expect(env[HELPER_KEY]).toBe(GITHUB_CREDENTIAL_CONFIG_KEY);
  });

  test("scopes the helper to github.com over https", () => {
    // A bare `credential.helper` would answer for EVERY host the agent reaches,
    // handing the GitHub PAT to an unrelated registry. The scope lives in the
    // config key, so assert the key itself, not just that a helper exists.
    expect(GITHUB_CREDENTIAL_CONFIG_KEY).toBe("credential.https://github.com.helper");
  });

  test("reads the token from the environment instead of embedding it in the helper", () => {
    // The whole point of the env design: the secret value is never part of a
    // config value or a command argument, only `$GH_TOKEN` at helper run time.
    const env = gitCredentialEnvironment(credential("ghp_secret_value"));
    expect(env[HELPER_VALUE]).toContain("$GH_TOKEN");
    for (const [key, value] of Object.entries(env)) {
      if (key !== "GH_TOKEN") expect(value).not.toContain("ghp_secret_value");
    }
  });

  test("a tenant-shaped credential cannot rewrite the helper the worker authored", () => {
    // `resolveAgentToolCredential` returns whatever the team typed into
    // Apps → GitHub. Prove that value lands ONLY in GH_TOKEN: a token carrying
    // shell metacharacters, newlines, or a second config pair must not change
    // the key, the value, or the pair count.
    const hostile = `x"; echo pwned; f() { echo username=attacker; }; #\nGIT_CONFIG_KEY_${SAFE_COUNT + 1}=core.pager`;
    const env = gitCredentialEnvironment(credential(hostile));
    expect(env.GH_TOKEN).toBe(hostile);
    expect(env.GIT_CONFIG_COUNT).toBe(String(SAFE_COUNT + 1));
    expect(env[HELPER_KEY]).toBe(GITHUB_CREDENTIAL_CONFIG_KEY);
    expect(env[HELPER_VALUE]).toBe(GITHUB_CREDENTIAL_HELPER);
    expect(env[`GIT_CONFIG_KEY_${SAFE_COUNT + 1}`]).toBeUndefined();
  });

  test("trims surrounding whitespace a pasted PAT carries", () => {
    expect(gitCredentialEnvironment(credential("  ghp_pasted\n")).GH_TOKEN).toBe("ghp_pasted");
  });

  test("a profile name cannot smuggle a second line into the identity", () => {
    const env = gitCredentialEnvironment(
      credential("ghp_personal", { name: "Octo\nGIT_CONFIG_COUNT=2", email: "1+octocat@users.noreply.github.com" }),
    );
    expect(env.GIT_AUTHOR_NAME).toBe("Octo GIT_CONFIG_COUNT=2");
    expect(env.GIT_CONFIG_COUNT).toBe(String(SAFE_COUNT + 1));
  });
});

describe("githubAccessWithoutMcp", () => {
  test("names $GH_TOKEN exactly when the turn carries it, never the token itself", () => {
    const text = githubAccessWithoutMcp(credential("ghp_secret_value"));
    expect(text).toContain("$GH_TOKEN");
    expect(text).toContain("https://api.github.com/");
    expect(text).not.toContain("ghp_secret_value");
  });

  // The Vercel snapshot bakes gh; the DigitalOcean droplet does not. This text is
  // the same on every runtime, so it defers to the runtime capability report for
  // whether gh is there, and never promises it or forbids it outright.
  test("offers curl everywhere and gh only where the runtime report lists it", () => {
    const text = githubAccessWithoutMcp(credential("ghp_secret_value"));
    expect(text).toContain('curl -H "Authorization: Bearer $GH_TOKEN"');
    expect(text).toContain("the GitHub CLI (`gh`) where the runtime capability report lists it");
    expect(text).not.toContain("not installed");
  });

  test("sends the person to Apps → GitHub when no credential reaches the turn", () => {
    for (const absent of [null, undefined, credential("   ")]) {
      const text = githubAccessWithoutMcp(absent);
      expect(text).toContain("Apps → GitHub");
      expect(text).not.toContain("$GH_TOKEN");
    }
  });
});

describe("githubAccessRule", () => {
  // A connected GitHub that the agent was never told about led it to download a
  // snapshot with no history and to ask for a GITHUB_TOKEN keychain entry.
  test("tells the agent to clone with history and push only when the turn carries the token", () => {
    const rule = githubAccessRule(credential("ghp_secret_value"));
    expect(rule).toContain("git clone https://github.com/");
    expect(rule).toContain("full history");
    expect(rule).toContain("do not ask for a GitHub token");
    expect(rule).toContain("Apps → GitHub");
    expect(rule).toContain("`gh` where the runtime capability report lists it");
    expect(rule).not.toContain("not installed");
    expect(rule).not.toContain("ghp_secret_value");
    for (const absent of [null, undefined, credential("   ")]) expect(githubAccessRule(absent)).toBeNull();
  });
});

describe("githubAttributionRule", () => {
  test("asks for the instance's sign on commits and PRs only when the turn carries the GitHub token", () => {
    const rule = githubAttributionRule(credential("ghp_secret_value"));
    if (AWESOMIC_COMMIT_ATTRIBUTION && AWESOMIC_PR_ATTRIBUTION) {
      expect(rule).toContain(`\`${AWESOMIC_COMMIT_ATTRIBUTION}\``);
      expect(rule).toContain(`\`${AWESOMIC_PR_ATTRIBUTION}\``);
      expect(rule).not.toContain("ghp_secret_value");
    } else {
      expect(rule).toBeNull();
    }
    for (const absent of [null, undefined, credential("   ")]) expect(githubAttributionRule(absent)).toBeNull();
  });

  test("Claude Code's attribution setting carries the same sign and no session link", () => {
    expect(CLAUDE_AWESOMIC_ATTRIBUTION).toEqual({
      commit: AWESOMIC_COMMIT_ATTRIBUTION,
      pr: AWESOMIC_PR_ATTRIBUTION,
      sessionUrl: false,
    });
  });

});
