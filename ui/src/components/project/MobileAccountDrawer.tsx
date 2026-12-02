import {
  BarChart3,
  BookOpen,
  CalendarClock,
  CirclePlay,
  Compass,
  Folder,
  Gift,
  LifeBuoy,
  LogOut,
  MessageSquare,
  Puzzle,
  ScanLine,
  Settings2,
  User,
  Wallet,
} from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { AuthUser } from "@/api/auth";
import type { BillingStatus } from "@/api/billing";
import { TeamNameWithPlanBadge } from "@/components/billing/team-plan/TeamPlanBudgetBlock";
import { EnvironmentSwitcher } from "@/components/qr-login/EnvironmentSwitcher";
import { useQrScan } from "@/hooks/use-qr-scan";
import type { TeamPlansResult } from "@/hooks/use-team-plans";
import { displayEmail, personLabel } from "@/lib/display-email";
import { isNativeShell } from "../../lib/runtime-platform";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DrawerTrigger,
  SidebarMenuItem,
} from "../ui";
import {
  AccountBillingBlock,
  AccountDrawerRow,
  AccountDrawerSeparator,
  initialsFor,
  type RailUser,
} from "./sidebar-chrome";

export interface MobileAccountDrawerProps {
  user: RailUser;
  triggerNode: ReactNode;
  wrap: boolean;
  showBillingStatus: boolean;
  showReferrals: boolean;
  showTeamSettings: boolean;
  skillsActive: boolean;
  toolsActive: boolean;
  feedbackActive: boolean;
  scheduledActive: boolean;
  accountOpen: boolean;
  setAccountOpen: Dispatch<SetStateAction<boolean>>;
  /** Members waiting for a plan, shown on "Plans & pricing". */
  planRequests?: number;
  authUser: AuthUser | null;
  impersonator: { email: string } | null;
  isImpersonating: boolean;
  /** Why the last exit failed, shown next to the exit that failed. */
  impersonationError: string | null;
  billingStatus: BillingStatus | null;
  billingLoading: boolean;
  /** The team's per-member plans; a ready read swaps the credits block for the member's own budget. */
  teamPlans: TeamPlansResult;
  logout: () => Promise<void>;
  stopImpersonating: () => Promise<void>;
  navigateFromMenu: (path: string) => void;
  replayWelcome: () => void;
  onInternalNavigation: () => void;
  onOpenFeedback?: (() => void) | undefined;
  onOpenScheduled: () => void;
  onOpenSkills: () => void;
  onOpenTools?: (() => void) | undefined;
  /** Present only while the support Messenger is booted for this user. */
  onOpenSupportChat?: (() => void) | undefined;
}

export function MobileAccountDrawer(props: MobileAccountDrawerProps) {
  const {
    user,
    triggerNode,
    wrap,
    showBillingStatus,
    showReferrals,
    showTeamSettings,
    skillsActive,
    toolsActive,
    feedbackActive,
    scheduledActive,
    accountOpen,
    planRequests = 0,
    setAccountOpen,
    authUser,
    impersonator,
    isImpersonating,
    impersonationError,
    billingStatus,
    billingLoading,
    teamPlans,
    logout,
    stopImpersonating,
    navigateFromMenu,
    replayWelcome,
    onInternalNavigation,
    onOpenFeedback,
    onOpenScheduled,
    onOpenSkills,
    onOpenSupportChat,
  } = props;
  // In the app only: the scanner signs another device in, or this one into another environment.
  const scanQrCode = useQrScan();
  const runAndClose = (action: () => void) => {
    setAccountOpen(false);
    action();
  };
  const menu = (
    <>
      <Drawer open={accountOpen} onOpenChange={setAccountOpen} direction="bottom">
        <DrawerTrigger asChild>{triggerNode}</DrawerTrigger>
        <DrawerContent className="max-h-[85dvh] pb-[max(0.5rem,var(--app-inset-bottom))] [&_button>svg]:scale-120">
          <div className="flex flex-row items-center gap-3 px-4 pb-2 pt-3 text-left">
            <Avatar className="size-10! shrink-0 rounded-full">
              {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" />}
              <AvatarFallback className="rounded-full text-sm">{initialsFor(personLabel(user))}</AvatarFallback>
            </Avatar>
            <div className="grid min-w-0 flex-1 text-left">
              <DrawerTitle className="truncate text-left text-sm font-medium">
                {authUser?.name ?? user.name}
              </DrawerTitle>
              <DrawerDescription className="truncate text-left text-xs text-muted-foreground">
                {displayEmail(authUser?.email ?? user.email)}
              </DrawerDescription>
              {authUser?.teamName && <TeamNameWithPlanBadge teamName={authUser.teamName} />}
            </div>
          </div>
          <div className="overflow-y-auto px-2 pb-2">
            <EnvironmentSwitcher
              title="Environments"
              currentEmail={displayEmail(authUser?.email ?? user.email) ?? ""}
              className="mx-1 mb-2"
            />
            {isImpersonating && (
              <div className="mx-1 mb-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                <span className="block font-medium">Impersonating user</span>
                {impersonator && <span className="block truncate text-warning/80">From {impersonator.email}</span>}
                {impersonationError && <span className="mt-1 block text-warning/90">{impersonationError}</span>}
                <AccountDrawerRow
                  icon={<LogOut />}
                  label="Return to admin"
                  onSelect={() => runAndClose(() => void stopImpersonating().then(onInternalNavigation))}
                  className="mt-1 text-warning"
                />
              </div>
            )}
            {showBillingStatus && (
              <>
                <div className="px-1">
                  <AccountBillingBlock
                    teamPlans={teamPlans}
                    userId={authUser?.id}
                    status={billingStatus}
                    loading={billingLoading}
                    variant="drawer"
                    onUpgrade={
                      isNativeShell() ? undefined : () => runAndClose(() => navigateFromMenu("/settings/billing"))
                    }
                  />
                </div>
                <AccountDrawerSeparator />
              </>
            )}
            {onOpenSupportChat && (
              <AccountDrawerRow
                icon={<LifeBuoy />}
                label="Chat with support"
                onSelect={() => runAndClose(onOpenSupportChat)}
              />
            )}
            {onOpenFeedback && (
              <AccountDrawerRow
                icon={<MessageSquare />}
                label="Forum"
                active={feedbackActive}
                onSelect={() => runAndClose(onOpenFeedback)}
              />
            )}
            <AccountDrawerRow
              icon={<Compass />}
              label="Explore"
              active={skillsActive || toolsActive}
              onSelect={() => runAndClose(onOpenSkills)}
            />
            <AccountDrawerRow
              icon={<CalendarClock />}
              label="Scheduled"
              active={scheduledActive}
              onSelect={() => runAndClose(onOpenScheduled)}
            />
            {/* Documentation lives here, as in the desktop account menu. */}
            <AccountDrawerRow
              icon={<BookOpen />}
              label="Documentation"
              onSelect={() => runAndClose(() => window.location.assign("/docs"))}
            />
            <AccountDrawerRow
              icon={<CirclePlay />}
              label="Replay welcome"
              onSelect={() => runAndClose(replayWelcome)}
            />
            {scanQrCode && !isImpersonating && (
              <AccountDrawerRow icon={<ScanLine />} label="Scan QR code" onSelect={() => runAndClose(scanQrCode)} />
            )}
            <AccountDrawerSeparator />
            <AccountDrawerRow
              icon={<User />}
              label="Account Settings"
              onSelect={() => runAndClose(() => navigateFromMenu("/settings/account"))}
            />
            <AccountDrawerRow
              icon={<Settings2 />}
              label="Agent Settings"
              onSelect={() => runAndClose(() => navigateFromMenu("/settings/agent"))}
            />
            <AccountDrawerRow
              icon={<Puzzle />}
              label="Connected"
              onSelect={() => runAndClose(() => navigateFromMenu("/settings/connected"))}
            />
            {showBillingStatus && !isNativeShell() && (
              <AccountDrawerRow
                icon={<Wallet />}
                label="Plans & pricing"
                onSelect={() => runAndClose(() => navigateFromMenu("/settings/billing"))}
                badge={
                  planRequests > 0 ? (
                    <Badge variant="secondary" aria-label={`${planRequests} plan requests`}>
                      {planRequests}
                    </Badge>
                  ) : null
                }
              />
            )}
            <AccountDrawerRow
              icon={<BarChart3 />}
              label="Usage"
              onSelect={() => runAndClose(() => navigateFromMenu("/settings/usage"))}
            />
            {showReferrals && (
              <AccountDrawerRow
                icon={<Gift />}
                label="Referrals"
                onSelect={() => runAndClose(() => navigateFromMenu("/referrals"))}
              />
            )}
            {showTeamSettings && (
              <AccountDrawerRow
                icon={<Folder />}
                label="Team Settings"
                onSelect={() => runAndClose(() => navigateFromMenu("/settings/team"))}
              />
            )}
            <AccountDrawerSeparator />
            <AccountDrawerRow
              icon={<LogOut />}
              label="Sign Out"
              destructive
              onSelect={() =>
                runAndClose(async () => {
                  await logout();
                  onInternalNavigation();
                })
              }
            />
          </div>
          <DrawerClose className="sr-only">Close account menu</DrawerClose>
        </DrawerContent>
      </Drawer>
    </>
  );
  return wrap ? <SidebarMenuItem>{menu}</SidebarMenuItem> : menu;
}
