import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

const RETURN_TO_STUDIO_COPY = "Return to Awesomic from your Home Screen to continue.";

const authState = {
  user: null,
  login: async () => {},
  register: async () => ({ autoLoggedIn: false }),
  error: null,
  clearError: () => {},
};

const useAuthStore = Object.assign(<T,>(selector: (state: typeof authState) => T): T => selector(authState), {
  setState: () => {},
});

const realAuthApi = await import("../../api/auth");
mock.module("@/api/auth", () => ({
  ...realAuthApi,
  confirmPasswordResetApi: async () => ({ message: "Password updated" }),
  getAdmissionModeApi: async () => "public",
  requestPasswordResetApi: async () => ({ message: "Reset request received" }),
  verifyEmailApi: async () => ({ message: "Email verified" }),
}));

mock.module("@/components/auth/AuthForms", () => ({
  AUTH_ERROR_CLASS: "",
  AUTH_LINK_CLASS: "",
  AUTH_PRIMARY_BUTTON_CLASS: "",
  AUTH_SECONDARY_BUTTON_CLASS: "",
  LoginForm: () => null,
  RegisterForm: () => null,
  ForgotForm: () => null,
  ResetForm: ({ onSubmit }: { onSubmit: (values: { password: string; confirmPassword: string }) => Promise<void> }) => {
    const submitted = useRef(false);
    useEffect(() => {
      if (submitted.current) return;
      submitted.current = true;
      void onSubmit({ password: "new-password-123", confirmPassword: "new-password-123" });
    }, [onSubmit]);
    return null;
  },
}));

mock.module("@/components/marketing/MarketingShell", () => ({
  MarketingShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  MarketingAuthCard: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}));

const realNewTaskDraft = await import("../../lib/new-task-draft");
mock.module("@/lib/new-task-draft", () => ({
  ...realNewTaskDraft,
  HOME_PATH: "/board",
  LOGIN_PATH: "/login",
  SIGNUP_PATH: "/signup",
  buildPostLoginDestination: () => "/board",
}));
mock.module("@/lib/resume-clone-intent", () => ({ navigateAfterAuth: async () => {} }));
const realStorageKeys = await import("../../lib/storage-keys");
mock.module("@/lib/storage-keys", () => ({
  ...realStorageKeys,
  STORAGE_KEYS: { authToken: "auth_token", newTaskDraftText: "draft", connectReturnToIntent: "connect-return" },
}));
mock.module("@/stores/auth-store", () => ({ useAuthStore }));

const { LoginPage } = await import("../LoginPage");
const { VerifyEmailPage } = await import("../VerifyEmailPage");

afterAll(() => {
  mock.restore();
});

function setupDom(): { root: ReturnType<typeof createRoot>; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLDivElement: window.HTMLDivElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    localStorage: new Map(),
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container: container as unknown as HTMLElement };
}

async function renderPage(page: React.ReactNode, initialEntry: string): Promise<string> {
  const { root, container } = setupDom();
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[initialEntry]}>{page}</MemoryRouter>);
    await Promise.resolve();
    await Promise.resolve();
  });
  const html = container.textContent ?? "";
  await act(async () => {
    root.unmount();
  });
  return html;
}

describe("iOS Home Screen return guidance", () => {
  test("renders after email verification succeeds", async () => {
    expect(await renderPage(<VerifyEmailPage />, "/verify-email?token=verification-token")).toContain(
      RETURN_TO_STUDIO_COPY,
    );
  });

  test("renders after a password reset succeeds", async () => {
    expect(await renderPage(<LoginPage />, "/login?reset_token=reset-token")).toContain(RETURN_TO_STUDIO_COPY);
  });
});
