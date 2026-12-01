import type { PgPool } from "@/__tests__/setup.ts";
import type { BrowserCookie, BrowserService } from "@/browser/service-contract.ts";

export interface BrowserSeed {
  teamId: string;
  projectId: string;
  otherProjectId: string;
  ann: string;
  bob: string;
  cat: string;
  cleanup(): Promise<void>;
}

/** A team, two projects and three people, committed (the store opens its own transactions). */
export async function seedBrowserPeople(pool: PgPool): Promise<BrowserSeed> {
  const nonce = crypto.randomUUID();
  const teamId = (
    await pool.query<{ id: string }>("INSERT INTO teams (name, slug) VALUES ('browser', $1) RETURNING id", [
      `browser-${nonce}`,
    ])
  ).rows[0]?.id as string;
  const person = async (name: string) =>
    (
      await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, name, email_verified)
         VALUES ($1, 'test-only-password-hash', $2, TRUE) RETURNING id`,
        [`browser-${name.toLowerCase()}-${nonce}@example.test`, name],
      )
    ).rows[0]?.id as string;
  const project = async (slug: string) =>
    (
      await pool.query<{ id: string }>("INSERT INTO projects (team_id, name, slug) VALUES ($1, $2, $3) RETURNING id", [
        teamId,
        slug,
        `${slug}-${nonce}`,
      ])
    ).rows[0]?.id as string;
  const ann = await person("Ann");
  const bob = await person("Bob");
  const cat = await person("Cat");
  const projectId = await project("browser-project");
  const otherProjectId = await project("browser-other");
  return {
    teamId,
    projectId,
    otherProjectId,
    ann,
    bob,
    cat,
    async cleanup() {
      await pool.query("DELETE FROM browser_logins WHERE owner_user_id = ANY($1::uuid[])", [[ann, bob, cat]]);
      await pool.query("DELETE FROM projects WHERE team_id = $1", [teamId]);
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[ann, bob, cat]]);
      await pool.query("DELETE FROM teams WHERE id = $1", [teamId]);
    },
  };
}

export function fixtureCookie(name: string, domain: string, value = `fixture-${name}-value`): BrowserCookie {
  return { name, value, domain, path: "/", expires: -1, httpOnly: true, secure: true };
}

/** Records the cleanup calls a fake browser service receives. */
export function fakeCleanupService(options: { failStop?: boolean } = {}) {
  const calls: Array<{ op: "forgetSite" | "stopUserBrowser" | "pushSharedLogin"; input: Record<string, unknown> }> = [];
  const service: Pick<BrowserService, "forgetSite" | "stopUserBrowser" | "pushSharedLogin"> = {
    async forgetSite(input) {
      calls.push({ op: "forgetSite", input });
    },
    async pushSharedLogin(input) {
      calls.push({ op: "pushSharedLogin", input });
    },
    async stopUserBrowser(input) {
      calls.push({ op: "stopUserBrowser", input });
      if (options.failStop) throw new Error("vm unreachable");
    },
  };
  return { service, calls };
}
