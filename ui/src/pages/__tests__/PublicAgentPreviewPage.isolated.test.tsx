import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

const firstAssets = new Map([["asset-1", { url: "/hero.png", kind: "image" as const }]]);
const secondAssets = new Map([["asset-2", { url: "/detail.png", kind: "image" as const }]]);
let currentContent = {
  kind: "html" as const,
  html: "<html><body>first</body></html>",
  documentNonce: "nonce-1",
  lazyAssets: firstAssets,
};
const bridgeCalls: Array<{
  iframe: HTMLIFrameElement;
  documentNonce: string;
  assets: ReadonlyMap<string, unknown>;
  fetchInit?: RequestInit;
}> = [];
const detachCalls: number[] = [];
const guestLayer = "guest-comment-layer";
const memberLayer = "member-comment-layer";
let currentUser: { id: string; name: string } | null = null;

mock.module("react-router-dom", () => ({
  useParams: () => ({ sessionId: "session-1" }),
  useSearchParams: () => [new URLSearchParams("file=index.html"), () => undefined],
  useNavigate: () => () => undefined,
  useLocation: () => ({ pathname: "/share/agent/session-1/preview", search: "?file=index.html" }),
}));
mock.module("@/components/canvas/preview-renderers/MarkdownDocument", () => ({
  MarkdownDocument: () => null,
}));
mock.module("@/components/comments/PreviewCommentLayer", () => ({
  GuestPreviewComments: () => <div data-testid={guestLayer} />,
  MemberPreviewComments: () => <div data-testid={memberLayer} />,
}));
mock.module("@/components/icons", () => ({
  ChatBubbleIcon: () => null,
  ChevronLeftIcon: () => null,
  ChevronRightIcon: () => null,
}));
mock.module("@/components/preview/ViewProjectButton", () => ({
  ViewProjectButton: () => <button type="button" data-testid="view-project" />,
}));
mock.module("@/components/preview/PreviewLoadState", () => ({ PreviewLoadState: () => null }));
mock.module("@/components/content-reports/ReportContentButton", () => ({ ReportContentButton: () => null }));
mock.module("@/components/ui", () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  Toggle: ({
    children,
    variant: _variant,
    size: _size,
    pressed: _pressed,
    onPressedChange: _onPressedChange,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & {
    children?: ReactNode;
    variant?: string;
    size?: string;
    pressed?: boolean;
    onPressedChange?: (pressed: boolean) => void;
  }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

mock.module("@/hooks/use-public-agent-preview", () => ({
  usePublicAgentPreview: () => ({ content: currentContent, error: null, errorReason: null, retry: () => undefined }),
  buildCurrentViewerPreviewFetchInit: (signal: AbortSignal): RequestInit => ({
    credentials: "include",
    headers: { Authorization: "Bearer viewer-token" },
    signal,
  }),
}));
mock.module("@/lib/agent-preview-lazy-assets", () => ({
  attachLazyPreviewAssetBridge: (options: (typeof bridgeCalls)[number]) => {
    bridgeCalls.push(options);
    const index = detachCalls.push(0) - 1;
    return () => {
      detachCalls[index] += 1;
    };
  },
}));
mock.module("@/lib/artifact-iframe-sandbox", () => ({ ARTIFACT_IFRAME_SANDBOX: "allow-scripts" }));
mock.module("@/lib/preview-arrow-relay", () => ({ shouldIgnorePreviewArrowKey: () => false }));
mock.module("@/lib/preview-navigation", () => ({
  formatSlideLabel: () => "Slide",
  isPresentationSlidePath: () => false,
  presentationBundleRootFromSlidePath: () => null,
  slideIndexFromPath: () => undefined,
  slidePathFromIndex: () => null,
}));
mock.module("@/lib/public-agent-preview-navigation", () => ({
  buildCredentialFreePublicPreviewUrl: () => "/api/agent/sessions/session-1/files/index.html",
  probePublicPreviewNeighbors: async () => ({ previous: false, next: false }),
  publicPreviewNeighborsForPaths: () => ({ previous: false, next: false }),
}));
mock.module("@/lib/share-return-intent", () => ({ stashShareReturn: () => undefined }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (
    selector: (state: { user: typeof currentUser; isLoading: boolean; logout: () => Promise<void> }) => unknown,
  ) => selector({ user: currentUser, isLoading: false, logout: async () => undefined }),
}));

const { PublicAgentPreviewPage } = await import("../PublicAgentPreviewPage");

describe("PublicAgentPreviewPage lazy asset bridge", () => {
  it("forwards the prepared manifest with viewer auth and cleans up on document replacement", async () => {
    const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: parsed.document,
      window: parsed.window,
      HTMLElement: parsed.window.HTMLElement,
      HTMLIFrameElement: parsed.window.HTMLIFrameElement,
      SVGElement: parsed.window.SVGElement,
      Event: parsed.window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = parsed.document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);

    await act(async () => root.render(<PublicAgentPreviewPage />));

    expect(container.querySelector('[aria-label^="Comments:"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="${guestLayer}"]`)).not.toBeNull();
    expect(container.querySelector('[data-testid="view-project"]')).toBeNull();

    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
    });
    await act(async () => root.render(<PublicAgentPreviewPage />));
    expect(container.querySelector('[aria-label^="Comments:"]')).toBeNull();
    expect(container.querySelector(`[data-testid="${guestLayer}"]`)).toBeNull();

    currentUser = { id: "member-1", name: "Local Member" };
    await act(async () => root.render(<PublicAgentPreviewPage />));
    expect(container.querySelector('[aria-label^="Comments:"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="${memberLayer}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="${guestLayer}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="view-project"]')).not.toBeNull();

    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]?.iframe).toBe(container.querySelector("iframe"));
    expect(bridgeCalls[0]?.documentNonce).toBe("nonce-1");
    expect(bridgeCalls[0]?.assets).toBe(firstAssets);
    expect(bridgeCalls[0]?.fetchInit?.credentials).toBe("include");
    expect(new Headers(bridgeCalls[0]?.fetchInit?.headers).get("Authorization")).toBe("Bearer viewer-token");
    expect(bridgeCalls[0]?.fetchInit?.signal?.aborted).toBe(false);

    currentContent = {
      kind: "html",
      html: "<html><body>second</body></html>",
      documentNonce: "nonce-2",
      lazyAssets: secondAssets,
    };
    await act(async () => root.render(<PublicAgentPreviewPage />));

    expect(detachCalls[0]).toBe(1);
    expect(bridgeCalls[0]?.fetchInit?.signal?.aborted).toBe(true);
    expect(bridgeCalls).toHaveLength(2);
    expect(bridgeCalls[1]?.documentNonce).toBe("nonce-2");
    expect(bridgeCalls[1]?.assets).toBe(secondAssets);

    await act(async () => root.unmount());
    expect(detachCalls).toEqual([1, 1]);
    expect(bridgeCalls[1]?.fetchInit?.signal?.aborted).toBe(true);
  });
});
