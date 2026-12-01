import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import {
  installDesktopExternalLinkHandler,
  openExternalUrl,
  resolveExternalHttpUrl,
  tryOpenExternalUrlInDesktopApp,
} from "../desktop-external-links";

describe("desktop external links", () => {
  // A linkedom window proxies globalThis, so the bridge set on it below would otherwise stay on
  // the global and turn every later test in this process into a desktop shell.
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "todesktop");
  });

  it("resolves only cross-origin HTTP(S) links", () => {
    const currentUrl = "https://studio.example.com/settings/account";

    expect(resolveExternalHttpUrl("https://auth.openai.com/device", currentUrl)).toBe("https://auth.openai.com/device");
    expect(resolveExternalHttpUrl("http://docs.example.com/start", currentUrl)).toBe("http://docs.example.com/start");
    expect(resolveExternalHttpUrl("/forum", currentUrl)).toBeNull();
    expect(resolveExternalHttpUrl("https://studio.example.com/forum", currentUrl)).toBeNull();
    expect(resolveExternalHttpUrl("mailto:support@example.com", currentUrl)).toBeNull();
    expect(resolveExternalHttpUrl("http://[", currentUrl)).toBeNull();
  });

  it("uses the ToDesktop system-browser bridge when available", () => {
    const opened: string[] = [];
    const runtimeWindow = {
      location: { href: "https://studio.example.com/settings/account" },
      todesktop: {
        contents: {
          openUrlInBrowser: (url: string) => {
            opened.push(url);
            return Promise.resolve();
          },
        },
      },
      open: () => {
        throw new Error("browser fallback should not run");
      },
    };

    expect(
      tryOpenExternalUrlInDesktopApp("https://auth.openai.com/device", runtimeWindow as unknown as Window),
    ).toBeTrue();
    expect(opened).toEqual(["https://auth.openai.com/device"]);
  });

  it("falls back to an ordinary new tab outside ToDesktop", () => {
    const opened: string[] = [];
    const runtimeWindow = {
      location: { href: "https://studio.example.com/sites" },
      open: (url: string, target: string, features: string) => {
        opened.push(`${url}:${target}:${features}`);
        return null;
      },
    };

    openExternalUrl("https://published.example.com", runtimeWindow as unknown as Window);

    expect(opened).toEqual(["https://published.example.com/:_blank:noopener,noreferrer"]);
  });

  it("does not fall back into the desktop webview when the native bridge fails", async () => {
    const failures: unknown[] = [];
    const fallbackCalls: string[] = [];
    const runtimeWindow = {
      location: { href: "https://studio.example.com/settings/account" },
      todesktop: {
        contents: {
          openUrlInBrowser: async () => {
            throw new Error("native browser unavailable");
          },
        },
      },
      open: (url: string) => {
        fallbackCalls.push(url);
      },
    };

    expect(
      tryOpenExternalUrlInDesktopApp("https://auth.openai.com/device", runtimeWindow as unknown as Window, (error) =>
        failures.push(error),
      ),
    ).toBeTrue();
    await Promise.resolve();
    await Promise.resolve();

    expect(fallbackCalls).toEqual([]);
    expect(failures).toHaveLength(1);
    expect((failures[0] as Error).message).toBe("native browser unavailable");
  });

  it("routes ordinary external anchor clicks to the system browser without touching app links or downloads", () => {
    const { document, window } = parseHTML(`<!doctype html><html><body>
      <a id="external" href="https://docs.example.com/start"><span id="external-icon">Docs</span></a>
      <a id="internal" href="/forum">Forum</a>
      <a id="download" href="https://files.example.com/export.zip" download>Download</a>
    </body></html>`);
    const opened: string[] = [];
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { href: "https://studio.example.com/settings/account" },
    });
    (window as unknown as { todesktop: object }).todesktop = {
      contents: {
        openUrlInBrowser: (url: string) => {
          opened.push(url);
          return Promise.resolve();
        },
      },
    };

    const uninstall = installDesktopExternalLinkHandler(document as unknown as Document, window as unknown as Window);
    const click = () => {
      const event = new window.Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "button", { value: 0 });
      return event;
    };
    const externalClick = click();
    document.getElementById("external-icon")?.dispatchEvent(externalClick);
    const internalClick = click();
    document.getElementById("internal")?.dispatchEvent(internalClick);
    const downloadClick = click();
    document.getElementById("download")?.dispatchEvent(downloadClick);
    uninstall();

    expect(externalClick.defaultPrevented).toBeTrue();
    expect(internalClick.defaultPrevented).toBeFalse();
    expect(downloadClick.defaultPrevented).toBeFalse();
    expect(opened).toEqual(["https://docs.example.com/start"]);
  });

  it("preserves modified-click behavior for external anchors", () => {
    const { document, window } = parseHTML(
      '<!doctype html><html><body><a id="external" href="https://docs.example.com/start">Docs</a></body></html>',
    );
    const opened: string[] = [];
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { href: "https://studio.example.com/settings/account" },
    });
    (window as unknown as { todesktop: object }).todesktop = {
      contents: {
        openUrlInBrowser: (url: string) => {
          opened.push(url);
          return Promise.resolve();
        },
      },
    };

    const uninstall = installDesktopExternalLinkHandler(document as unknown as Document, window as unknown as Window);
    for (const modifier of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      const event = new window.Event("click", { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        button: { value: 0 },
        [modifier]: { value: true },
      });
      document.getElementById("external")?.dispatchEvent(event);
      expect(event.defaultPrevented).toBeFalse();
    }
    uninstall();

    expect(opened).toEqual([]);
  });
});
