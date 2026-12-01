import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadCanonicalAgents } from "../../subagents/capability-loader.ts";

const CAPABILITIES_ROOT = join(process.cwd(), "src", "agent", "capabilities");

describe("writing capability chat-output contract", () => {
  test("doc-writer returns conversational writing instead of creating a generic report", async () => {
    const agents = await loadCanonicalAgents(join(CAPABILITIES_ROOT, "agents"));
    const docWriter = agents.find((agent) => agent.name === "doc-writer");

    expect(docWriter?.prompt).toContain("Prompt, copy, rewrite, and summary requests stay in your final response");
    expect(docWriter?.prompt).toContain("Do not create `report.md`");
    expect(docWriter?.prompt).toContain("Only write when the root agent or user explicitly requests persistence");
  });

  test("researcher returns chat-only evidence and preserves explicit artifact handoffs", async () => {
    const agents = await loadCanonicalAgents(join(CAPABILITIES_ROOT, "agents"));
    const researcher = agents.find((agent) => agent.name === "researcher");

    expect(researcher?.prompt).toContain("Chat-only research");
    expect(researcher?.prompt).toContain("return evidence to the root agent without writing `research-brief.md`");
    expect(researcher?.prompt).toContain("For an explicit artifact handoff");
    expect(researcher?.prompt).toContain("write `research-brief.md`");
    expect(researcher?.prompt).toContain("without `save_dir`");
    expect(researcher?.prompt).toContain("native fetch never counts as Studio Browser verification");
  });

  test("copywriter returns chat-only copy and writes content-strategy only for an explicit artifact handoff", async () => {
    const agents = await loadCanonicalAgents(join(CAPABILITIES_ROOT, "agents"));
    const copywriter = agents.find((agent) => agent.name === "copywriter");

    expect(copywriter?.prompt).toContain("Chat-only prompt, copy, rewrite, or summary");
    expect(copywriter?.prompt).toContain("return the usable text to the root agent");
    expect(copywriter?.prompt).toContain("do not write `content-strategy.md`");
    expect(copywriter?.prompt).toContain("For an explicit artifact handoff");
    expect(copywriter?.prompt).toContain("write `content-strategy.md`");
  });
});
