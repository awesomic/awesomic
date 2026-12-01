/**
 * The runtime a turn actually ran on has to survive the whole path: emitted
 * after acquisition, projected onto the REST transcript, and mirrored by the UI
 * vocabulary. Issue #1797 asks for it to be "visible and durable", and durable
 * is the half a lifecycle field loses by default — `toTaskConversationDisplay`
 * drops every lifecycle extra unless it is named.
 */

import { describe, expect, test } from "bun:test";
import { RUNTIME_BACKEND_KINDS, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { RUNTIME_BACKEND_PROVENANCE_FIELD_NAME } from "@/shared/types/events.ts";

describe("runtime provenance contract", () => {
  test("the field name is the one literal both sides key on", () => {
    expect(RUNTIME_BACKEND_PROVENANCE_FIELD_NAME).toBe("runtime_backend");
  });

  test("the backend vocabulary can tell the four runtimes apart", () => {
    // The route contract's own RuntimeKind is two-valued and cannot separate a
    // user's droplet from a throwaway sandbox. That is why provenance uses this
    // vocabulary and not that one.
    expect([...RUNTIME_BACKEND_KINDS].sort()).toEqual([
      RUNTIME_PROVIDER_CLOUD_RUNNER,
      "digitalocean",
      "host",
      "vercel",
    ]);
  });

  test("the UI mirrors the vocabulary exactly (duplicated-mirror parity)", async () => {
    const source = await Bun.file(new URL("../../../../ui/src/api/agent-session.ts", import.meta.url).pathname).text();
    const marker = "export const RUNTIME_BACKEND_KINDS = [";
    const start = source.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start + marker.length, source.indexOf("] as const", start));
    // The UI names the cloud runner's kind through its own constant; read that constant's value too.
    const kindSource = await Bun.file(
      new URL("../../../../ui/src/lib/cloud-runner-kind.ts", import.meta.url).pathname,
    ).text();
    const cloudRunnerKind = /CLOUD_RUNNER_BACKEND_KIND = "([a-z0-9_]+)"/.exec(kindSource)?.[1];
    expect(cloudRunnerKind).toBe(RUNTIME_PROVIDER_CLOUD_RUNNER);
    const mirrored = [...body.matchAll(/"([a-z0-9_]+)"|\bCLOUD_RUNNER_BACKEND_KIND\b/g)].map(
      (m) => (m[1] ?? cloudRunnerKind) as string,
    );
    expect(mirrored.sort()).toEqual([...RUNTIME_BACKEND_KINDS].sort());
  });
});
