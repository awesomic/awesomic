import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultCodexCliEntrypoint } from "@/integrations/codex-cli-command.ts";
import { mergeCodexConfig } from "../adapter.ts";
import { codexCliArgs, codexCliCustomProxyConfigArgs } from "../tool-config.ts";

const PROXY_TOKEN = "proxy-secret-token-1234";

describe("codexCliArgs — custom proxy", () => {
  test("emits exactly the model_providers.custom_proxy block with the /v1 base URL", () => {
    expect(codexCliCustomProxyConfigArgs("https://proxy.example.com")).toEqual([
      'model_provider="custom_proxy"',
      'model_providers.custom_proxy.name="Custom proxy"',
      'model_providers.custom_proxy.base_url="https://proxy.example.com/v1"',
      'model_providers.custom_proxy.wire_api="responses"',
      'model_providers.custom_proxy.env_key="OPENAI_API_KEY"',
      "model_providers.custom_proxy.request_max_retries=10",
      "model_providers.custom_proxy.stream_max_retries=10",
      "model_providers.custom_proxy.stream_idle_timeout_ms=300000",
    ]);
    expect(codexCliCustomProxyConfigArgs("https://proxy.example.com/v1")).toContain(
      'model_providers.custom_proxy.base_url="https://proxy.example.com/v1"',
    );
  });

  test("passes each block line as its own -c argument and never the Somic provider", () => {
    const args = codexCliArgs({ prompt: "go", customProxy: { baseUrl: "https://proxy.example.com" } });
    for (const line of codexCliCustomProxyConfigArgs("https://proxy.example.com")) {
      expect(args[args.indexOf(line) - 1]).toBe("-c");
    }
    expect(args.join(" ")).not.toContain("somic_sandbox_proxy");
    expect(args.join(" ")).not.toContain(PROXY_TOKEN);
    expect(args.at(-1)).toBe("go");
  });

  test("refuses a custom proxy together with the Somic broker base URL", () => {
    expect(() =>
      codexCliArgs({
        prompt: "go",
        customProxy: { baseUrl: "https://proxy.example.com" },
        openaiBaseUrl: "https://broker.example/proxy/openai",
      }),
    ).toThrow("cannot carry both");
  });
});

describe("codexCliArgs — Codex's own bundled skills", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** The `-c` overrides Studio hands every Codex CLI turn. */
  function configOverrides(): string[] {
    const args = codexCliArgs({ cwd: null, prompt: "-" });
    return args.flatMap((arg, i) => (args[i - 1] === "-c" ? ["-c", arg] : []));
  }

  test("the pinned Codex CLI lists only Studio's skills and never installs its bundled ones", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-bundled-skills-"));
    roots.push(root);
    const codexHome = join(root, ".codex");
    mkdirSync(join(codexHome, "skills", "studio-demo"), { recursive: true });
    writeFileSync(
      join(codexHome, "skills", "studio-demo", "SKILL.md"),
      "---\nname: studio-demo\ndescription: A Studio skill\n---\n# Studio demo\n",
    );

    // Codex builds its model prompt offline; this is the skills block a real turn sends.
    const result = Bun.spawnSync(
      [process.execPath, defaultCodexCliEntrypoint(), "debug", "prompt-input", ...configOverrides(), "hi"],
      {
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin", CODEX_HOME: codexHome, RUST_LOG: "error" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    const skills = result.stdout.toString().match(/<skills_instructions>[\s\S]*?<\/skills_instructions>/)?.[0];
    expect(skills).toContain("studio-demo: A Studio skill (file: r0/studio-demo/SKILL.md)");
    // The bundled list is what sent the model to `skills/r1/imagegen/SKILL.md`.
    expect(skills).not.toContain("skills/.system");
    expect(skills).not.toContain("r1/");
    expect(skills).not.toContain("imagegen");
    expect(existsSync(join(codexHome, "skills", ".system"))).toBe(false);
  }, 30_000);

  test("the host SDK path hands Codex the same switch", () => {
    const keyedApp = {
      tool_docs: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer token" } },
    } as never;
    expect(mergeCodexConfig(undefined, undefined)).toMatchObject({ skills: { bundled: { enabled: false } } });
    expect(mergeCodexConfig(undefined, keyedApp, ["mcp__tool_docs__search"])).toMatchObject({
      skills: { bundled: { enabled: false } },
    });
  });
});
