import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, type NavigateFunction, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const { useAuthStore } = await import("../../stores/auth-store");
const { InstallPage } = await import("../InstallPage");
const { ApiError } = await import("../../api/client");
const { LoginRoute } = await import("../../components/auth/install-redirect");

let root: Root | null = null;
let replaced: unknown[] = [];
/** The router's own location on /install, and its navigate, as the page sees them. */
let installHash = "";
let goTo: NavigateFunction | null = null;

function LocationProbe() {
  installHash = useLocation().hash;
  goTo = useNavigate();
  return null;
}

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(window, { history: { replaceState: (...args: unknown[]) => replaced.push(args) } });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  replaced = [];
  installHash = "";
  goTo = null;
  mock.restore();
  useAuthStore.setState({ user: null, token: null, isLoading: false, error: null });
});

async function render(entry: string, installRequired: boolean): Promise<HTMLElement> {
  spyOn(authApi, "getInstallRequiredApi").mockResolvedValue(installRequired);
  const container = setupDom();
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route
            path="/install"
            element={
              <>
                <InstallPage />
                <LocationProbe />
              </>
            }
          />
          <Route path="/login" element={<p data-testid="login-page">login</p>} />
          <Route path="/signin" element={<LoginRoute />} />
          <Route path="/explore" element={<p data-testid="composer">composer</p>} />
        </Routes>
      </MemoryRouter>,
    );
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  return container;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function apiError(status: number, code: string) {
  return new ApiError({ status, body: { code, message: code } });
}

// React's onChange never fires for a text input under linkedom: call the handler React attached.
function setValue(container: HTMLElement, id: string, value: string) {
  const input = container.querySelector(`#${id}`) as HTMLInputElement;
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  const props = (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey ?? ""];
  input.value = value;
  props?.onChange?.({ target: input, currentTarget: input });
}

describe("InstallPage", () => {
  test("the setup link claims the Studio with the code alone: no form, then straight into the app", async () => {
    const install = spyOn(authApi, "installApi").mockResolvedValue({
      token: "session-token",
      user: { id: "u1", email: "owner@abc.invalid", name: "Owner", emailPlaceholder: true } as never,
    });
    const container = await render("/install#code=AB12-CD34-EF56", true);
    await flush();

    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith({ setupCode: "AB12-CD34-EF56" });
    expect(useAuthStore.getState().token).toBe("session-token");
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
    expect(container.querySelector("form")).toBeNull();
  });

  test("while it claims, a calm screen says you're in; the code leaves the address bar", async () => {
    spyOn(authApi, "installApi").mockReturnValue(new Promise(() => undefined));
    const container = await render("/install#code=AB12-CD34-EF56", true);

    expect(container.querySelector("h1")?.textContent).toBe("You're in.");
    expect(container.textContent).toContain("Opening your workspace");
    // Through the router, so the router and the address bar agree.
    expect(installHash).toBe("");
    expect(replaced).toHaveLength(0);
  });

  test("the ./awesomic open link signs the owner in with its one-time code", async () => {
    const signin = spyOn(authApi, "signinCodeApi").mockResolvedValue({
      token: "signin-token",
      user: { id: "u1", email: "owner@abc.invalid", name: "Owner" } as never,
    });
    const install = spyOn(authApi, "installApi");
    const container = await render("/install#signin=ZX98-YW76", false);
    await flush();

    expect(signin).toHaveBeenCalledWith("ZX98-YW76");
    expect(install).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).toBe("signin-token");
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
    expect(JSON.stringify(replaced)).not.toContain("ZX98");
  });

  test("a fresh sign-in link opened in the same tab after an expired one is tried, once", async () => {
    const signin = spyOn(authApi, "signinCodeApi")
      .mockRejectedValueOnce(apiError(403, "SIGNIN_CODE_INVALID"))
      .mockResolvedValueOnce({
        token: "fresh-token",
        user: { id: "u1", email: "o@x.invalid", name: "Owner" } as never,
      });
    const container = await render("/install#signin=OLD1-OLD2-OLD3", false);
    await flush();
    expect(container.textContent).toContain("Get a fresh link");
    expect(installHash).toBe("");

    await act(async () => goTo?.("/install#signin=NEW1-NEW2-NEW3"));
    await flush();

    expect(signin.mock.calls.map((call) => call[0])).toEqual(["OLD1-OLD2-OLD3", "NEW1-NEW2-NEW3"]);
    expect(useAuthStore.getState().token).toBe("fresh-token");
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
  });

  test("a setup link for a Studio that already has its owner says so and shows the open command", async () => {
    spyOn(authApi, "installApi").mockRejectedValue(apiError(409, "INSTALL_DONE"));
    const container = await render("/install#code=AB12-CD34-EF56", false);
    await flush();

    expect(container.querySelector("h1")?.textContent).toBe("Already set up");
    expect(container.textContent).toContain("./awesomic open");
    expect(container.querySelector('button[aria-label="Copy the open command"]')).not.toBeNull();
    expect(container.querySelector('a[href="/login"]')).not.toBeNull();
  });

  test("a used setup link or a timed-out sign-in link offers a fresh one, supportively", async () => {
    spyOn(authApi, "installApi").mockRejectedValue(apiError(403, "SETUP_CODE_INVALID"));
    const setup = await render("/install#code=OLD", true);
    await flush();
    expect(setup.querySelector("h1")?.textContent).toBe("Get a fresh link");
    expect(setup.textContent).toContain("No problem");
    expect(setup.textContent).toContain("./awesomic open");
    act(() => root?.unmount());
    root = null;
    mock.restore();

    spyOn(authApi, "signinCodeApi").mockRejectedValue(apiError(403, "SIGNIN_CODE_INVALID"));
    const signin = await render("/install#signin=OLD", false);
    await flush();
    expect(signin.querySelector("h1")?.textContent).toBe("Get a fresh link");
    expect(signin.textContent).toContain("timed out");
  });

  test("a network failure keeps the link and retries it with one tap", async () => {
    const install = spyOn(authApi, "installApi")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ token: "t2", user: { id: "u1", email: "o@x.invalid", name: "Owner" } as never });
    const container = await render("/install#code=AB12-CD34-EF56", true);
    await flush();
    expect(container.querySelector("h1")?.textContent).toBe("Try that again");

    const retry = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Try again"));
    await act(async () => {
      retry?.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    await flush();
    expect(install).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
  });

  test("without a link the owner gets the open command, a code field and no money copy", async () => {
    const container = await render("/install", true);

    expect(container.querySelector("h1")?.textContent).toBe("Open your setup link");
    expect(container.querySelector("#install-code")).not.toBeNull();
    expect(container.textContent).toContain("./awesomic open");
    expect(container.textContent?.toLowerCase()).not.toMatch(/\$|credit|price|limit|plan|\.env/);
  });

  test("a pasted setup code claims the Studio", async () => {
    const install = spyOn(authApi, "installApi").mockResolvedValue({
      token: "session-token",
      user: { id: "u1", email: "owner@abc.invalid", name: "Owner" } as never,
    });
    const container = await render("/install", true);
    await act(async () => setValue(container, "install-code", " AB12-CD34-EF56 "));
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(install).toHaveBeenCalledWith({ setupCode: "AB12-CD34-EF56" });
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
  });

  test("a link-less /install on an installed Studio says it is set up and shows the open command", async () => {
    // The owner may have no password yet, so a bare login page would be a dead end.
    const container = await render("/install", false);
    expect(container.querySelector('[data-testid="install-already"]')).not.toBeNull();
    expect(container.textContent).toContain("Already set up");
    expect(container.textContent).toContain("./awesomic open");
    expect(container.querySelector('[data-testid="login-page"]')).toBeNull();
  });

  test("sign-in waits for the owner: a Studio with no account sends it to /install", async () => {
    const container = await render("/signin", true);
    expect(container.querySelector("h1")?.textContent).toBe("Open your setup link");
  });
});
