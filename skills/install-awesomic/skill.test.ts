// The install skill names flags, settings, error codes, log lines and doc sections that live
// elsewhere; a rename there must fail here instead of silently sending an agent the wrong way.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const skill = read("skills/install-awesomic/SKILL.md");
const help = Bun.spawnSync(["bash", join(repo, "awesomic"), "--help"]).stdout.toString();
const envExample = read("worker-engine/.env.example");
const docs = read("docs/self-hosting.md");

function sourceFiles(dir: string): string[] {
  return readdirSync(join(repo, dir), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts") && !path.includes("__tests__") && !path.endsWith(".test.ts"))
    .map((path) => join(dir, path));
}
const workerSource = sourceFiles("worker-engine/src")
  .map((path) => read(path))
  .join("\n");

describe("skills/install-awesomic/SKILL.md", () => {
  test("is a discoverable skill of at most 150 lines", () => {
    expect(skill.startsWith("---\nname: install-awesomic\n")).toBe(true);
    expect(skill.split("\n").length).toBeLessThanOrEqual(150);
  });

  test("ships only at skills/, with no .claude/skills copy in the export or a public clone", () => {
    const copies = ["oss/public/.claude/skills/install-awesomic", ".claude/skills/install-awesomic"];
    expect(copies.filter((path) => existsSync(join(repo, path)))).toEqual([]);
  });

  test("every flag it names exists: ./awesomic --help, or the password-reset CLI", () => {
    const flags = new Set(skill.match(/--[a-z][a-z-]+/g));
    const createAdmin = read("worker-engine/scripts/create-admin.ts");
    expect([...flags]).toContain("--owner-password-stdin");
    expect([...flags]).toContain("--reset-password");
    for (const flag of flags) {
      expect(flag === "--reset-password" ? createAdmin.includes(`"${flag}"`) : help.includes(flag)).toBe(true);
    }
  });

  test("every setting it names is in worker-engine/.env.example", () => {
    // AWESOMIC_SETUP_URL= and AWESOMIC_SIGNIN_URL= are lines the CLI prints, not settings; the two
    // host ports are Compose settings that live in the .env next to docker-compose.selfhost.yml.
    const composePorts = ["AWESOMIC_HTTP_PORT", "AWESOMIC_HTTPS_PORT"];
    for (const name of composePorts) expect(read("docker-compose.selfhost.yml")).toContain(`\${${name}:-`);
    const settings = new Set(
      skill
        .match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+(?==)/g)
        ?.filter(
          (name) => !["AWESOMIC_SETUP_URL", "AWESOMIC_SIGNIN_URL"].includes(name) && !composePorts.includes(name),
        ),
    );
    for (const name of ["PUBLIC_APP_URL", "APP_HOST", "SITES_BASE_DOMAIN", "INTERNAL_ADMISSION_MODE"]) {
      expect(skill).toContain(name);
      settings.add(name);
    }
    // APP_HOST and SITES_BASE_DOMAIN ship commented out (an empty value crashes Caddy).
    for (const name of settings) expect(envExample).toMatch(new RegExp(`^(# )?${name}=`, "m"));
  });

  test("every error code it names is one the worker returns", () => {
    const codes = [
      "INSTALL_REQUIRED",
      "SETUP_CODE_INVALID",
      "SIGNIN_CODE_INVALID",
      "INSTALL_DONE",
      "EMAIL_NOT_CONFIGURED",
    ];
    for (const code of codes) {
      expect(skill).toContain(`\`${code}\``);
      expect(workerSource).toContain(`"${code}"`);
    }
  });

  test("the lines it tells the agent to look for are the ones the stack prints", () => {
    expect(workerSource).toContain("host chat isolation: PASS");
    expect(workerSource).toContain("host chat isolation failed");
    expect(read("docker-compose.selfhost.yml")).toContain("REDIS_PASSWORD is empty");
    expect(read("awesomic")).toContain("AWESOMIC_SETUP_URL=");
    expect(read("Caddyfile.selfhost")).toContain("# @outside not remote_ip");
    expect(workerSource).toContain("install_required:");
    expect(read("awesomic")).toContain("the install did not finish");
    expect(read("awesomic")).toContain("Automatic updates are off");
    expect(read("awesomic")).toContain('SETUP_CODE_PATH="/app/worker-engine/artifacts/install/setup-code"');
    expect(workerSource).toContain("PUBLIC_APP_URL must use HTTPS outside loopback");
    // The volume prefix awesomic_ and the container awesomic-worker-1 come from the project name.
    expect(read("docker-compose.selfhost.yml")).toMatch(/^name: awesomic$/m);
    expect(read("awesomic")).toContain('sh -c "cat $SETUP_CODE_PATH 2>/dev/null || true"');
    expect(read("awesomic")).toContain("AWESOMIC_SIGNIN_URL=");
    expect(skill).toContain("./awesomic open --no-open");
  });

  test("never sends the human to a file for model keys: they connect their AI in the app", () => {
    expect(skill).not.toMatch(/(ANTHROPIC|OPENAI|OPENROUTER)_API_KEY/);
    expect(skill).toContain("Settings → Models");
  });

  test("every docs/self-hosting.md section it points to exists", () => {
    const sections = new Set([...skill.matchAll(/docs\/self-hosting\.md § ([A-Za-z -]+[A-Za-z])/g)].map((m) => m[1]));
    expect(sections.size).toBeGreaterThan(0);
    for (const section of sections) expect(docs).toContain(`\n## ${section}\n`);
  });
});
