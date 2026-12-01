import { beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const item = {
  id: "55555555-5555-4555-8555-555555555555",
  title: "Launch page",
  category: "emails",
  thumbnailUrl: null,
  accessType: "free" as const,
  sortOrder: 0,
  status: "approved",
  isPublished: true,
  submittedUrl: "https://studio.example.test/tasks/44444444-4444-4444-8444-444444444444?preview=1",
  createdAt: "2026-09-10T00:00:00Z",
};
const replaceMySubmissionCover = mock(async () => ({
  item: { ...item, status: "pending", isPublished: false },
}));
const replaceMySubmissionMotion = mock(async () => ({
  item: { ...item, status: "pending", isPublished: false },
}));
const updateMySubmission = mock(async () => ({ item }));
const withdrawMySubmission = mock(async (_id: string) => undefined);
let fixtureItems: Array<typeof item & { status: string; isPublished: boolean }> = [item];
const navigate = mock((_to: string) => {});
let canSubmit = true;
mock.module("@/lib/trends-submit", () => ({ useTrendsSubmitEnabled: () => canSubmit }));

mock.module("@/api/gallery", () => ({
  fetchMySubmissions: async () => ({
    items: fixtureItems,
    categories: ["emails"],
    categoryOptions: [{ slug: "emails", label: "Email campaigns", published: true }],
  }),
  replaceMySubmissionCover,
  replaceMySubmissionMotion,
  submitGeneration: async () => ({ item }),
  TREND_COVER_ACCEPT: "image/png",
  TREND_MOTION_ACCEPT: "video/mp4",
  trendCoverValidationError: (file: File) => (file.type === "image/png" ? null : "Choose a supported image."),
  trendMotionValidationError: (file: File) => (file.type === "video/mp4" ? null : "Choose a supported video."),
  updateMySubmission,
  withdrawMySubmission,
  detectTrendModels: async () => ({ models: [], categoryHint: null }),
  FreezeRejectedError: class FreezeRejectedError extends Error {},
}));
mock.module("@/components/gallery/trend-model-picker", () => ({
  TrendModelPicker: () => <div data-trend-model-picker />,
}));
mock.module("react-router-dom", () => ({
  useNavigate: () => navigate,
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode; [key: string]: unknown }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
mock.module("sonner", () => ({ toast: { success: () => {}, error: () => {} } }));
mock.module("@/lib/trends-discovery", () => ({
  DEFAULT_TRENDS_CATEGORY: "emails",
  trendCategoryLabel: (value: string, options: Array<{ slug: string; label: string }>) =>
    options.find((option) => option.slug === value)?.label ?? value,
}));

const passthrough = ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
  <div {...props}>{children}</div>
);
mock.module("@/components/ui", () => ({
  AlertDialog: passthrough,
  AlertDialogAction: passthrough,
  AlertDialogCancel: passthrough,
  AlertDialogContent: passthrough,
  AlertDialogDescription: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogHeader: passthrough,
  AlertDialogTitle: passthrough,
  AlertDialogTrigger: passthrough,
  Badge: passthrough,
  Empty: passthrough,
  EmptyContent: passthrough,
  EmptyDescription: passthrough,
  EmptyHeader: passthrough,
  EmptyMedia: passthrough,
  EmptyTitle: passthrough,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button {...props}>{children}</button>
  ),
  Card: passthrough,
  ConfirmDialog: ({ open, confirmLabel, onConfirm }: { open: boolean; confirmLabel: string; onConfirm: () => void }) =>
    open ? (
      <button type="button" data-testid="confirm" onClick={onConfirm}>
        {confirmLabel}
      </button>
    ) : null,
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div data-testid="dialog">{children}</div> : null,
  DialogContent: passthrough,
  DialogDescription: passthrough,
  DialogFooter: passthrough,
  DialogHeader: passthrough,
  DialogTitle: passthrough,
  Field: passthrough,
  FieldDescription: ({ children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) => (
    <p {...props}>{children}</p>
  ),
  FieldError: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div role="alert" {...props}>
      {children}
    </div>
  ),
  FieldGroup: passthrough,
  FieldLabel: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
    <label {...props}>{children}</label>
  ),
  Input: ({ onChange, ...props }: React.InputHTMLAttributes<HTMLInputElement>) => {
    return <input {...props} onChange={onChange} />;
  },
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectContent: passthrough,
  SelectItem: passthrough,
  SelectTrigger: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  SelectValue: passthrough,
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
}));

const { SubmissionCabinetPage } = await import("../SubmissionCabinetPage");
let createdUrls: string[] = [];
let revokedUrls: string[] = [];

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperties(globalThis.URL, {
    createObjectURL: {
      configurable: true,
      value: () => {
        const url = `blob:trend-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      },
    },
    revokeObjectURL: {
      configurable: true,
      value: (url: string) => revokedUrls.push(url),
    },
  });
  return {
    root: createRoot(document.getElementById("root") as HTMLElement),
    container: document.getElementById("root") as HTMLElement,
  };
}

async function renderCabinet() {
  const rendered = setupDom();
  await act(async () => {
    rendered.root.render(<SubmissionCabinetPage />);
    await Promise.resolve();
    await Promise.resolve();
  });
  return rendered;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.includes(label) || candidate.getAttribute("aria-label") === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

async function selectFile(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}

async function submitForm(container: HTMLElement) {
  const form = container.querySelector("#submit-title")?.closest("form");
  if (!form) throw new Error("Missing submission form");
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  createdUrls = [];
  revokedUrls = [];
  replaceMySubmissionCover.mockClear();
  replaceMySubmissionMotion.mockClear();
  updateMySubmission.mockClear();
  navigate.mockClear();
  withdrawMySubmission.mockClear();
  fixtureItems = [item];
  canSubmit = true;
});

describe("SubmissionCabinetPage", () => {
  test("offers exactly one way to submit, and it opens the submission page", async () => {
    const { root, container } = await renderCabinet();

    const doors = Array.from(container.querySelectorAll("button")).filter((candidate) =>
      /submit|upload/i.test(candidate.textContent ?? ""),
    );
    expect(doors).toHaveLength(1);

    await act(async () => doors[0]?.click());
    expect(navigate).toHaveBeenCalledWith("/submissions/new");

    await act(async () => root.unmount());
  });

  test("without the team's Trends flag, keeps the list and Cancel but hides Submit and Edit", async () => {
    canSubmit = false;
    fixtureItems = [{ ...item, status: "pending", isPublished: false }];
    const { root, container } = await renderCabinet();

    expect(container.textContent).toContain(item.title);
    const labels = Array.from(container.querySelectorAll("button")).map((b) => b.textContent ?? "");
    expect(labels.some((label) => /submit a project/i.test(label))).toBe(false);
    expect(labels.some((label) => /^\s*Edit\s*$/.test(label))).toBe(false);
    expect(labels.some((label) => label.includes("Cancel submission"))).toBe(true);

    await act(async () => root.unmount());
  });

  test("labels each submission with the category name from the server", async () => {
    const { root, container } = await renderCabinet();
    expect(container.textContent).toContain("Email campaigns");
    await act(async () => root.unmount());
  });

  test("edits with the full submission form: link, description, tags and both covers", async () => {
    const { root, container } = await renderCabinet();
    await act(async () => button(container, "Edit").click());

    await selectFile(
      container.querySelector<HTMLInputElement>("#submit-cover") as HTMLInputElement,
      new File(["image"], "cover.png", { type: "image/png" }),
    );
    await selectFile(
      container.querySelector<HTMLInputElement>("#submit-motion") as HTMLInputElement,
      new File(["clip"], "hover.mp4", { type: "video/mp4" }),
    );
    expect(container.querySelector("#submit-description")).not.toBeNull();
    expect(container.querySelector("#submit-tags")).not.toBeNull();
    expect(button(container, "Save changes").getAttribute("type")).toBe("submit");
    await submitForm(container);

    expect(replaceMySubmissionCover).toHaveBeenCalledTimes(1);
    expect(replaceMySubmissionMotion).toHaveBeenCalledTimes(1);
    // The link was not touched, so it is not resent: a resent link would
    // count as a new source and drop the case's frozen copy.
    const patchSent = updateMySubmission.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
    expect(patchSent).toBeDefined();
    expect(patchSent).not.toHaveProperty("submittedUrl");

    await act(async () => root.unmount());
  });

  test("offers Cancel submission only before a project is published, behind a confirmation", async () => {
    const published = await renderCabinet();
    expect(published.container.textContent).not.toContain("Cancel submission");
    await act(async () => published.root.unmount());

    fixtureItems = [{ ...item, status: "pending", isPublished: false }];
    const { root, container } = await renderCabinet();
    await act(async () => button(container, "Cancel submission").click());
    expect(withdrawMySubmission).not.toHaveBeenCalled();
    await act(async () => {
      (container.querySelector("[data-testid='confirm']") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(withdrawMySubmission).toHaveBeenCalledWith(item.id);
    expect(container.textContent).not.toContain(item.title);

    await act(async () => root.unmount());
  });

  test("announces a rejected file and releases its preview when editing closes", async () => {
    const { root, container } = await renderCabinet();
    await act(async () => button(container, "Edit").click());

    const cover = container.querySelector<HTMLInputElement>("#submit-cover") as HTMLInputElement;
    await selectFile(cover, new File(["svg"], "unsafe.svg", { type: "image/svg+xml" }));
    expect(container.querySelector("#submit-cover-error")?.getAttribute("role")).toBe("alert");
    expect(cover.getAttribute("aria-invalid")).toBe("true");
    expect(replaceMySubmissionCover).not.toHaveBeenCalled();

    await selectFile(cover, new File(["image"], "cover.png", { type: "image/png" }));
    await act(async () => button(container, "Cancel").click());
    expect(revokedUrls).toEqual(["blob:trend-1"]);

    await act(async () => root.unmount());
  });
});
