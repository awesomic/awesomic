import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const authApi = await import("../../api/auth");
const { VerifyEmailPage } = await import("../VerifyEmailPage");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  mock.restore();
});

describe("VerifyEmailPage", () => {
  test("hands the verify link's invite on to the server, so verifying accepts it", async () => {
    const verify = spyOn(authApi, "verifyEmailApi").mockResolvedValue({ message: "Email verified" } as never);
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);

    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/verify-email?token=verify-token&invite=invite-token"]}>
          <Routes>
            <Route path="/verify-email" element={<VerifyEmailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await Promise.resolve();
    });

    expect(verify).toHaveBeenCalledWith("verify-token", "invite-token");
  });
});
