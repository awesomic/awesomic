import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxCommandOptions, SandboxHandle } from "../../../../sandbox/backend.ts";
import type { NormalizedEvent } from "../../normalized-event.ts";
import { mapCodexJsonEvent } from "../event-mapper.ts";
import { resolveSandboxFileWrites } from "../sandbox-file-writes.ts";

const policy = { temporaryRoot: "/vercel/sandbox/tmp" } as unknown as AgentFilesystemPolicy;

/** Runs the real stat script locally, standing in for the sandbox VM. */
function localSandbox(calls: { args: string[]; options?: SandboxCommandOptions }[] = []) {
  const sandbox: Pick<SandboxHandle, "runCommand"> = {
    runCommand: async (cmd, args, options) => {
      calls.push({ args, options });
      const proc = Bun.spawn([cmd, ...args], { cwd: options?.cwd, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
  };
  return sandbox;
}

function fileChange(changes: { path: string; kind: string }[], cwd: string): NormalizedEvent[] {
  return mapCodexJsonEvent(
    { type: "item.completed", item: { type: "file_change", changes } },
    { cwdPath: cwd, statOnHost: false },
  );
}

describe("resolveSandboxFileWrites", () => {
  test("a file Codex wrote in the sandbox keeps its card with the real size", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "somic-codex-sandbox-"));
    writeFileSync(join(cwd, "index.html"), "<h1>hello</h1>");
    const calls: { args: string[]; options?: SandboxCommandOptions }[] = [];

    const events = await resolveSandboxFileWrites(fileChange([{ path: join(cwd, "index.html"), kind: "add" }], cwd), {
      sandbox: localSandbox(calls),
      cwd,
      filesystemPolicy: policy,
    });

    expect(events).toEqual([
      { type: "file_write", path: "index.html", size: 14, mimeType: "text/html", deletedAt: null },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({ cwd, filesystemPolicy: policy });
  });

  test("an add Codex reported for a file that is not there gets no card", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "somic-codex-sandbox-"));

    const events = await resolveSandboxFileWrites(fileChange([{ path: "images/missing.svg", kind: "add" }], cwd), {
      sandbox: localSandbox(),
      cwd,
      filesystemPolicy: policy,
    });

    expect(events).toEqual([]);
  });

  test("a delete stays a delete and never asks the sandbox", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "somic-codex-sandbox-"));
    const calls: { args: string[]; options?: SandboxCommandOptions }[] = [];

    const events = await resolveSandboxFileWrites(fileChange([{ path: "old.html", kind: "delete" }], cwd), {
      sandbox: localSandbox(calls),
      cwd,
      filesystemPolicy: policy,
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "file_write", path: "old.html", size: 0 });
    expect(events[0]?.type === "file_write" && typeof events[0].deletedAt).toBe("string");
    expect(calls).toHaveLength(0);
  });

  test("a delete and a re-add of one path in the same batch keep both cards, in order", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "somic-codex-sandbox-"));
    writeFileSync(join(cwd, "page.html"), "rewritten");
    const batch = [
      ...fileChange([{ path: "page.html", kind: "delete" }], cwd),
      ...fileChange([{ path: "page.html", kind: "add" }], cwd),
    ];

    const events = await resolveSandboxFileWrites(batch, { sandbox: localSandbox(), cwd, filesystemPolicy: policy });

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "file_write", path: "page.html", size: 0 });
    expect(events[0]?.type === "file_write" && typeof events[0].deletedAt).toBe("string");
    expect(events[1]).toEqual({
      type: "file_write",
      path: "page.html",
      size: 9,
      mimeType: "text/html",
      deletedAt: null,
    });
  });

  test("a failed sandbox stat keeps Codex's own claim instead of losing the card", async () => {
    const claimed = fileChange([{ path: "index.html", kind: "add" }], "/vercel/sandbox/artifacts/projects/p");
    const failing: Pick<SandboxHandle, "runCommand"> = {
      runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "boom" }),
    };

    const events = await resolveSandboxFileWrites(claimed, {
      sandbox: failing,
      cwd: "/vercel/sandbox/artifacts/projects/p",
      filesystemPolicy: policy,
    });

    expect(events).toEqual(claimed);
  });

  test("events without file writes never reach the sandbox", async () => {
    const calls: { args: string[]; options?: SandboxCommandOptions }[] = [];
    const events: NormalizedEvent[] = [{ type: "thinking", text: "planning" }];

    expect(
      await resolveSandboxFileWrites(events, { sandbox: localSandbox(calls), cwd: "/x", filesystemPolicy: policy }),
    ).toBe(events);
    expect(calls).toHaveLength(0);
  });
});
