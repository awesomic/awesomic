import {
  BarChart3,
  BookOpen,
  Cable,
  CalendarClock,
  ChevronsUpDown,
  CirclePlay,
  Compass,
  Folder,
  Gift,
  LifeBuoy,
  LogOut,
  MessageSquare,
  Puzzle,
  Settings2,
  User,
  Wallet,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { displayEmail, personLabel } from "@/lib/display-email";
import { useOpenPlanRequestCount } from "../../hooks/use-open-plan-request-count";
import { type TeamPlansResult, useTeamPlans } from "../../hooks/use-team-plans";
import { trialMeterView } from "../../lib/billing/trial-meter";
import { useBillingVisible } from "../../lib/internal-admission";
import { WELCOME_REPLAY_PATH, welcomeReplayReplacesEntry } from "../../lib/onboarding/onboarding-state";
import { isNativeShell } from "../../lib/runtime-platform";
import { canManageTeamSettings } from "../../lib/settings-nav";
import { showSupportMessenger } from "../../lib/support-messenger";
import { deriveMemberBudget } from "../../lib/team-plans/member-budget";
import { useAuthStore } from "../../stores/auth-store";
import { useBillingStore } from "../../stores/billing-store";
import { useSupportMessengerStore } from "../../stores/support-messenger-store";
import { TrialMeter } from "../billing/TrialMeter";
import { TeamNameWithPlanBadge, TeamPlanBudgetBlock } from "../billing/team-plan/TeamPlanBudgetBlock";
import { StudioBrandLogo } from "../shell/StudioBrandLogo";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui";
import { cn } from "../ui/cn";
import { MobileAccountDrawer } from "./MobileAccountDrawer";

export interface RailUser {
  name: string;
  email: string;
  avatarUrl: string | null;
}

export function initialsFor(value: string): string {
  return value
    .split(/\s+|@/)
    .map((word) => word[0] ?? "")
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

export function SidebarHeaderRow() {
  const { isMobile, setOpenMobile } = useSidebar();
  if (isMobile) {
    return (
      <div
        data-sidebar-header-row
        className="flex items-center justify-between px-[calc(var(--app-inset-left)+0.375rem)] pt-[calc(var(--app-inset-top)+0.125rem)]"
      >
        <StudioBrandLogo data-sidebar-logo className="pointer-events-none ml-1 h-6" teamClassName="h-8 max-w-40" />
        <button
          type="button"
          data-sidebar-close
          onClick={() => setOpenMobile(false)}
          aria-label="Close menu"
          className="flex size-11 items-center justify-center rounded-full text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-accent focus-visible:bg-sidebar-accent"
        >
          <X className="size-4" />
        </button>
      </div>
    );
  }
  return null;
}

export function UserMenuItem({
  user,
  showBillingStatus,
  onOpenSkills,
  onOpenTools,
  onOpenFeedback,
  onOpenScheduled,
  skillsActive,
  toolsActive,
  feedbackActive,
  scheduledActive,
  onInternalNavigation,
  trigger,
  wrap = true,
  variant = "sidebar",
}: {
  user: RailUser;
  showBillingStatus: boolean;
  onOpenSkills: () => void;
  onOpenTools?: (() => void) | undefined;
  onOpenFeedback?: (() => void) | undefined;
  onOpenScheduled: () => void;
  skillsActive: boolean;
  toolsActive: boolean;
  feedbackActive: boolean;
  scheduledActive: boolean;
  onInternalNavigation: () => void;
  trigger?: ReactNode;
  wrap?: boolean;
  /** `rail` is the avatar at the foot of the icon rail: a slimmer menu about the reader and their account. */
  variant?: "sidebar" | "rail";
}) {
  const rail = variant === "rail";
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const authUser = useAuthStore((state) => state.user);
  const logout = useAuthStore((state) => state.logout);
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const impersonator = useAuthStore((state) => state.impersonator);
  const stopImpersonating = useAuthStore((state) => state.stopImpersonating);
  // An exit that could not end the session says so here, next to the exit
  // that failed. Without it the click closes the menu and says nothing.
  const impersonationError = useAuthStore((state) => state.impersonationError);
  const billingStatus = useBillingStore((state) => state.status);
  const billingLoading = useBillingStore((state) => state.isLoading);
  const billingError = useBillingStore((state) => state.error);
  const fetchBillingStatus = useBillingStore((state) => state.fetchStatus);
  const billingVisible = useBillingVisible();
  const { isMobile } = useSidebar();
  const [accountOpen, setAccountOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const planRequests = useOpenPlanRequestCount(billingVisible && !isNativeShell() && (menuOpen || accountOpen));
  const teamPlans = useTeamPlans({
    enabled: billingVisible && showBillingStatus && Boolean(authUser),
    sharedFor: authUser?.id ?? null,
  });
  const reloadTeamPlans = teamPlans.reload;
  const accountMenuOpen = menuOpen || accountOpen;
  // The budget moves as agents spend it, and after an owner changes plans: read it
  // again each time the menu opens, keeping what is shown until the answer lands.
  useEffect(() => {
    if (accountMenuOpen) reloadTeamPlans();
  }, [accountMenuOpen, reloadTeamPlans]);
  const supportChatReady = useSupportMessengerStore((state) => state.ready);
  const onOpenSupportChat = supportChatReady ? () => showSupportMessenger() : undefined;

  useEffect(() => {
    if (billingVisible && showBillingStatus && !billingStatus && !billingLoading && !billingError)
      void fetchBillingStatus();
  }, [billingStatus, billingLoading, billingError, billingVisible, fetchBillingStatus, showBillingStatus]);

  const showTeamSettings = canManageTeamSettings(authUser);
  const navigateFromMenu = (path: string) => {
    navigate(path);
    onInternalNavigation();
  };
  const replayWelcome = () => {
    navigate(WELCOME_REPLAY_PATH, { replace: welcomeReplayReplacesEntry(pathname) });
    onInternalNavigation();
  };

  const triggerButton = (
    <SidebarMenuButton
      size="lg"
      className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
    >
      <Avatar className="size-8 rounded-md">
        {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" />}
        <AvatarFallback className="rounded-md text-xs">{initialsFor(personLabel(user))}</AvatarFallback>
      </Avatar>
      <div
        data-account-trigger-text
        className="grid flex-1 text-left text-xs leading-tight group-data-[collapsible=icon]:hidden"
      >
        <span data-account-trigger-name className="truncate font-medium">
          {personLabel(user)}
        </span>
        <span className="truncate text-sidebar-foreground/55">{displayEmail(user.email)}</span>
      </div>
      <ChevronsUpDown
        data-account-trigger-chevron
        className="ml-auto size-4 text-sidebar-foreground/55 group-data-[collapsible=icon]:hidden"
      />
    </SidebarMenuButton>
  );
  const triggerNode = trigger ?? triggerButton;

  const accountDrawerProps = {
    user,
    triggerNode,
    wrap,
    showBillingStatus: showBillingStatus && billingVisible,
    showReferrals: billingVisible && !isNativeShell(),
    showTeamSettings,
    skillsActive,
    toolsActive,
    feedbackActive,
    scheduledActive,
    accountOpen,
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
    onOpenTools,
    onOpenSupportChat,
    planRequests,
  };
  if (isMobile) return <MobileAccountDrawer {...accountDrawerProps} />;

  const menu = (
    <DropdownMenu onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        {rail ? (
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label="Account menu"
            className="app-region-no-drag size-8 rounded-lg hover:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
          >
            <Avatar className="size-8 rounded-md">
              {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" />}
              <AvatarFallback className="rounded-md text-xs">{initialsFor(personLabel(user))}</AvatarFallback>
            </Avatar>
          </Button>
        ) : (
          <SidebarMenuButton
            size="lg"
            className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
          >
            <Avatar className="size-8 rounded-md">
              {user.avatarUrl && <AvatarImage src={user.avatarUrl} alt="" />}
              <AvatarFallback className="rounded-md text-xs">{initialsFor(personLabel(user))}</AvatarFallback>
            </Avatar>
            <div className="grid flex-1 text-left text-xs leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate font-medium">{personLabel(user)}</span>
              <span className="truncate text-sidebar-foreground/55">{displayEmail(user.email)}</span>
            </div>
            <ChevronsUpDown className="ml-auto size-4 text-sidebar-foreground/55 group-data-[collapsible=icon]:hidden" />
          </SidebarMenuButton>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={isMobile ? "bottom" : "right"}
        align="end"
        sideOffset={rail ? 8 : 4}
        className="w-64 rounded-lg"
      >
        <div className="px-2 py-1.5">
          <p className="truncate text-sm font-medium text-foreground">{authUser?.name ?? user.name}</p>
          <p className="truncate text-xs text-muted-foreground">{displayEmail(authUser?.email ?? user.email)}</p>
          {authUser?.teamName && <TeamNameWithPlanBadge teamName={authUser.teamName} className="mt-0.5" />}
        </div>
        <DropdownMenuSeparator />
        {isImpersonating && (
          <>
            <div className="mx-2 my-1 rounded-md border border-warning/30 bg-warning/10 px-2 py-1.5 text-xs text-warning">
              <span className="block font-medium">Impersonating user</span>
              {impersonator && <span className="block truncate text-warning/80">From {impersonator.email}</span>}
              {impersonationError && <span className="mt-1 block text-warning/90">{impersonationError}</span>}
            </div>
            <DropdownMenuItem
              onSelect={() => void stopImpersonating().then(onInternalNavigation)}
              className="text-warning focus:text-warning"
            >
              Return to admin
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {billingVisible && showBillingStatus && (
          <>
            <AccountBillingBlock
              teamPlans={teamPlans}
              userId={authUser?.id}
              status={billingStatus}
              loading={billingLoading}
              onUpgrade={isNativeShell() ? undefined : () => navigateFromMenu("/settings/billing")}
            />
            <DropdownMenuSeparator />
          </>
        )}
        {rail ? (
          <>
            <DropdownMenuGroup>
              {authUser?.id && (
                <DropdownMenuItem onSelect={() => navigateFromMenu(`/u/${authUser.id}`)}>
                  <User />
                  View profile
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/account")}>
                <Settings2 />
                Account settings
              </DropdownMenuItem>
              {billingVisible && !isNativeShell() && (
                <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/billing")}>
                  <Wallet />
                  Plans &amp; pricing
                  {planRequests > 0 ? (
                    <Badge variant="secondary" className="ml-auto" aria-label={`${planRequests} plan requests`}>
                      {planRequests}
                    </Badge>
                  ) : null}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem asChild>
                <a href="/docs">
                  <BookOpen />
                  Documentation
                </a>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={replayWelcome}>
                <CirclePlay />
                Replay welcome
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        ) : (
          <>
            <DropdownMenuGroup>
              {onOpenSupportChat && (
                <DropdownMenuItem onSelect={onOpenSupportChat}>
                  <LifeBuoy />
                  Chat with support
                </DropdownMenuItem>
              )}
              {onOpenFeedback && (
                <DropdownMenuItem
                  onSelect={onOpenFeedback}
                  aria-current={feedbackActive ? "page" : undefined}
                  className={cn(feedbackActive && "font-medium text-foreground")}
                >
                  <MessageSquare />
                  Forum
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={onOpenSkills}
                aria-current={skillsActive || toolsActive ? "page" : undefined}
                className={cn((skillsActive || toolsActive) && "font-medium text-foreground")}
              >
                <Compass />
                Explore
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={onOpenScheduled}
                aria-current={scheduledActive ? "page" : undefined}
                className={cn(scheduledActive && "font-medium text-foreground")}
              >
                <CalendarClock />
                Scheduled
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={replayWelcome}>
                <CirclePlay />
                Replay welcome
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/account")}>
                <User />
                Account Settings
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/agent")}>
                <Settings2 />
                Agent Settings
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/agent#connect")}>
                <Cable />
                Connect agents
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/connected")}>
                <Puzzle />
                Connected
              </DropdownMenuItem>
              {billingVisible && !isNativeShell() && (
                <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/billing")}>
                  <Wallet />
                  Plans &amp; pricing
                  {planRequests > 0 ? (
                    <Badge variant="secondary" className="ml-auto" aria-label={`${planRequests} plan requests`}>
                      {planRequests}
                    </Badge>
                  ) : null}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/usage")}>
                <BarChart3 />
                Usage
              </DropdownMenuItem>
              {billingVisible && !isNativeShell() && (
                <DropdownMenuItem onSelect={() => navigateFromMenu("/referrals")}>
                  <Gift />
                  Referrals
                </DropdownMenuItem>
              )}
              {showTeamSettings && (
                <DropdownMenuItem onSelect={() => navigateFromMenu("/settings/team")}>
                  <Folder />
                  Team Settings
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          variant="destructive"
          onSelect={async () => {
            await logout();
            onInternalNavigation();
          }}
        >
          <LogOut />
          Sign Out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return rail ? menu : <SidebarMenuItem>{menu}</SidebarMenuItem>;
}

export function AccountDrawerRow({
  icon,
  label,
  active,
  destructive,
  onSelect,
  className,
  badge,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  destructive?: boolean;
  onSelect: () => void;
  className?: string;
  /** Trailing count, e.g. open plan requests. */
  badge?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex min-h-11 w-full items-center gap-3 rounded-md px-3 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground",
        active && "font-medium text-foreground",
        destructive && "text-destructive [&>svg]:text-destructive",
        className,
      )}
    >
      {icon}
      <span className="flex-1 truncate">{label}</span>
      {badge}
    </button>
  );
}

export function AccountDrawerSeparator() {
  return <div className="mx-3 my-1 h-px bg-border" />;
}

/**
 * The account menu's billing block. A member of a team on per-member plans sees
 * their own plan budget, which nobody can top up; every other account sees the
 * credits block as before. During a free trial the trial meter replaces both.
 * Until the team answers, the loading line stands in for both so neither flashes
 * in before the other.
 */
export function AccountBillingBlock({
  teamPlans,
  userId,
  status,
  loading,
  onUpgrade,
  variant = "menu",
}: {
  teamPlans: TeamPlansResult;
  userId: string | undefined;
  status: ReturnType<typeof useBillingStore.getState>["status"];
  loading: boolean;
  onUpgrade?: (() => void) | undefined;
  variant?: "menu" | "drawer";
}) {
  // A trial only runs without a paid plan, so its meter takes the place of the Free block.
  if (trialMeterView(status?.trial))
    return <TrialMeter trial={status?.trial} onSeePlans={onUpgrade} variant={variant} />;
  if (teamPlans.state === "loading")
    return <div className="px-2 py-1.5 text-xs text-muted-foreground">Loading balance…</div>;
  // A viewer is sent every member, so the caller is found by id rather than assumed to be the only row.
  const own =
    teamPlans.state === "ready" ? teamPlans.view.members.find((member) => member.userId === userId) : undefined;
  if (teamPlans.state === "ready" && own) {
    return (
      <TeamPlanBudgetBlock
        budget={deriveMemberBudget(own, teamPlans.view.subscription)}
        onSeePlan={onUpgrade}
        variant={variant}
      />
    );
  }
  return <BillingMenuBlock status={status} loading={loading} onUpgrade={onUpgrade} variant={variant} />;
}

function BillingMenuBlock({
  status,
  loading,
  onUpgrade,
  variant = "menu",
}: {
  status: ReturnType<typeof useBillingStore.getState>["status"];
  loading: boolean;
  onUpgrade?: (() => void) | undefined;
  variant?: "menu" | "drawer";
}) {
  if (loading && !status) return <div className="px-2 py-1.5 text-xs text-muted-foreground">Loading balance…</div>;
  if (!status || status.limit <= 0) {
    if (!onUpgrade)
      return (
        <div className="px-2 py-1.5 text-xs text-muted-foreground">
          {status?.planName ?? "Free plan"} — account balance
        </div>
      );
    if (variant === "drawer") {
      return (
        <AccountDrawerRow
          icon={<Wallet />}
          label={`${status?.planName ?? "Free plan"} — Upgrade to top up`}
          onSelect={onUpgrade}
        />
      );
    }
    return (
      <DropdownMenuItem onSelect={onUpgrade}>
        <Wallet />
        <span>
          {status?.planName ?? "Free plan"} <span className="text-muted-foreground">(Upgrade to top up)</span>
        </span>
      </DropdownMenuItem>
    );
  }
  const credits = Math.max(0, status.creditBalance);
  const limit = status.limit;
  const ratio = limit > 0 ? Math.min(1, credits / limit) : 0;
  return (
    <div className="space-y-1.5 px-2 py-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="text-muted-foreground">Credits</span>
        <span className="font-mono tabular-nums">
          ${credits.toFixed(2)} <span className="text-muted-foreground">/ ${limit.toFixed(2)}</span>
        </span>
      </div>
      <div className="h-1 w-full overflow-hidden rounded-full bg-muted/50">
        <div
          aria-hidden="true"
          className={
            ratio <= 0.1 ? "h-full bg-destructive" : ratio <= 0.3 ? "h-full bg-warning" : "h-full bg-foreground"
          }
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
    </div>
  );
}
