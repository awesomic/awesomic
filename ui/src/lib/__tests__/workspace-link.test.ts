import { describe, expect, it } from "bun:test";
import {
  buildChatLinkProbeCandidates,
  buildWorkspaceImageProbeCandidates,
  displayWorkspacePaths,
  replyFolders,
  resolveWorkspaceFileLink,
  resolveWorkspaceFolderTarget,
  uniqueProjectPathEndingWith,
  workspacePathCandidates,
} from "../workspace-link";

const UUID = "3d72c41b-5c04-4b74-ae01-2f541cc4e24d";

describe("buildWorkspaceImageProbeCandidates", () => {
  it("uses one exact-case known image basename after the original path", () => {
    expect(buildWorkspaceImageProbeCandidates("Hero.PNG", ["images/Hero.PNG", "images/hero.png"])).toEqual([
      "Hero.PNG",
      "images/Hero.PNG",
    ]);
  });

  it("uses the bounded images directory when no known path matches", () => {
    expect(buildWorkspaceImageProbeCandidates("hero.png", ["assets/other.png"])).toEqual([
      "hero.png",
      "images/hero.png",
    ]);
  });

  it("fails closed when the basename is ambiguous", () => {
    expect(buildWorkspaceImageProbeCandidates("hero.png", ["images/hero.png", "assets/hero.png"])).toEqual([
      "hero.png",
    ]);
  });

  it("does not rewrite nested paths or non-images", () => {
    expect(buildWorkspaceImageProbeCandidates("assets/hero.png", ["images/hero.png"])).toEqual(["assets/hero.png"]);
    expect(buildWorkspaceImageProbeCandidates("notes.md", ["images/notes.md"])).toEqual(["notes.md"]);
  });
});

describe("buildChatLinkProbeCandidates", () => {
  const probe = (
    path: string,
    { chat = [], known = chat, folders = [] }: { chat?: string[]; known?: string[]; folders?: string[] } = {},
  ) => buildChatLinkProbeCandidates(path, { chatWrittenPaths: chat, knownPaths: known, replyFolders: folders });

  it("tries the reply's folder before a same-named root file another chat wrote", () => {
    expect(probe("index.html", { folders: ["reports/user-journeys"] })).toEqual([
      "reports/user-journeys/index.html",
      "index.html",
    ]);
  });

  it("tries the one file this chat wrote before the link as written", () => {
    expect(probe("index.html", { chat: ["reports/user-journeys/index.html", "people.csv"] })).toEqual([
      "reports/user-journeys/index.html",
      "index.html",
    ]);
  });

  it("does not let another chat's discovered root file hide this chat's own write", () => {
    expect(
      probe("index.html", {
        chat: ["reports/user-journeys/index.html"],
        known: ["reports/user-journeys/index.html", "index.html"],
      }),
    ).toEqual(["reports/user-journeys/index.html", "index.html"]);
  });

  it("keeps the link as written first when this chat wrote that path itself", () => {
    expect(probe("index.html", { chat: ["index.html", "reports/index.html"] })).toEqual(["index.html"]);
    // A multi-page site: the reply mentions `about/` but links the home page it also wrote.
    expect(probe("index.html", { chat: ["index.html", "about/index.html"], folders: ["about"] })).toEqual([
      "index.html",
    ]);
  });

  it("does not guess between several same-named files this chat wrote", () => {
    expect(probe("index.html", { chat: ["a/index.html", "b/index.html"] })).toEqual(["index.html"]);
  });

  it("does not guess between several folders the reply named", () => {
    expect(probe("index.html", { folders: ["old", "reports"] })).toEqual(["index.html"]);
  });

  it("resolves a short path inside the reply's folder but never re-roots a link already under a named folder", () => {
    expect(probe("01-intro/SCRIPT.md", { folders: ["videos/deep-scripts"] })).toEqual([
      "videos/deep-scripts/01-intro/SCRIPT.md",
      "01-intro/SCRIPT.md",
    ]);
    expect(probe("reports/index.html", { folders: ["reports"] })).toEqual(["reports/index.html"]);
    expect(probe("reports/index.html", { folders: ["old", "reports"] })).toEqual(["reports/index.html"]);
    expect(probe("reports/index.html", { chat: ["old/reports/index.html"], folders: ["old", "reports"] })).toEqual([
      "reports/index.html",
    ]);
  });

  it("keeps the bounded images fallback after the link as written", () => {
    expect(probe("hero.png")).toEqual(["hero.png", "images/hero.png"]);
    expect(probe("hero.png", { chat: ["flyers/hero.png"] })).toEqual(["flyers/hero.png", "hero.png"]);
  });
});

describe("uniqueProjectPathEndingWith", () => {
  it("finds a bare file name in the folder the agent's shell wrote it to", () => {
    expect(
      uniqueProjectPathEndingWith("awesomic-flyer-nov19.jpg", [
        "brief.md",
        "flyers/awesomic-flyer-nov19.jpg",
        "flyers/old-flyer.jpg",
      ]),
    ).toBe("flyers/awesomic-flyer-nov19.jpg");
  });

  it("finds a short path relative to a folder the reply named", () => {
    expect(
      uniqueProjectPathEndingWith("01-intro/SCRIPT.md", ["videos/deep-scripts/01-intro/SCRIPT.md", "SCRIPT.md"]),
    ).toBe("videos/deep-scripts/01-intro/SCRIPT.md");
  });

  it("matches whole segments only", () => {
    expect(uniqueProjectPathEndingWith("flyer.jpg", ["big-flyer.jpg", "x/my-flyer.jpg"])).toBeNull();
  });

  it("names nothing when several folders hold the name", () => {
    expect(uniqueProjectPathEndingWith("hero.png", ["images/hero.png", "assets/hero.png"])).toBeNull();
  });

  it("breaks a same-name tie with the folder the reply named", () => {
    const paths = ["old-scripts/01-intro/SCRIPT.md", "videos/deep-scripts/01-intro/SCRIPT.md"];
    expect(uniqueProjectPathEndingWith("01-intro/SCRIPT.md", paths, ["videos/deep-scripts"])).toBe(
      "videos/deep-scripts/01-intro/SCRIPT.md",
    );
  });

  it("keeps a tie when the named folder holds the file only deeper down, or several named folders hold it", () => {
    const paths = ["a/x/hero.png", "b/hero.png"];
    expect(uniqueProjectPathEndingWith("hero.png", paths, ["a"])).toBeNull();
    expect(uniqueProjectPathEndingWith("hero.png", ["a/hero.png", "b/hero.png"], ["a", "b"])).toBeNull();
  });

  it("never lets a named folder override a single match elsewhere", () => {
    expect(uniqueProjectPathEndingWith("hero.png", ["assets/hero.png"], ["images"])).toBe("assets/hero.png");
  });

  it("names nothing when only the path itself is listed or nothing matches", () => {
    expect(uniqueProjectPathEndingWith("hero.png", ["hero.png"])).toBeNull();
    expect(uniqueProjectPathEndingWith("hero.png", [])).toBeNull();
  });

  it("is exact about case", () => {
    expect(uniqueProjectPathEndingWith("Hero.png", ["images/hero.png"])).toBeNull();
  });
});

describe("replyFolders", () => {
  it("reads inline-code and link-target folders written with a trailing slash, in order, once each", () => {
    const text = [
      "Files are in `videos/deep-scripts/`:",
      "- `01-intro/SCRIPT.md`",
      "See [the drafts](old-scripts/) and `videos/deep-scripts/` again.",
    ].join("\n");
    expect(replyFolders(text)).toEqual(["videos/deep-scripts", "old-scripts"]);
  });

  it("reads a folder written relative to the project root with ./", () => {
    expect(replyFolders("Files are in `./videos/deep-scripts/`:")).toEqual(["videos/deep-scripts"]);
  });

  it("maps an absolute workspace folder to its project folder", () => {
    const workspace = `/vercel/sandbox/artifacts/projects/${UUID}`;
    expect(replyFolders(`Saved under \`${workspace}/flyers/\``)).toEqual(["flyers"]);
  });

  it("ignores fenced code, files, unsafe paths and prose", () => {
    const text = ["```", "cd build/", "```", "`notes.md` `../up/` `/etc/` and plain dist/ text"].join("\n");
    expect(replyFolders(text)).toEqual([]);
  });
});

describe("resolveWorkspaceFileLink", () => {
  it("strips the absolute cwd prefix the agent writes from its container", () => {
    expect(resolveWorkspaceFileLink(`/app/worker-engine/artifacts/${UUID}/slides/slide-01/index.html`)).toBe(
      "slides/slide-01/index.html",
    );
  });

  it("strips the canonical project workspace prefix without leaking projects/id", () => {
    expect(resolveWorkspaceFileLink(`/vercel/sandbox/artifacts/projects/${UUID}/deck/slides/slide-1.html`)).toBe(
      "deck/slides/slide-1.html",
    );
  });

  it("resolves a shared asset at the workspace root", () => {
    expect(resolveWorkspaceFileLink(`/app/worker-engine/artifacts/${UUID}/deck-tokens.css`)).toBe("deck-tokens.css");
  });

  it("passes through paths that are already workspace-relative", () => {
    expect(resolveWorkspaceFileLink("slides/slide-02/index.html")).toBe("slides/slide-02/index.html");
  });

  it("decodes percent-encoded workspace path segments exactly once", () => {
    expect(resolveWorkspaceFileLink("AI%20Workshop/slides/slide-01/index.html")).toBe(
      "AI Workshop/slides/slide-01/index.html",
    );
    expect(resolveWorkspaceFileLink("C%2B%2B/slides/slide-01/index.html")).toBe("C++/slides/slide-01/index.html");
    expect(resolveWorkspaceFileLink("100%2525/index.html")).toBe("100%25/index.html");
  });

  it("normalizes a leading ./", () => {
    expect(resolveWorkspaceFileLink("./somic-artifacts.json")).toBe("somic-artifacts.json");
  });

  it("rejects external http(s) URLs (handled separately by the chat renderer)", () => {
    expect(resolveWorkspaceFileLink("https://example.com/x")).toBeNull();
    expect(resolveWorkspaceFileLink("http://example.com")).toBeNull();
  });

  it("rejects dangerous schemes", () => {
    expect(resolveWorkspaceFileLink("javascript:alert(1)")).toBeNull();
    expect(resolveWorkspaceFileLink("data:text/html,<script>")).toBeNull();
    expect(resolveWorkspaceFileLink("mailto:hi@example.com")).toBeNull();
  });

  it("rejects protocol-relative, anchor, and query-only targets", () => {
    expect(resolveWorkspaceFileLink("//evil.com/x")).toBeNull();
    expect(resolveWorkspaceFileLink("#section")).toBeNull();
    expect(resolveWorkspaceFileLink("?q=1")).toBeNull();
  });

  it("rejects absolute paths outside the task workspace", () => {
    expect(resolveWorkspaceFileLink("/etc/passwd")).toBeNull();
    expect(resolveWorkspaceFileLink("/app/worker-engine/secrets.env")).toBeNull();
  });

  it("rejects platform and provider-state paths inside either workspace layout", () => {
    for (const target of [
      `.codex/session.jsonl`,
      `deck/.claude/settings.json`,
      `/vercel/sandbox/artifacts/${UUID}/.codex/session.jsonl`,
      `/vercel/sandbox/artifacts/projects/${UUID}/.context/chat/.opencode/state.json`,
    ]) {
      expect(resolveWorkspaceFileLink(target)).toBeNull();
    }
  });

  it("rejects paths that escape the cwd via ..", () => {
    expect(resolveWorkspaceFileLink("../secret.txt")).toBeNull();
    expect(resolveWorkspaceFileLink("slides/../../etc/passwd")).toBeNull();
    expect(resolveWorkspaceFileLink("%2E%2E/secrets.env")).toBeNull();
    expect(resolveWorkspaceFileLink("slides/%2E%2E/%2E%2E/etc/passwd")).toBeNull();
    expect(resolveWorkspaceFileLink("%2Fetc/passwd")).toBeNull();
  });

  it("rejects encoded schemes and malformed percent escapes", () => {
    expect(resolveWorkspaceFileLink("javascript%3Aalert(1)")).toBeNull();
    expect(resolveWorkspaceFileLink("AI%2Workshop/index.html")).toBeNull();
  });

  it("returns null for empty input", () => {
    expect(resolveWorkspaceFileLink("")).toBeNull();
    expect(resolveWorkspaceFileLink("   ")).toBeNull();
  });
});

describe("resolveWorkspaceFolderTarget", () => {
  it("reads an explicit safe trailing-slash path as a folder", () => {
    expect(resolveWorkspaceFolderTarget("AI Workshop/slides/")).toBe("AI Workshop/slides");
    expect(resolveWorkspaceFolderTarget("AI%20Workshop/slides/")).toBe("AI Workshop/slides");
  });

  it("reads an absolute container path inside the workspace as its relative folder", () => {
    const project = "/vercel/sandbox/artifacts/projects/22222222-2222-4222-8222-222222222222";
    expect(resolveWorkspaceFolderTarget(`${project}/delivery/screens/`)).toBe("delivery/screens");
    expect(resolveWorkspaceFolderTarget("/app/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/images/")).toBe("images");
    expect(resolveWorkspaceFolderTarget(`${project}/`)).toBeNull();
    expect(resolveWorkspaceFolderTarget(`${project}/delivery/screens`)).toBeNull();
    expect(resolveWorkspaceFolderTarget(`${project}/delivery/../../secrets/`)).toBeNull();
    expect(resolveWorkspaceFolderTarget("//host/delivery/")).toBeNull();
  });

  it("leaves a slashless path to the project's file list", () => {
    expect(resolveWorkspaceFolderTarget("slides/slide-01/index.html")).toBeNull();
    expect(resolveWorkspaceFolderTarget("bunx")).toBeNull();
    expect(resolveWorkspaceFolderTarget("AI Workshop/slides")).toBeNull();
  });

  it("rejects unsafe or ambiguous folder candidates", () => {
    for (const target of [
      "https://example.com/slides/",
      "javascript:slides/",
      "/AI Workshop/slides/",
      `\u0000AI Workshop/slides/`,
      "AI Workshop/\u007fslides/",
      "../AI Workshop/",
      "AI Workshop/../slides/",
      "AI Workshop/./slides/",
      "AI Workshop//slides/",
      "AI Workshop\\slides\\",
      "AI%2FWorkshop/slides/",
      "AI%5CWorkshop/slides/",
      "%2E%2E/AI Workshop/",
      "AI Workshop/%2e%2e/slides/",
      "AI Workshop/%252Fslides/",
    ]) {
      expect(resolveWorkspaceFolderTarget(target)).toBeNull();
    }
  });
});

describe("workspacePathCandidates", () => {
  it("offers the path as written, then without its line position", () => {
    // A bare `Makefile:12` reads as a URL scheme as written, so only the trimmed path survives.
    expect(workspacePathCandidates("Makefile:12")).toEqual(["Makefile"]);
    expect(workspacePathCandidates("src/app.tsx:17:4")).toEqual(["src/app.tsx:17:4", "src/app.tsx"]);
    expect(workspacePathCandidates(`/vercel/sandbox/artifacts/projects/${UUID}/index.html:164`)).toEqual([
      "index.html:164",
      "index.html",
    ]);
  });

  it("does not care about the file type", () => {
    expect(workspacePathCandidates("Makefile")).toEqual(["Makefile"]);
    expect(workspacePathCandidates("dist/assets.zip")).toEqual(["dist/assets.zip"]);
  });

  it("offers nothing for a target that is not a workspace path", () => {
    for (const target of ["https://example.com/a.html", "#top", "../secret.txt", "", "  "]) {
      expect(workspacePathCandidates(target)).toEqual([]);
    }
  });
});

describe("displayWorkspacePaths", () => {
  it("shortens the Vercel project root in a command to the project folder", () => {
    expect(displayWorkspacePaths(`cd /vercel/sandbox/artifacts/projects/${UUID}/slides && bun run build`)).toBe(
      "cd ./slides && bun run build",
    );
    expect(displayWorkspacePaths(`cd /vercel/sandbox/artifacts/projects/${UUID} && ls`)).toBe("cd . && ls");
  });

  it("shortens every root, including legacy task roots and other machines' artifact roots", () => {
    expect(
      displayWorkspacePaths(
        `cp "/vercel/sandbox/artifacts/${UUID}/a.html" /app/worker-engine/artifacts/projects/${UUID}/b.html`,
      ),
    ).toBe('cp "./a.html" ./b.html');
    expect(displayWorkspacePaths(`--out=/vercel/sandbox/artifacts/projects/${UUID}/dist`)).toBe("--out=./dist");
  });

  it("leaves paths outside a workspace root alone", () => {
    expect(displayWorkspacePaths("mkdir -p /tmp/qa && cd /tmp/qa")).toBe("mkdir -p /tmp/qa && cd /tmp/qa");
    expect(displayWorkspacePaths("ls /vercel/sandbox/artifacts/.somic-agent-turns")).toBe(
      "ls /vercel/sandbox/artifacts/.somic-agent-turns",
    );
    expect(displayWorkspacePaths(`echo x/artifacts/${UUID}`)).toBe(`echo x/artifacts/${UUID}`);
    expect(displayWorkspacePaths(`ls /vercel/sandbox/artifacts/projects/${UUID}-backup`)).toBe(
      `ls /vercel/sandbox/artifacts/projects/${UUID}-backup`,
    );
  });
});
