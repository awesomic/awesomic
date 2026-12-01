/**
 * A signed-out visitor on a public page (Explore, Trends) gets a 401 from the
 * billing status feed. The loader used to ask again whenever it held no status
 * and was not loading, so that 401 turned into a request loop of dozens a
 * second. Now a signed-out visitor is never asked for, and a failed read stays
 * failed until sign-in resets the store.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

import type { AuthUser } from "../../../api/auth";
import * as authApi from "../../../api/auth";
import * as billingApi from "../../../api/billing";
import { useAuthStore } from "../../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../../stores/authenticated-state-registry";
import { useBillingStore } from "../../../stores/billing-store";
import { useLoadBillingStatus } from "../use-load-billing-status";

let root: Root | null = null;
const spies: Array<{ mockRestore: () => void }> = [];

function Probe() {
  useLoadBillingStatus();
  return null;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  for (const spy of spies.splice(0)) spy.mockRestore();
  useBillingStore.setState({ status: null, isLoading: false, error: null, errorManageUrl: null });
  useAuthStore.setState({ user: null });
});

function stubRefusedRead() {
  spies.push(spyOn(authApi, "getAdmissionModeApi").mockImplementation(async () => "public"));
  const getStatus = mock(async (): Promise<billingApi.BillingStatus> => {
    throw new Error("Unauthorized");
  });
  spies.push(spyOn(billingApi, "getBillingStatus").mockImplementation(getStatus));
  return getStatus;
}

async function settle() {
  // Enough turns for a looping effect to have fired many times over.
  for (let i = 0; i < 20; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount() {
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () => {
    root?.render(<Probe />);
  });
  await settle();
}

describe("useLoadBillingStatus", () => {
  test("a signed-out visitor is never asked for a billing status", async () => {
    const getStatus = stubRefusedRead();
    await mount();
    expect(getStatus).not.toHaveBeenCalled();
  });

  test("a refused read is asked once, not in a loop, and again after sign-in resets the store", async () => {
    const getStatus = stubRefusedRead();
    useAuthStore.setState({ user: { id: "u1", email: "a@b.c", name: "A" } as AuthUser });
    await mount();
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(useBillingStore.getState().error).toBe("Unauthorized");

    // A principal change retires authenticated state, which clears the error.
    await act(async () => {
      resetLiveAuthenticatedState();
    });
    await settle();
    expect(getStatus).toHaveBeenCalledTimes(2);
  });
});
