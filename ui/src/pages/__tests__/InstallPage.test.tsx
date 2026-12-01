import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const { useAuthStore } = await import("../../stores/auth-store");
const { InstallPage, readSetupCodeFromHash } = await import("../InstallPage");
const { LoginRoute } = await import("../../components/auth/install-redirect");

let root: Root | null = null;
let replaced: unknown[] = [];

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
          <Route path="/install" element={<InstallPage />} />
          <Route path="/login" element={<p data-testid="login-page">login</p>} />
          <Route path="/signin" element={<LoginRoute />} />
          <Route path="/board" element={<p data-testid="home">home</p>} />
        </Routes>
      </MemoryRouter>,
    );
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  return container;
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
  test("reads the code from the link fragment", () => {
    expect(readSetupCodeFromHash("#code=AB12-CD34-EF56")).toBe("AB12-CD34-EF56");
    expect(readSetupCodeFromHash("")).toBe("");
  });

  test("the setup link prefills the code, hides its field and clears it from the address bar", async () => {
    const container = await render("/install#code=AB12-CD34-EF56", true);

    expect(container.querySelector("h1")?.textContent).toBe("Set up Awesomic");
    expect(container.querySelector("#install-code")).toBeNull();
    expect(replaced).toHaveLength(1);
    expect(JSON.stringify(replaced)).not.toContain("AB12");
  });

  test("without a link the owner types the code, and no money or limit copy appears", async () => {
    const container = await render("/install", true);

    expect(container.querySelector("#install-code")).not.toBeNull();
    expect(container.textContent).toContain("./awesomic setup");
    expect(container.textContent?.toLowerCase()).not.toMatch(/\$|credit|price|limit|plan/);
  });

  test("submitting creates the owner, signs them in and opens the app", async () => {
    const install = spyOn(authApi, "installApi").mockResolvedValue({
      token: "session-token",
      user: { id: "u1", email: "owner@example.test", name: "Owner" } as never,
    });
    const container = await render("/install#code=AB12-CD34-EF56", true);
    await act(async () => {
      setValue(container, "install-name", "Owner");
      setValue(container, "install-email", "owner@example.test");
      setValue(container, "install-password", "OwnerPass1!");
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    expect(install).toHaveBeenCalledWith({
      setupCode: "AB12-CD34-EF56",
      name: "Owner",
      email: "owner@example.test",
      password: "OwnerPass1!",
    });
    expect(useAuthStore.getState().token).toBe("session-token");
    expect(container.querySelector('[data-testid="home"]')).not.toBeNull();
  });

  test("a wrong code shows the server's message and keeps the form", async () => {
    spyOn(authApi, "installApi").mockRejectedValue(new Error("That setup code does not work."));
    const container = await render("/install", true);
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("does not work");
    expect(container.querySelector("form")).not.toBeNull();
  });

  test("an installed Studio sends /install to sign in", async () => {
    const container = await render("/install", false);
    expect(container.querySelector('[data-testid="login-page"]')).not.toBeNull();
  });

  test("sign-in waits for the owner: a Studio with no account sends it to /install", async () => {
    const container = await render("/signin", true);
    expect(container.querySelector("h1")?.textContent).toBe("Set up Awesomic");
  });
});
