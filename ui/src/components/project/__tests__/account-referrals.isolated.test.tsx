import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

let billingVisible = false;
let mobile = false;

function Passthrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

const realUi = await import("@/components/ui");
mock.module("@/components/ui", () => ({
  ...realUi,
  Avatar: Passthrough,
  AvatarFallback: Passthrough,
  AvatarImage: () => null,
  Drawer: Passthrough,
  DrawerClose: Passthrough,
  DrawerContent: Passthrough,
  DrawerDescription: Passthrough,
  DrawerTitle: Passthrough,
  DrawerTrigger: Passthrough,
  DropdownMenu: Passthrough,
  DropdownMenuContent: Passthrough,
  DropdownMenuGroup: Passthrough,
  DropdownMenuItem: Passthrough,
  DropdownMenuSeparator: Passthrough,
  DropdownMenuTrigger: Passthrough,
  SidebarMenuButton: Passthrough,
  SidebarMenuItem: Passthrough,
  useSidebar: () => ({ isMobile: mobile }),
}));
mock.module("@/lib/internal-admission", () => ({ useBillingVisible: () => billingVisible }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      user: null,
      logout: async () => {},
      isImpersonating: false,
      impersonator: null,
      stopImpersonating: async () => {},
    }),
}));
const billingState = { status: null, isLoading: false, error: null, fetchStatus: async () => {} };
mock.module("@/stores/billing-store", () => ({
  useBillingStore: (selector: (state: typeof billingState) => unknown) => selector(billingState),
}));

const { UserMenuItem } = await import("../sidebar-chrome");

function renderMenu(isMobile: boolean, publicDeployment: boolean): string {
  mobile = isMobile;
  billingVisible = publicDeployment;
  return renderToString(
    <MemoryRouter>
      <UserMenuItem
        user={{ name: "Member", email: "member@example.test", avatarUrl: null }}
        showBillingStatus
        onOpenSkills={() => {}}
        onOpenScheduled={() => {}}
        skillsActive={false}
        toolsActive={false}
        feedbackActive={false}
        scheduledActive={false}
        onInternalNavigation={() => {}}
      />
    </MemoryRouter>,
  );
}

describe("account Referrals admission", () => {
  test("invite-only mode hides Referrals from desktop and mobile account menus", () => {
    expect(renderMenu(false, false)).not.toContain("Referrals");
    expect(renderMenu(true, false)).not.toContain("Referrals");
  });

  test("public mode retains Referrals in desktop and mobile account menus", () => {
    expect(renderMenu(false, true)).toContain("Referrals");
    expect(renderMenu(true, true)).toContain("Referrals");
  });

  test("the iOS app hides Referrals from desktop and mobile account menus", () => {
    const previousWindow = globalThis.window;
    Object.assign(globalThis, {
      window: { __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] } },
    });
    try {
      expect(renderMenu(false, true)).not.toContain("Referrals");
      expect(renderMenu(true, true)).not.toContain("Referrals");
    } finally {
      Object.assign(globalThis, { window: previousWindow });
    }
  });
});
