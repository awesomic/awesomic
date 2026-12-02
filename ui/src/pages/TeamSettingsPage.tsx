import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  createInvite,
  deleteJoinCode,
  generateJoinCode,
  getInvites,
  getTeamMembers,
  getTeamSettings,
  removeMember,
  revokeInvite,
  type TeamInvite,
  type TeamMember,
  type TeamSettings,
  updateTeamSettings,
} from "@/api/teams";
import { ConnectedList } from "@/components/connect/ConnectedList";
import { useNavV2Active } from "@/components/nav/use-nav-v2-active";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { TeamBudgetPanel } from "@/components/settings/TeamBudgetPanel";
import { TeamGroupsTab, useTeamGroups } from "@/components/settings/TeamGroupsTab";
import { TeamLogoPanel } from "@/components/settings/TeamLogoPanel";
import { TeamMemberDialog } from "@/components/settings/TeamMemberDialog";
import { TeamModelAllowlistPanel } from "@/components/settings/TeamModelAllowlistPanel";
import { TeamUsagePolicyPanel } from "@/components/settings/TeamUsagePolicyPanel";
import { TalentTeamSection } from "@/components/settings/talent/TalentTeamSection";
import { displayTeamRole, spendLimitSummary, spendLimitSummaryVariants } from "@/components/settings/team-member-ui";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { Button, ConfirmDialog, Input, Switch, Tabs, TabsList, TabsTrigger } from "@/components/ui";
import { refreshTeamMembers } from "@/hooks/use-teammates";
import { copyText } from "@/lib/clipboard";
import { displayEmail, personLabel } from "@/lib/display-email";
import { HUMAN_MATCH_INSTALLED } from "@/lib/human-match";
import { useInternalAdmissionMode } from "@/lib/internal-admission";
import { canManageTeamSettings, TEAM_SETTINGS_TABS, type TeamSettingsTabId } from "@/lib/settings-nav";
import { memberModelsLabel, parseTeamModelAllowlist, type TeamModelAllowlist } from "@/lib/team-model-allowlist";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";

type Tab = TeamSettingsTabId;

export function TeamSettingsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const user = useAuthStore((s) => s.user);
  // The sections are items in the settings panel, so the page keeps no tab row of its own.
  const tabsInPanel = useNavV2Active();

  const TABS: Tab[] = TEAM_SETTINGS_TABS.map((entry) => entry.id);
  const rawTab = searchParams.get("tab");
  const tab: Tab = TABS.includes(rawTab as Tab) ? (rawTab as Tab) : "general";

  function setTab(t: Tab) {
    setSearchParams(t === "general" ? {} : { tab: t }, { replace: true });
  }

  // Redirect non-admin/owner users; replace, so Back does not reopen this page and bounce home again.
  useEffect(() => {
    if (user && !canManageTeamSettings(user)) {
      navigate("/", { replace: true });
    }
  }, [user, navigate]);

  if (!user || !canManageTeamSettings(user)) {
    return null;
  }

  return (
    <div className="h-app-screen bg-background text-foreground overflow-auto">
      <main
        aria-label="Team settings"
        className="max-w-wide w-full mx-auto pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] md:pl-[max(1.5rem,var(--app-inset-left))] md:pr-[max(1.5rem,var(--app-inset-right))] pt-[max(1.5rem,var(--app-inset-top))] pb-[max(1.5rem,var(--app-inset-bottom))] md:pt-[max(2rem,var(--app-inset-top))] md:pb-[max(2rem,var(--app-inset-bottom))]"
      >
        <SettingsBackButton />
        <div className="flex items-center gap-4 mb-6">
          <h1 className="text-2xl font-bold text-foreground">Team Settings</h1>
        </div>

        {!tabsInPanel && (
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as Tab)}
            aria-label="Team settings sections"
            className="mb-6"
          >
            <TabsList
              variant="line"
              // A phone gets one swipeable row of thumb-sized pills, bled to the screen edges.
              className="flex h-auto flex-wrap items-center gap-2 bg-transparent p-0 md:flex-nowrap phone:-mx-4 phone:w-auto phone:flex-nowrap phone:justify-start phone:overflow-x-auto phone:px-4 phone:[scrollbar-width:none]"
            >
              {TABS.map((t) => (
                <TabsTrigger
                  key={t}
                  value={t}
                  aria-current={tab === t ? "page" : undefined}
                  className="shrink-0 cursor-pointer rounded-full px-3 py-1.5 text-sm font-medium whitespace-nowrap text-muted-foreground capitalize transition-colors after:hidden hover:bg-muted hover:text-foreground aria-[current=page]:bg-primary aria-[current=page]:text-primary-foreground aria-[current=page]:shadow-sm phone:min-h-11 phone:flex-none phone:px-4"
                >
                  {t}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}

        {/* Tab content */}
        {tab === "general" && <GeneralTab />}
        {tab === "members" && <MembersTab userId={user.id} userRole={user.teamRole ?? "member"} />}
        {tab === "groups" && <TeamGroupsTab />}
        {tab === "invites" && <InvitesTab />}
        {tab === "connected" && (
          <ConnectedList scope="team" scopeId={user.teamId ?? null} onBrowse={() => navigate("/explore?type=apps")} />
        )}
      </main>
    </div>
  );
}

/* ── General Tab ── */

function GeneralTab() {
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const [settings, setSettings] = useState<TeamSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const admissionMode = useInternalAdmissionMode();

  // Team name
  const [teamName, setTeamName] = useState("");
  const [savingName, setSavingName] = useState(false);

  // Domains
  const [newDomain, setNewDomain] = useState("");
  const [savingDomains, setSavingDomains] = useState(false);

  // Join code
  const [joinCodeLoading, setJoinCodeLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [savingHumanMatch, setSavingHumanMatch] = useState(false);

  const loadSettings = useCallback(async () => {
    try {
      const res = await getTeamSettings();
      setSettings(res.team);
      setTeamName(res.team.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load settings");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  async function handleSaveName() {
    if (!teamName.trim() || savingName) return;
    setSavingName(true);
    setError("");
    try {
      const res = await updateTeamSettings({ name: teamName.trim() });
      setSettings(res.team);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSavingName(false);
    }
  }

  async function handleHumanMatchChange(enabled: boolean) {
    if (savingHumanMatch) return;
    setSavingHumanMatch(true);
    setError("");
    try {
      const res = await updateTeamSettings({ humanMatch: enabled });
      setSettings(res.team);
      // Read the user at apply time: a logo upload or session check may have
      // replaced it while this request was in flight.
      const current = useAuthStore.getState().user;
      if (current)
        setUser({
          ...current,
          featureFlags: {
            ...(typeof current.featureFlags === "object" && current.featureFlags
              ? (current.featureFlags as Record<string, unknown>)
              : {}),
            human_match: enabled,
          },
        });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save Human match");
    } finally {
      setSavingHumanMatch(false);
    }
  }

  async function handleAddDomain() {
    if (!newDomain.trim() || !settings || savingDomains) return;
    const domain = newDomain.trim().toLowerCase();
    if (settings.domainAllowlist.includes(domain)) {
      setNewDomain("");
      return;
    }
    setSavingDomains(true);
    setError("");
    try {
      const res = await updateTeamSettings({
        domainAllowlist: [...settings.domainAllowlist, domain],
      });
      setSettings(res.team);
      setNewDomain("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add domain");
    } finally {
      setSavingDomains(false);
    }
  }

  async function handleRemoveDomain(domain: string) {
    if (!settings || savingDomains) return;
    setSavingDomains(true);
    setError("");
    try {
      const res = await updateTeamSettings({
        domainAllowlist: settings.domainAllowlist.filter((d) => d !== domain),
      });
      setSettings(res.team);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove domain");
    } finally {
      setSavingDomains(false);
    }
  }

  async function handleGenerateJoinCode() {
    if (joinCodeLoading) return;
    setJoinCodeLoading(true);
    setError("");
    try {
      const res = await generateJoinCode();
      setSettings((prev) => (prev ? { ...prev, joinCode: res.joinCode } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate join link");
    } finally {
      setJoinCodeLoading(false);
    }
  }

  async function handleDisableJoinCode() {
    if (joinCodeLoading) return;
    setJoinCodeLoading(true);
    setError("");
    try {
      await deleteJoinCode();
      setSettings((prev) => (prev ? { ...prev, joinCode: null } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to disable join link");
    } finally {
      setJoinCodeLoading(false);
    }
  }

  async function handleCopyJoinLink() {
    if (!settings?.joinCode) return;
    const url = `${window.location.origin}/join/${settings.joinCode}`;
    if ((await copyText(url)) === "failed") {
      // The join link is in the field beside the button.
      showManualCopyToast(null);
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const inputClass =
    "bg-muted border border-border rounded-lg px-3 py-2.5 text-foreground placeholder:text-muted-foreground/60 focus:border-foreground focus:outline-none w-full";

  return (
    <div className="flex flex-col gap-6">
      {error && <p className="text-destructive text-sm">{error}</p>}

      {/* Team Name */}
      <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
        <h2 className="text-sm font-medium text-foreground mb-3 phone:text-base">Team Name</h2>
        <div className="flex gap-2">
          <input type="text" value={teamName} onChange={(e) => setTeamName(e.target.value)} className={inputClass} />
          <button
            onClick={handleSaveName}
            disabled={savingName || teamName === settings?.name}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 rounded-full px-4 py-2.5 font-medium disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {savingName ? "Saving..." : "Save"}
          </button>
        </div>
      </div>

      <TeamLogoPanel settings={settings} onSettingsChange={setSettings} />

      <TeamBudgetPanel settings={settings} onSettingsChange={setSettings} />

      <TeamUsagePolicyPanel settings={settings} onSettingsChange={setSettings} />

      {/* Owner-only, like Human match below: this decides what every other
          member may run, so it is not a setting a member changes for the team.
          The server enforces the same rule on PATCH. */}
      {user?.teamRole === "owner" ? (
        <TeamModelAllowlistPanel settings={settings} onSettingsChange={setSettings} />
      ) : null}

      {HUMAN_MATCH_INSTALLED && user?.teamRole === "owner" ? (
        <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
          <h2 className="text-sm font-medium text-foreground mb-3 phone:text-base">Experimental</h2>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-foreground">Human match</p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
                Let your team hire a vetted Awesomic talent from New task. Experimental.
              </p>
            </div>
            <Switch
              aria-label="Human match"
              checked={settings?.humanMatch ?? true}
              disabled={savingHumanMatch}
              onCheckedChange={handleHumanMatchChange}
            />
          </div>
        </div>
      ) : null}

      {admissionMode === "public" ? (
        <>
          {/* Domain Auto-Join */}
          <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
            <h2 className="text-sm font-medium text-foreground mb-1">Domain Auto-Join</h2>
            <p className="text-xs text-muted-foreground mb-3">
              Users who verify an email with these domains automatically join your team.
            </p>

            {settings?.domainAllowlist && settings.domainAllowlist.length > 0 && (
              <div className="flex flex-wrap gap-2 mb-3">
                {settings.domainAllowlist.map((domain) => (
                  <span
                    key={domain}
                    className="inline-flex items-center gap-1.5 bg-muted border border-border rounded-lg px-3 py-1.5 text-sm text-foreground"
                  >
                    {domain}
                    <button
                      onClick={() => handleRemoveDomain(domain)}
                      disabled={savingDomains}
                      className="text-muted-foreground hover:text-destructive cursor-pointer transition-colors"
                    >
                      &times;
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="flex gap-2">
              <input
                type="text"
                value={newDomain}
                onChange={(e) => setNewDomain(e.target.value)}
                placeholder="example.com"
                onKeyDown={(e) => e.key === "Enter" && handleAddDomain()}
                className={inputClass}
              />
              <button
                onClick={handleAddDomain}
                disabled={!newDomain.trim() || savingDomains}
                className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 rounded-full px-4 py-2.5 font-medium disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                Add
              </button>
            </div>
          </div>

          {/* Join Link */}
          <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
            <h2 className="text-sm font-medium text-foreground mb-1">Join Link</h2>
            <p className="text-xs text-muted-foreground mb-3">Share this link to let people join your team.</p>

            {settings?.joinCode ? (
              <div className="flex flex-col gap-3">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={`${window.location.origin}/join/${settings.joinCode}`}
                    readOnly
                    className={inputClass}
                  />
                  <button
                    onClick={() => void handleCopyJoinLink()}
                    className="bg-muted border border-border text-foreground px-4 py-2.5 rounded-lg font-medium hover:bg-muted/50 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {copied ? "Copied!" : "Copy"}
                  </button>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={handleGenerateJoinCode}
                    disabled={joinCodeLoading}
                    className="text-sm text-muted-foreground hover:text-foreground cursor-pointer transition-colors disabled:opacity-50"
                  >
                    Regenerate
                  </button>
                  <button
                    onClick={handleDisableJoinCode}
                    disabled={joinCodeLoading}
                    className="text-sm text-destructive hover:text-destructive/80 cursor-pointer transition-colors disabled:opacity-50"
                  >
                    Disable
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={handleGenerateJoinCode}
                disabled={joinCodeLoading}
                className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 rounded-full px-4 py-2.5 font-medium disabled:opacity-50 cursor-pointer"
              >
                {joinCodeLoading ? "Generating..." : "Generate Join Link"}
              </button>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

/* ── Members Tab ── */

function MembersTab({ userId, userRole }: { userId: string; userRole: string }) {
  const [members, setMembers] = useState<TeamMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadMembers = useCallback(async () => {
    try {
      const res = await getTeamMembers();
      setMembers(res.members);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load members");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const [pendingRemove, setPendingRemove] = useState<string | null>(null);
  const [openMemberId, setOpenMemberId] = useState<string | null>(null);
  const openMember = members.find((m) => m.id === openMemberId) ?? null;
  const [teamAllowlist, setTeamAllowlist] = useState<TeamModelAllowlist | undefined>(undefined);
  const { groups } = useTeamGroups();
  // Members carry their model list only when this viewer may change it.
  const showModels = members.some((member) => member.allowedAgentModels !== undefined);

  useEffect(() => {
    if (!showModels) return;
    let cancelled = false;
    getTeamSettings()
      .then((res) => {
        if (!cancelled) setTeamAllowlist(parseTeamModelAllowlist(res.team.allowedAgentModels));
      })
      .catch(() => {
        // The labels fall back to "Limited"; the models dialog reports its own load error.
      });
    return () => {
      cancelled = true;
    };
  }, [showModels]);

  async function performRemoveMember(memberId: string) {
    setError("");
    try {
      await removeMember(memberId);
      refreshTeamMembers();
      setMembers((prev) => prev.filter((m) => m.id !== memberId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove member");
    }
  }

  function getRoleOptions(): string[] {
    if (userRole === "owner") return ["member", "owner"];
    return ["member"];
  }

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {error && <p className="text-destructive text-sm">{error}</p>}

      {members.map((member) => {
        const isCurrentUser = member.id === userId;
        const initials = personLabel(member, "Teammate").charAt(0).toUpperCase();
        // Everyone on this page manages Team settings (the team owner or a platform admin);
        // only the team owner may touch another owner, and nobody edits themselves here.
        const canManage = !isCurrentUser && (userRole === "owner" || member.role !== "owner");

        const limit = member.spendLimit;
        const limitSummary = limit !== undefined && member.role !== "owner" ? spendLimitSummary(limit) : null;
        const memberAllowlist =
          member.allowedAgentModels === undefined ? null : parseTeamModelAllowlist(member.allowedAgentModels);
        const row = (
          <>
            {/* Avatar */}
            <div className="w-9 h-9 rounded-full bg-foreground text-background flex items-center justify-center text-sm font-medium shrink-0">
              {initials}
            </div>

            {/* Info */}
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground truncate">
                {personLabel(member, "Teammate")}
                {isCurrentUser && <span className="text-muted-foreground font-normal ml-1">(you)</span>}
              </p>
              <p className="text-xs text-muted-foreground truncate">{displayEmail(member.email)}</p>
              {limitSummary && (
                <p className={cn(spendLimitSummaryVariants({ usedUp: limitSummary.usedUp }), "mt-0.5")}>
                  {limitSummary.text}
                </p>
              )}
              {member.groupId && groups && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Group: {groups.find((g) => g.id === member.groupId)?.name}
                </p>
              )}
              {/* Sent only to whoever may change it; quiet unless this person is limited. */}
              {memberAllowlist !== null && (
                <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                  Models: {memberModelsLabel(memberAllowlist, teamAllowlist)}
                </p>
              )}
            </div>

            <span className="text-sm text-muted-foreground capitalize">{displayTeamRole(member.role)}</span>
            {canManage && <ChevronRight className="size-4 text-muted-foreground shrink-0" aria-hidden />}
          </>
        );
        const rowClass = "bg-card border rounded-lg shadow-sm rounded-2xl p-4 flex items-center gap-3 text-left";

        return canManage ? (
          <button
            key={member.id}
            type="button"
            onClick={() => setOpenMemberId(member.id)}
            aria-label={`Edit ${personLabel(member, "Teammate")}`}
            className={cn(rowClass, "w-full cursor-pointer transition-colors hover:bg-muted/50")}
          >
            {row}
          </button>
        ) : (
          <div key={member.id} className={rowClass}>
            {row}
          </div>
        );
      })}

      {members.length === 0 && <p className="text-sm text-muted-foreground text-center py-8">No team members found.</p>}
      <TeamMemberDialog
        member={openMember}
        roleOptions={getRoleOptions()}
        teamAllowlist={teamAllowlist}
        groups={groups}
        onSaved={(saved) => setMembers((prev) => prev.map((m) => (m.id === saved.id ? saved : m)))}
        onClose={() => setOpenMemberId(null)}
        onRemove={() => {
          setPendingRemove(openMemberId);
          setOpenMemberId(null);
        }}
      />
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title="Remove this member from the team?"
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (pendingRemove) void performRemoveMember(pendingRemove);
          setPendingRemove(null);
        }}
      />
      <TalentTeamSection
        onTeamMemberAdded={() => {
          refreshTeamMembers();
          void loadMembers();
        }}
      />
    </div>
  );
}

/* ── Invites Tab ── */

function InvitesTab() {
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // New invite form
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [sending, setSending] = useState(false);

  const loadInvites = useCallback(async () => {
    try {
      const res = await getInvites();
      setInvites(res.invites);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load invites");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInvites();
  }, [loadInvites]);

  async function handleSendInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!inviteEmail.trim() || sending) return;
    setSending(true);
    setError("");
    try {
      const res = await createInvite(inviteEmail.trim(), inviteRole);
      setInvites((prev) => [res.invite, ...prev]);
      setInviteEmail("");
      setInviteRole("member");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create invite link");
    } finally {
      setSending(false);
    }
  }

  async function handleCopyInvite(token: string, inputId: string) {
    const input = document.getElementById(inputId) as HTMLInputElement | null;
    input?.focus();
    input?.select?.();
    input?.setSelectionRange?.(0, input.value.length);
    const url = `${window.location.origin}/invite/${encodeURIComponent(token)}`;
    if ((await copyText(url)) === "copied") toast.success("Invite link copied");
    // The selected field already shows the link; without it, the toast carries it.
    else showManualCopyToast(input ? null : url);
  }

  async function handleRevokeInvite(id: string) {
    setError("");
    try {
      await revokeInvite(id);
      setInvites((prev) => prev.filter((inv) => inv.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke invite");
    }
  }

  const inputClass =
    "bg-muted border border-border rounded-lg px-3 py-2.5 text-foreground placeholder:text-muted-foreground/60 focus:border-foreground focus:outline-none w-full";

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <div className="w-6 h-6 border-2 border-foreground border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {error && <p className="text-destructive text-sm">{error}</p>}

      {/* Invite form */}
      <div className="bg-card border rounded-lg shadow-sm rounded-2xl p-5">
        <h2 className="text-sm font-medium text-foreground mb-3 phone:text-base">Create invite link</h2>
        <form onSubmit={handleSendInvite} className="flex gap-2">
          <input
            type="email"
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
            placeholder="email@example.com"
            required
            className={inputClass}
          />
          <select
            value={inviteRole}
            onChange={(e) => setInviteRole(e.target.value)}
            className="bg-muted border border-border rounded-lg px-2 py-2.5 text-sm text-foreground focus:border-foreground focus:outline-none cursor-pointer"
          >
            <option value="member">Member</option>
          </select>
          <button
            type="submit"
            disabled={sending}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium transition-colors hover:bg-primary/80 rounded-full px-4 py-2.5 font-medium disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {sending ? "Creating..." : "Create link"}
          </button>
        </form>
        <p className="mt-2 text-xs text-muted-foreground">
          Invited people join without a group and see the team's shared work — send candidates a group's link instead.
        </p>
      </div>

      {/* Pending invites */}
      {invites.length > 0 && (
        <div className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-muted-foreground">Pending Invites</h2>
          {invites.map((inv) => {
            const inviteUrl = inv.token ? `${window.location.origin}/invite/${encodeURIComponent(inv.token)}` : null;
            const inputId = `personal-invite-${inv.id}`;
            return (
              <div key={inv.id} className="bg-card border rounded-lg shadow-sm rounded-2xl p-4 flex flex-col gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-foreground truncate">{inv.email}</p>
                    <p className="text-xs text-muted-foreground">
                      {inv.role}
                      {inv.inviterName && ` \u00B7 invited by ${inv.inviterName}`}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRevokeInvite(inv.id)}
                    className="text-sm text-destructive hover:text-destructive/80 cursor-pointer transition-colors"
                  >
                    Revoke
                  </button>
                </div>
                {inviteUrl ? (
                  <div className="flex gap-2">
                    <Input
                      id={inputId}
                      aria-label={`Personal invite link for ${inv.email}`}
                      aria-readonly="true"
                      value={inviteUrl}
                      readOnly
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => inv.token && void handleCopyInvite(inv.token, inputId)}
                    >
                      Copy link
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {invites.length === 0 && <p className="text-sm text-muted-foreground text-center py-4">No pending invites.</p>}
    </div>
  );
}
