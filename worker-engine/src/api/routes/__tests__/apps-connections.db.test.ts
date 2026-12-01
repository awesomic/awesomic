import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getTestPool, getTestRedis, isDbReachable, isRedisReachable } from "@/__tests__/setup.ts";
import type { ConnectableApp } from "@/apps/app-auth-config.ts";
import {
  APP_ORIGIN,
  type AppsHarness,
  accountIdOfLink,
  createUser,
  locationOf,
  redisForRoutes,
  startAppsHarness,
  TestBrowser,
  type TestUser,
} from "./apps-connect-harness.ts";

const READY = (await isDbReachable()) && (await isRedisReachable());
const CONNECT_ORIGIN = "https://connect.example.test";

const suffix = Math.random().toString(36).slice(2, 8);
/** A key-based app (Beta in production; injected here so the key form path is exercised). */
const KEY_APP: ConnectableApp = {
  toolkit: `serpapi_${suffix}`,
  name: "SerpApi",
  logoUrl: "https://logos.composio.dev/api/serpapi",
  connectKind: "api_key",
  apiKeyScheme: "API_KEY",
};
const KEYLESS_SCHEME_APP: ConnectableApp = {
  toolkit: `brokenkey_${suffix}`,
  name: "Broken",
  logoUrl: "https://logos.composio.dev/api/broken",
  connectKind: "api_key",
};

interface ConnectionsBody {
  connections: Array<{ id: string; toolkit: string; status: string; enabled: boolean; account_label: string | null }>;
  unfinished: Array<{ toolkit: string; name: string }>;
}

describe.skipIf(!READY)("connect Verified apps", async () => {
  // Bun still runs a skipped describe's body to collect its tests; connect only when the services are up.
  if (!READY) return;
  const pool = await getTestPool();
  const redis = await redisForRoutes(getTestRedis());
  let harness: AppsHarness;
  const users: TestUser[] = [];
  const user = async (prefix?: string) => {
    const created = await createUser(pool, prefix);
    users.push(created);
    return created;
  };

  beforeAll(() => {
    harness = startAppsHarness(pool, redis, [KEY_APP, KEYLESS_SCHEME_APP]);
  });
  afterAll(async () => {
    harness.stop();
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [users.map((u) => u.id)]);
  });

  async function connections(person: TestUser): Promise<ConnectionsBody> {
    const response = await harness.api(person, "/apps/connections");
    expect(response.status).toBe(200);
    return (await response.json()) as ConnectionsBody;
  }

  async function rows(person: TestUser) {
    const result = await pool.query<{ toolkit: string; status: string; last_error_code: string | null }>(
      "SELECT toolkit, status, last_error_code FROM user_app_connections WHERE user_id = $1 ORDER BY toolkit, created_at",
      [person.id],
    );
    return result.rows;
  }

  test("I connect Gmail, Slack and a key-based app in one go and land on the connected page", async () => {
    const roman = await user("roman");
    const { response, body } = await harness.startConnect(roman, ["gmail", "slack", KEY_APP.toolkit], "/apps");
    expect(response.status).toBe(201);
    expect(body.open_externally).toBe(false);
    const firstUrl = String(body.first_url);
    expect(firstUrl.startsWith(`${APP_ORIGIN}/api/apps/connections/go?handoff=`)).toBe(true);

    // Before Continue the browser names the Awesomic account the apps go to, in full.
    const browser = new TestBrowser(harness, roman.token);
    const page = await browser.open(firstUrl);
    expect(page.status).toBe(200);
    expect(browser.lastPage).toContain(roman.email);
    expect(browser.hasConnectCookie()).toBe(true);

    const gmailLink = locationOf(await browser.open(`${APP_ORIGIN}/api/apps/connections/go?go=1`));
    expect(gmailLink.startsWith(harness.fake.url)).toBe(true);
    const slackLink = locationOf(await browser.decide(gmailLink, "allow"));
    const keyLink = locationOf(await browser.decide(slackLink, "allow"));

    // The key-based app shows Composio's key form; an empty key is refused there.
    const noKey = await browser.decide(keyLink, "allow", "");
    expect(noKey.status).toBe(200);
    const final = locationOf(await browser.decide(keyLink, "allow", "sk-test-not-a-real-key"));
    expect(final).toBe(`${APP_ORIGIN}/apps/connected?done=gmail,slack,${KEY_APP.toolkit}&failed=&return_to=%2Fapps`);
    expect(browser.hasConnectCookie()).toBe(false);

    const listed = await connections(roman);
    expect(listed.unfinished).toEqual([]);
    expect(listed.connections.map((c) => [c.toolkit, c.status, c.enabled]).sort()).toEqual(
      [
        ["gmail", "active", true],
        ["slack", "active", true],
        [KEY_APP.toolkit, "active", true],
      ].sort(),
    );
    expect(listed.connections.find((c) => c.toolkit === "gmail")?.account_label).toBe("qa+gmail@example.test");
    // Composio only ever saw our opaque per-person id, never the email.
    const composioUsers = new Set([...harness.fake.state.accounts.values()].map((a) => a.user_id));
    expect(composioUsers.has(`studio_user_${roman.id}`)).toBe(true);
    expect([...composioUsers].some((id) => id.includes("@"))).toBe(false);

    // The handoff link was single use.
    const replay = await new TestBrowser(harness, roman.token).open(firstUrl);
    expect(replay.status).toBe(410);
  });

  test("cancelling one app in the middle skips it and still connects the rest", async () => {
    const ana = await user("ana");
    const { body } = await harness.startConnect(ana, ["gmail", "slack", "notion"]);
    const browser = new TestBrowser(harness, ana.token);
    const gmailLink = await browser.openHandoffAndContinue(String(body.first_url));
    const slackLink = locationOf(await browser.decide(gmailLink, "allow"));
    const notionLink = locationOf(await browser.decide(slackLink, "cancel"));
    const final = locationOf(await browser.decide(notionLink, "allow"));
    expect(final).toBe(`${APP_ORIGIN}/apps/connected?done=gmail,notion&failed=slack&return_to=%2Fapps`);
    expect(await rows(ana)).toEqual([
      { toolkit: "gmail", status: "active", last_error_code: null },
      { toolkit: "notion", status: "active", last_error_code: null },
      { toolkit: "slack", status: "failed", last_error_code: "cancelled" },
    ]);
  });

  test("leaving mid-chain shows the unfinished app next time; restarting supersedes it", async () => {
    const lea = await user("lea");
    const { body } = await harness.startConnect(lea, ["gmail", "slack"]);
    const browser = new TestBrowser(harness, lea.token);
    const gmailLink = await browser.openHandoffAndContinue(String(body.first_url));
    await browser.decide(gmailLink, "allow"); // then the person closes the tab on Slack's page
    const listed = await connections(lea);
    expect(listed.unfinished).toEqual([{ toolkit: "slack", name: "Slack" }]);

    await harness.startConnect(lea, ["slack"]);
    const slackRows = (await rows(lea)).filter((r) => r.toolkit === "slack");
    expect(slackRows.map((r) => r.status).sort()).toEqual(["failed", "pending"]);
    expect(slackRows.find((r) => r.status === "failed")?.last_error_code).toBe("superseded");
  });

  describe("account-linking attacks", () => {
    test("a link the starter forwards cannot attach someone else's account from their browser", async () => {
      const attacker = await user("attacker");
      const victim = await user("victim");
      const { body } = await harness.startConnect(attacker, ["gmail"]);
      const attackerBrowser = new TestBrowser(harness, attacker.token);
      const composioLink = await attackerBrowser.openHandoffAndContinue(String(body.first_url));
      const accountId = accountIdOfLink(harness, composioLink);

      // The victim, signed in to Studio as themselves, signs in to Google on the forwarded link.
      const victimBrowser = new TestBrowser(harness, victim.token);
      const result = locationOf(await victimBrowser.decide(composioLink, "allow"));
      expect(result).toBe(`${APP_ORIGIN}/apps/connected?failed=gmail&reason=mismatch`);
      expect(await rows(attacker)).toEqual([
        { toolkit: "gmail", status: "failed", last_error_code: "browser_mismatch" },
      ]);
      expect(await rows(victim)).toEqual([]);
      // The account Composio created under the attacker's id is removed there too.
      expect(harness.fake.state.deleted).toContain(accountId);
      expect(harness.fake.state.accounts.has(accountId)).toBe(false);
      // And the attacker's own browser cannot pick the chain back up.
      const retry = await attackerBrowser.open(`${APP_ORIGIN}/api/apps/connections/go?go=1`);
      expect(retry.status).toBe(410);
    });

    test("a browser with neither the chain's cookie nor a session is refused", async () => {
      const starter = await user("starter");
      const { body } = await harness.startConnect(starter, ["gmail"]);
      const composioLink = await new TestBrowser(harness, starter.token).openHandoffAndContinue(String(body.first_url));
      const stranger = new TestBrowser(harness);
      expect(locationOf(await stranger.decide(composioLink, "allow"))).toContain("reason=mismatch");
      expect((await connections(starter)).connections).toEqual([]);
    });

    test("a handoff opened in a browser signed in to another account is refused before any sign-in", async () => {
      const starter = await user("starter");
      const other = await user("other");
      const { body } = await harness.startConnect(starter, ["gmail"]);
      const otherBrowser = new TestBrowser(harness, other.token);
      const page = await otherBrowser.open(String(body.first_url));
      expect(page.status).toBe(403);
      expect(otherBrowser.lastPage).toContain("different Awesomic account");
      expect(otherBrowser.hasConnectCookie()).toBe(false);
      expect(await rows(starter)).toEqual([{ toolkit: "gmail", status: "failed", last_error_code: "other_account" }]);
    });

    test("a handoff forwarded to a signed-out browser is refused before any sign-in", async () => {
      const attacker = await user("attacker");
      const { body } = await harness.startConnect(attacker, ["gmail"]);
      expect(body.open_externally).toBe(false);
      // The victim is not signed in to Studio; they must never reach a Google sign-in for this chain.
      const victimBrowser = new TestBrowser(harness);
      const page = await victimBrowser.open(String(body.first_url));
      expect(page.status).toBe(403);
      expect(victimBrowser.lastPage).toContain("Sign in to connect apps");
      expect(victimBrowser.hasConnectCookie()).toBe(false);
      expect(await rows(attacker)).toEqual([{ toolkit: "gmail", status: "failed", last_error_code: "signed_out" }]);
      const attackerId = `studio_user_${attacker.id}`;
      expect([...harness.fake.state.accounts.values()].some((a) => a.user_id === attackerId)).toBe(false);
    });

    test("in a same-browser chain the cookie alone cannot press Continue or finish a sign-in", async () => {
      const starter = await user("starter");
      const continued = await harness.startConnect(starter, ["gmail"]);
      const leaving = new TestBrowser(harness, starter.token);
      expect((await leaving.open(String(continued.body.first_url))).status).toBe(200);
      leaving.signOut();
      expect((await leaving.open(`${APP_ORIGIN}/api/apps/connections/go?go=1`)).status).toBe(403);

      const finishing = await harness.startConnect(starter, ["slack"]);
      const browser = new TestBrowser(harness, starter.token);
      const composioLink = await browser.openHandoffAndContinue(String(finishing.body.first_url));
      const accountId = accountIdOfLink(harness, composioLink);
      browser.signOut();
      expect(browser.hasConnectCookie()).toBe(true);
      expect(locationOf(await browser.decide(composioLink, "allow"))).toContain("reason=mismatch");
      expect((await connections(starter)).connections).toEqual([]);
      expect(harness.fake.state.deleted).toContain(accountId);
    });

    test("a chain handed to the system browser completes there on the chain cookie alone", async () => {
      const external = startAppsHarness(pool, redis, [], { connectOrigin: CONNECT_ORIGIN });
      try {
        const phone = await user("phone");
        const { body } = await external.startConnect(phone, ["gmail"]);
        expect(body.open_externally).toBe(true);
        expect(String(body.confirm_code)).toMatch(/^\d{6}$/);
        const systemBrowser = new TestBrowser(external);
        expect((await systemBrowser.open(String(body.first_url))).status).toBe(200);
        expect(systemBrowser.lastPage).toContain(phone.email);
        const link = locationOf(await systemBrowser.enterCode(CONNECT_ORIGIN, String(body.confirm_code)));
        expect(locationOf(await systemBrowser.decide(link, "allow"))).toBe(
          "https://connect.example.test/apps/connected?done=gmail&failed=&return_to=%2Fapps",
        );
      } finally {
        external.stop();
      }
    });

    describe("a chain handed to the system browser", () => {
      let external: AppsHarness;
      beforeAll(() => {
        external = startAppsHarness(pool, redis, [], { connectOrigin: CONNECT_ORIGIN });
      });
      afterAll(() => external.stop());
      const accountsOf = (person: TestUser) =>
        [...external.fake.state.accounts.values()].filter((a) => a.user_id === `studio_user_${person.id}`);

      test("an attacker's link opened in someone else's browser stops at the code and never reaches a sign-in", async () => {
        const attacker = await user("attacker");
        // The attacker's own server calls start; whatever Origin it claims, the chain is handed off.
        const { body } = await external.startConnect(attacker, ["gmail"]);
        expect(body.open_externally).toBe(true);
        const victim = new TestBrowser(external);
        const page = await victim.open(String(body.first_url));
        expect(page.status).toBe(200);
        expect(victim.lastPage).toContain("Enter the 6-digit code shown in the Awesomic app");
        // The account is named in full, so a look-alike address cannot pass as the victim's.
        expect(victim.lastPage).toContain(attacker.email);
        // Pressing on without the code shows the code page again, never a Composio link.
        const pressed = await victim.open(`${CONNECT_ORIGIN}/api/apps/connections/go?go=1`);
        expect(pressed.status).toBe(200);
        expect(pressed.headers.get("location")).toBeNull();
        expect(accountsOf(attacker)).toEqual([]);
      });

      test("a code posted from another site is refused before it is checked", async () => {
        const phone = await user("phone");
        const { body } = await external.startConnect(phone, ["gmail"]);
        const browser = new TestBrowser(external);
        await browser.open(String(body.first_url));
        const crossSite = await browser.enterCode(CONNECT_ORIGIN, String(body.confirm_code), { site: "cross-site" });
        expect(crossSite.status).toBe(410);
        expect(accountsOf(phone)).toEqual([]);
      });

      test("five wrong codes close the chain", async () => {
        const phone = await user("phone");
        const { body } = await external.startConnect(phone, ["gmail"]);
        const right = String(body.confirm_code);
        const wrong = right === "000000" ? "111111" : "000000";
        const browser = new TestBrowser(external);
        await browser.open(String(body.first_url));
        for (let attempt = 1; attempt <= 4; attempt++) {
          expect((await browser.enterCode(CONNECT_ORIGIN, wrong)).status).toBe(400);
        }
        expect((await browser.enterCode(CONNECT_ORIGIN, wrong)).status).toBe(403);
        expect(browser.lastPage).toContain("Too many wrong codes");
        // Even the right code no longer opens it.
        expect((await browser.enterCode(CONNECT_ORIGIN, right)).status).toBe(410);
        expect(await rows(phone)).toEqual([{ toolkit: "gmail", status: "failed", last_error_code: "code_mismatch" }]);
        expect(accountsOf(phone)).toEqual([]);
      });

      test("the starter's own session in the system browser needs no code", async () => {
        const desk = await user("desk");
        const { body } = await external.startConnect(desk, ["gmail"]);
        const browser = new TestBrowser(external, desk.token, "__Host-somic_session");
        const link = await browser.openHandoffAndContinue(String(body.first_url));
        expect(locationOf(await browser.decide(link, "allow"))).toContain("done=gmail");
      });

      test("a chain that stays in its own browser gets no code", async () => {
        const web = await user("web");
        const { body } = await harness.startConnect(web, ["gmail"]);
        expect(body.open_externally).toBe(false);
        expect(body.confirm_code).toBeNull();
      });
    });

    test("pressing Continue again reuses the one outstanding link instead of minting accounts", async () => {
      const person = await user("replay");
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      const first = await browser.openHandoffAndContinue(String(body.first_url));
      const accountsOf = () =>
        [...harness.fake.state.accounts.values()].filter((a) => a.user_id === `studio_user_${person.id}`);
      expect(accountsOf()).toHaveLength(1);
      for (let replay = 0; replay < 5; replay++) {
        expect(locationOf(await browser.open(`${APP_ORIGIN}/api/apps/connections/go?go=1`))).toBe(first);
      }
      expect(accountsOf()).toHaveLength(1);
      // The reused link still finishes the chain.
      expect(locationOf(await browser.decide(first, "allow"))).toContain("done=gmail");
    });

    test("two Continue presses at once issue one link, not two", async () => {
      const person = await user("double");
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      expect((await browser.open(String(body.first_url))).status).toBe(200);
      const go = `${APP_ORIGIN}/api/apps/connections/go?go=1`;
      const [a, b] = await Promise.all([browser.open(go), browser.open(go)]);
      const accountsOf = () =>
        [...harness.fake.state.accounts.values()].filter((acc) => acc.user_id === `studio_user_${person.id}`);
      expect(accountsOf()).toHaveLength(1);
      expect(locationOf(a)).toBe(locationOf(b));
    });

    test("Continue is rate-limited per chain", async () => {
      const person = await user("flood");
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      await browser.openHandoffAndContinue(String(body.first_url));
      const statuses: number[] = [];
      for (let visit = 0; visit < 31; visit++) {
        statuses.push((await browser.open(`${APP_ORIGIN}/api/apps/connections/go?go=1`)).status);
      }
      expect(statuses.slice(0, 29).every((status) => status === 302)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
    });

    test("the starter's own signed-in browser completes even without the chain cookie", async () => {
      const desk = await user("desk");
      const { body } = await harness.startConnect(desk, ["gmail"]);
      const composioLink = await new TestBrowser(harness, desk.token).openHandoffAndContinue(String(body.first_url));
      const signedIn = new TestBrowser(harness, desk.token);
      expect(locationOf(await signedIn.decide(composioLink, "allow"))).toContain("done=gmail");
    });

    test("an account Composio reports under another user id is refused and removed", async () => {
      const victim = await user("victim");
      const { body } = await harness.startConnect(victim, ["gmail"]);
      const browser = new TestBrowser(harness, victim.token);
      const composioLink = await browser.openHandoffAndContinue(String(body.first_url));
      const accountId = accountIdOfLink(harness, composioLink);
      harness.fake.tamperAccount(accountId, { user_id: "studio_user_00000000-0000-4000-8000-000000000000" });
      expect(locationOf(await browser.decide(composioLink, "allow"))).toContain("reason=mismatch");
      expect(await rows(victim)).toEqual([
        { toolkit: "gmail", status: "failed", last_error_code: "identity_mismatch" },
      ]);
      expect(harness.fake.state.deleted).toContain(accountId);
    });

    test("a callback naming a different account than the one issued is refused", async () => {
      const person = await user("person");
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      const composioLink = await browser.openHandoffAndContinue(String(body.first_url));
      const hosted = await browser.open(composioLink, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "action=allow",
      });
      const callback = new URL(locationOf(hosted));
      callback.searchParams.set("connected_account_id", "ca_someone_elses");
      expect(locationOf(await browser.open(callback.toString()))).toContain("reason=mismatch");
      expect(await rows(person)).toEqual([{ toolkit: "gmail", status: "failed", last_error_code: "account_mismatch" }]);
    });

    test("a replayed callback finds its state consumed", async () => {
      const person = await user("person");
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      const composioLink = await browser.openHandoffAndContinue(String(body.first_url));
      const hosted = await browser.open(composioLink, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "action=allow",
      });
      const callbackUrl = locationOf(hosted);
      expect(locationOf(await browser.open(callbackUrl))).toContain("done=gmail");
      expect(locationOf(await browser.open(callbackUrl))).toBe("/apps/connected?reason=expired");
    });
  });

  test("reconnecting an app replaces the old connection and removes the old account at Composio", async () => {
    const person = await user("re");
    const connectGmail = async () => {
      const { body } = await harness.startConnect(person, ["gmail"]);
      const browser = new TestBrowser(harness, person.token);
      const link = await browser.openHandoffAndContinue(String(body.first_url));
      const accountId = accountIdOfLink(harness, link);
      await browser.decide(link, "allow");
      return accountId;
    };
    const first = await connectGmail();
    const second = await connectGmail();
    const listed = await connections(person);
    expect(listed.connections.filter((c) => c.toolkit === "gmail")).toHaveLength(1);
    expect(harness.fake.state.revoked).toContain(first);
    expect(harness.fake.state.deleted).toContain(first);
    expect(harness.fake.state.accounts.get(second)?.status).toBe("ACTIVE");
  });

  test("pause keeps the connection but turns it off; only the owner can pause or disconnect", async () => {
    const owner = await user("owner");
    const other = await user("other");
    const { body } = await harness.startConnect(owner, ["notion"]);
    const browser = new TestBrowser(harness, owner.token);
    await browser.decide(await browser.openHandoffAndContinue(String(body.first_url)), "allow");
    const [connection] = (await connections(owner)).connections;
    if (!connection) throw new Error("no connection");

    const paused = await harness.api(owner, `/apps/connections/${connection.id}`, {
      method: "PATCH",
      body: { enabled: false },
    });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { enabled: boolean; status: string }).enabled).toBe(false);
    expect((await connections(owner)).connections[0]?.status).toBe("active");

    const strangerPatch = await harness.api(other, `/apps/connections/${connection.id}`, {
      method: "PATCH",
      body: { enabled: true },
    });
    expect(strangerPatch.status).toBe(404);
    const strangerDelete = await harness.api(other, `/apps/connections/${connection.id}`, { method: "DELETE" });
    expect(strangerDelete.status).toBe(404);
    expect((await connections(owner)).connections[0]?.enabled).toBe(false);
    const badBody = await harness.api(owner, `/apps/connections/${connection.id}`, {
      method: "PATCH",
      body: { enabled: "no" },
    });
    expect(badBody.status).toBe(400);
  });

  test("disconnect revokes and deletes the account at Composio, then hides it", async () => {
    const person = await user("bye");
    const { body } = await harness.startConnect(person, ["slack"]);
    const browser = new TestBrowser(harness, person.token);
    const link = await browser.openHandoffAndContinue(String(body.first_url));
    const accountId = accountIdOfLink(harness, link);
    await browser.decide(link, "allow");
    const [connection] = (await connections(person)).connections;
    const response = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
    expect(response.status).toBe(204);
    expect(harness.fake.state.revoked).toContain(accountId);
    expect(harness.fake.state.deleted).toContain(accountId);
    expect((await connections(person)).connections).toEqual([]);
    expect(await rows(person)).toEqual([{ toolkit: "slack", status: "revoked", last_error_code: null }]);
    const again = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);
  });

  test("disconnecting an expired sign-in Composio will not revoke still deletes it and hides it", async () => {
    const person = await user("expired");
    const { body } = await harness.startConnect(person, ["slack"]);
    const browser = new TestBrowser(harness, person.token);
    const link = await browser.openHandoffAndContinue(String(body.first_url));
    const accountId = accountIdOfLink(harness, link);
    await browser.decide(link, "allow");
    const [connection] = (await connections(person)).connections;
    // An older sign-in Composio now holds as expired: its revoke answers 409.
    harness.fake.tamperAccount(accountId, { status: "EXPIRED" });
    const response = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
    expect(response.status).toBe(204);
    expect(harness.fake.state.revoked).not.toContain(accountId);
    expect(harness.fake.state.deleted).toContain(accountId);
    expect((await connections(person)).connections).toEqual([]);
    expect(await rows(person)).toEqual([{ toolkit: "slack", status: "revoked", last_error_code: null }]);
  });

  test("disconnecting an app Composio has no revoke for still deletes it and hides it", async () => {
    const person = await user("no-revoke");
    const { body } = await harness.startConnect(person, ["slack"]);
    const browser = new TestBrowser(harness, person.token);
    const link = await browser.openHandoffAndContinue(String(body.first_url));
    const accountId = accountIdOfLink(harness, link);
    await browser.decide(link, "allow");
    const [connection] = (await connections(person)).connections;
    // A toolkit with no upstream revoke (ClickUp): Composio answers its revoke with 400.
    harness.fake.state.accountRemovalFailure = { step: "revoke", status: 400 };
    try {
      const response = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
      expect(response.status).toBe(204);
    } finally {
      harness.fake.state.accountRemovalFailure = null;
    }
    expect(harness.fake.state.deleted).toContain(accountId);
    expect((await connections(person)).connections).toEqual([]);
    expect(await rows(person)).toEqual([{ toolkit: "slack", status: "revoked", last_error_code: null }]);
  });

  test("a Composio outage on disconnect shows an error and keeps the connection", async () => {
    const person = await user("outage");
    const { body } = await harness.startConnect(person, ["slack"]);
    const browser = new TestBrowser(harness, person.token);
    const link = await browser.openHandoffAndContinue(String(body.first_url));
    const accountId = accountIdOfLink(harness, link);
    await browser.decide(link, "allow");
    const [connection] = (await connections(person)).connections;
    try {
      for (const step of ["revoke", "delete"] as const) {
        harness.fake.state.accountRemovalFailure = { step, status: 503 };
        const response = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
        expect(response.status).toBe(502);
        expect((await connections(person)).connections.map((c) => [c.id, c.status])).toEqual([
          [String(connection?.id), "active"],
        ]);
      }
    } finally {
      harness.fake.state.accountRemovalFailure = null;
    }
    expect(harness.fake.state.deleted).not.toContain(accountId);
    const retry = await harness.api(person, `/apps/connections/${connection?.id}`, { method: "DELETE" });
    expect(retry.status).toBe(204);
    expect(await rows(person)).toEqual([{ toolkit: "slack", status: "revoked", last_error_code: null }]);
  });

  test("start refuses what it cannot connect, with the contract's error codes", async () => {
    const person = await user("val");
    const expectError = async (toolkits: unknown, returnTo: unknown, error: string) => {
      const response = await harness.api(person, "/apps/connections/start", {
        method: "POST",
        body: { toolkits, return_to: returnTo },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    };
    const eleven = ["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs", "slack", "notion"];
    await expectError([...eleven, "hubspot", "linkedin", "facebook", "instagram"], "/apps", "too_many");
    await expectError(["no_such_app"], "/apps", "unknown_toolkit");
    // A coming-soon app is in the catalog but can't be connected yet.
    await expectError(["twitter"], "/apps", "not_connectable");
    await expectError(["gmail", "gmail"], "/apps", "unknown_toolkit");
    await expectError([], "/apps", "unknown_toolkit");
    await expectError([KEYLESS_SCHEME_APP.toolkit], "/apps", "not_connectable");
    for (const bad of ["//evil.example", "https://evil.example/apps", "/\\evil.example", "apps", ""]) {
      await expectError(["gmail"], bad, "bad_return_to");
    }
    expect(await rows(person)).toEqual([]);
  });

  test("a person can start at most 20 connect chains an hour", async () => {
    const person = await user("rate");
    for (let i = 0; i < 20; i++) {
      expect((await harness.startConnect(person, ["gmail"])).response.status).toBe(201);
    }
    const limited = await harness.startConnect(person, ["gmail"]);
    expect(limited.response.status).toBe(429);
    expect(limited.body).toEqual({ error: "rate_limited" });
    const other = await user("rate-other");
    expect((await harness.startConnect(other, ["gmail"])).response.status).toBe(201);
  });

  test("an expired chain ends on the connected page with reason=expired", async () => {
    const person = await user("late");
    const { body } = await harness.startConnect(person, ["gmail"]);
    const browser = new TestBrowser(harness, person.token);
    const link = await browser.openHandoffAndContinue(String(body.first_url));
    await redis.del(`apps:connect:queue:${body.queue_id}`);
    const result = locationOf(await browser.decide(link, "allow"));
    expect(result).toBe("/apps/connected?failed=gmail&reason=expired");
    expect((await connections(person)).connections).toEqual([]);
  });
});
