import { describe, expect, it } from "bun:test";
import { PREVIEW_MISS_REASONS, parsePreviewMissReason, previewMissMessage } from "../preview-miss-reason";

/**
 * The wire enum crosses a process boundary, so this suite reads the server's
 * own list out of its source rather than restating it: a reason added on one
 * side and forgotten on the other is exactly the drift that would silently
 * reintroduce the generic "file not found" for a state we can now name.
 */
const SERVER_MODULE_PATH = new URL("../../../../worker-engine/src/api/routes/agent-cwd-miss-reason.ts", import.meta.url)
  .pathname;

async function serverMissReasons(): Promise<string[]> {
  const source = await Bun.file(SERVER_MODULE_PATH).text();
  const block = source.match(/AGENT_CWD_MISS_REASONS = \{([\s\S]*?)\} as const;/);
  if (!block?.[1]) throw new Error("AGENT_CWD_MISS_REASONS literal not found — did the server module move?");
  return [...block[1].matchAll(/:\s*"([a-z_]+)"/g)].map((match) => match[1] as string);
}

describe("preview miss reasons", () => {
  it("mirrors the server's wire enum exactly", async () => {
    expect([...PREVIEW_MISS_REASONS].sort()).toEqual((await serverMissReasons()).sort());
  });

  it("accepts every wire value and rejects anything else", () => {
    for (const reason of PREVIEW_MISS_REASONS) {
      expect(parsePreviewMissReason(reason)).toBe(reason);
    }
    for (const notAReason of ["", "NOT_FOUND", "workspace_gone", null, undefined, 7, {}]) {
      expect(parsePreviewMissReason(notAReason)).toBeNull();
    }
  });

  it("gives every reason its own sentence, and none of them leaks an identifier", () => {
    const messages = PREVIEW_MISS_REASONS.map((reason) => previewMissMessage("index.html", reason));
    expect(new Set(messages).size).toBe(PREVIEW_MISS_REASONS.length);
    for (const [index, message] of messages.entries()) {
      expect(message).toContain("index.html");
      expect(message).not.toContain(PREVIEW_MISS_REASONS[index] as string);
      expect(message).not.toContain("_");
    }
  });

  it("falls back to the generic sentence when the server named no state", () => {
    expect(previewMissMessage("index.html", null)).toBe("Couldn't open index.html: file not found.");
  });

  it("says the workspace closed rather than that the file is missing", () => {
    // The regression this whole change exists for: a torn-down workspace is the
    // common miss, and calling it "file not found" sent users hunting for a
    // file they still had.
    const message = previewMissMessage("index.html", "workspace_gone_no_durable_copy");
    expect(message).toContain("workspace has been closed");
    expect(message).not.toContain("file not found");
  });

  it("never says the workspace closed for a path a project's files do not hold", () => {
    // A project on its project VM keeps its Drive; a miss there is a wrong or
    // unsaved path, and "workspace closed" sent a live chat's user away.
    const message = previewMissMessage("awesomic-flyer.jpg", "not_in_project_files");
    expect(message).not.toContain("workspace");
    expect(message).toContain("no file at this path");
  });
});
