import { describe, expect, test } from "bun:test";
import { type ClipboardEnvironment, copyText, manualCopyHint } from "../clipboard";

type Staged = { value: string; attributes: Record<string, string>; style: Record<string, string>; selected: boolean };

/** A document whose `execCommand("copy")` copies whatever textarea is selected at that moment. */
function fakeDocument(options: { execCommand?: "copies" | "refuses" | "throws" | "missing" } = {}) {
  const mode = options.execCommand ?? "copies";
  const bodyChildren: Staged[] = [];
  const dialogChildren: Staged[] = [];
  const copied: string[] = [];
  const focusCalls: string[] = [];
  let selected: Staged | null = null;
  const container = (children: Staged[]) => ({
    appendChild: (node: Staged) => children.push(node),
    removeChild: (node: Staged) => children.splice(children.indexOf(node), 1),
  });
  const dialog = container(dialogChildren);
  const doc = {
    body: container(bodyChildren),
    activeElement: null as null | {
      closest: (selector: string) => typeof dialog | null;
      focus: () => void;
    },
    createElement: () => {
      const node: Staged & { setAttribute: (n: string, v: string) => void; select: () => void } = {
        value: "",
        attributes: {},
        style: {},
        selected: false,
        setAttribute: (name, value) => {
          node.attributes[name] = value;
        },
        select: () => {
          selected = node;
          node.selected = true;
        },
      };
      return node;
    },
    ...(mode === "missing"
      ? {}
      : {
          execCommand: (command: string) => {
            if (mode === "throws") throw new Error("execCommand blew up");
            if (mode === "refuses" || command !== "copy" || !selected) return false;
            copied.push(selected.value);
            return true;
          },
        }),
  };
  return {
    doc,
    copied,
    bodyChildren,
    dialogChildren,
    focusCalls,
    focusInsideDialog() {
      doc.activeElement = {
        closest: (selector) => (selector.includes('[role="dialog"]') ? dialog : null),
        focus: () => focusCalls.push("button in dialog"),
      };
    },
  };
}

function clipboardThat(behaviour: "writes" | "rejects") {
  const written: string[] = [];
  return {
    written,
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          if (behaviour === "rejects") throw new DOMException("Write permission denied.", "NotAllowedError");
          written.push(text);
        },
      },
    },
  };
}

function desktopShell(behaviour: "writes" | "rejects") {
  const commands: unknown[] = [];
  return {
    commands,
    window: {
      todesktop: {
        invoke: async (options: unknown) => {
          commands.push(options);
          if (behaviour === "rejects") throw new Error("[ToDesktop ] Failed to validate command on payload");
        },
      },
    },
  };
}

describe("copyText", () => {
  test("in the desktop shell, copies through the native clipboard bridge first", async () => {
    const shell = desktopShell("writes");
    const web = clipboardThat("writes");
    const env: ClipboardEnvironment = { window: shell.window, navigator: web.navigator, document: fakeDocument().doc };

    expect(await copyText("https://studio.example.test/mcp", env)).toBe("copied");
    expect(shell.commands).toEqual([
      {
        metadata: { package: { name: "client-core", version: "1.20.0" }, invoke: { version: "1.0.0" } },
        payload: {
          command: { namespace: "clipboard", method: "writeText", args: ["https://studio.example.test/mcp"] },
        },
      },
    ]);
    expect(web.written).toEqual([]);
  });

  test("in the desktop shell, a refused clipboard permission no longer means a silent failure", async () => {
    const shell = desktopShell("writes");
    const env: ClipboardEnvironment = {
      window: shell.window,
      navigator: clipboardThat("rejects").navigator,
      document: fakeDocument({ execCommand: "refuses" }).doc,
    };

    expect(await copyText("https://studio.example.test/mcp", env)).toBe("copied");
  });

  test("an older shell without the bridge falls through to the browser clipboard", async () => {
    const web = clipboardThat("writes");
    const env: ClipboardEnvironment = {
      window: desktopShell("rejects").window,
      navigator: web.navigator,
      document: fakeDocument().doc,
    };

    expect(await copyText("hello", env)).toBe("copied");
    expect(web.written).toEqual(["hello"]);
  });

  test("in a browser, uses the clipboard API when it works", async () => {
    const web = clipboardThat("writes");
    const document = fakeDocument();

    expect(await copyText("hello", { window: {}, navigator: web.navigator, document: document.doc })).toBe("copied");
    expect(web.written).toEqual(["hello"]);
    expect(document.copied).toEqual([]);
  });

  test("when the clipboard API rejects, copies through a staged textarea and removes it", async () => {
    const document = fakeDocument();

    const outcome = await copyText("secret", {
      window: {},
      navigator: clipboardThat("rejects").navigator,
      document: document.doc,
    });

    expect(outcome).toBe("copied");
    expect(document.copied).toEqual(["secret"]);
    expect(document.bodyChildren).toEqual([]);
  });

  test("on an insecure origin with no clipboard API, still copies through the textarea", async () => {
    const document = fakeDocument();

    expect(await copyText("http-only", { window: {}, navigator: {}, document: document.doc })).toBe("copied");
    expect(document.copied).toEqual(["http-only"]);
  });

  test("stages the textarea inside a focused dialog so its focus trap cannot steal the selection", async () => {
    const document = fakeDocument();
    document.focusInsideDialog();

    expect(await copyText("key", { window: {}, navigator: {}, document: document.doc })).toBe("copied");
    expect(document.copied).toEqual(["key"]);
    expect(document.dialogChildren).toEqual([]);
    expect(document.focusCalls).toEqual(["button in dialog"]);
  });

  test("reports failure when every path fails, so the caller can show a manual hint", async () => {
    for (const execCommand of ["refuses", "throws", "missing"] as const) {
      const document = fakeDocument({ execCommand });
      const env: ClipboardEnvironment = {
        window: {},
        navigator: clipboardThat("rejects").navigator,
        document: document.doc,
      };

      expect(await copyText("nope", env)).toBe("failed");
      expect(document.bodyChildren).toEqual([]);
    }
  });

  test("never throws without a document or navigator", async () => {
    expect(await copyText("nothing", {})).toBe("failed");
  });
});

describe("manualCopyHint", () => {
  test("tells Mac users, including the Mac desktop app, to press Command-C", () => {
    expect(
      manualCopyHint({ platform: "MacIntel", userAgent: "Macintosh AwesomicStudio/0.0.1", maxTouchPoints: 0 }),
    ).toBe("Select the text and press ⌘C.");
  });

  test("tells Windows and Linux users to press Ctrl+C", () => {
    expect(manualCopyHint({ platform: "Win32", userAgent: "Windows NT 10.0" })).toBe(
      "Select the text and press Ctrl+C.",
    );
    expect(manualCopyHint({ platform: "Linux x86_64", userAgent: "X11; Linux x86_64" })).toBe(
      "Select the text and press Ctrl+C.",
    );
  });

  test("tells phone and tablet users to press and hold, including an iPad that reports MacIntel", () => {
    const pressAndHold = "Press and hold the text, then tap Copy.";
    expect(manualCopyHint({ platform: "iPhone", userAgent: "iPhone OS 17_5", maxTouchPoints: 5 })).toBe(pressAndHold);
    expect(manualCopyHint({ platform: "MacIntel", userAgent: "Macintosh", maxTouchPoints: 5 })).toBe(pressAndHold);
    expect(manualCopyHint({ platform: "Linux armv8l", userAgent: "Linux; Android 14", maxTouchPoints: 5 })).toBe(
      pressAndHold,
    );
  });

  test("falls back to the keyboard hint when the device is unknown", () => {
    expect(manualCopyHint(null)).toBe("Select the text and press Ctrl+C.");
  });
});
