import * as v from "valibot";
import { CODEX_ROUTES, type CodexRoute } from "@/lib/company-codex-route";
import { request } from "./client";

export interface TeamSettings {
  id: string;
  name: string;
  slug: string;
  domainAllowlist: string[];
  joinCode: string | null;
  maxUsagePerUserMonthlyUsd: number | null;
  /**
   * Models the owner permits the team to run, or `null` when the owner has set
   * no restriction. Deliberately nullable rather than `[]` the way
   * `domainAllowlist` is: "no allowlist, everything runs" and "restricted to
   * these" are different states, and an empty array would read as a team that
   * may run nothing.
   */
  allowedAgentModels: string[] | null;
  /**
   * The image and video equivalents (migration 272), under the same nullable
   * contract and independent of the text list: restricting chat models says
   * nothing about what media the team may generate.
   */
  allowedImageModels: string[] | null;
  allowedVideoModels: string[] | null;
  createdAt: string;
  /** The team's custom logo URL, or `null` for default Awesomic branding. */
  logoUrl: string | null;
  humanMatch: boolean;
  /**
   * The team-wide budget a platform admin set, or `null` when the team runs on
   * its subscription and top-ups instead. One-time, not monthly; read-only here.
   */
  teamBudget: TeamBudget | null;
  /** One-time budget each new member gets when they join; `null` when there is none. */
  newMemberBudgetUsd: number | null;
}

/**
 * The team's budget in margined dollars as the turn gate counts them.
 * `remainingUsd` can be negative: a turn admitted with budget left may finish past it.
 */
export interface TeamBudget {
  budgetUsd: number;
  spentUsd: number;
  remainingUsd: number;
}

/**
 * A member's spending limit in this team, in margined dollars as the turn gate
 * counts them. `remainingUsd` can be negative: a turn admitted with limit left
 * may finish past it.
 */
export interface MemberSpendLimit {
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
}

export interface TeamMember {
  id: string;
  name: string | null;
  email: string;
  role: string;
  avatarUrl: string | null;
  joinedAt: string;
  /**
   * Sent only to whoever manages Team settings: `null` when this member has no
   * limit, absent when the viewer may not see or set limits.
   */
  spendLimit?: MemberSpendLimit | null;
  /**
   * This member's narrowing of the team's model allowlist; `null` = no personal
   * restriction. Present only for callers who may change it (team owner, admin).
   */
  allowedAgentModels?: string[] | null;
  /** The member's team group, or `null` for none. Present only for whoever manages Team settings. */
  groupId?: string | null;
  /** The member's own job title from Account settings; absent on a worker that does not send it yet. */
  jobTitle?: string | null;
  /** The member's team group name, which the assign picker shows as their department. */
  groupName?: string | null;
  /** When the viewer last assigned this member a task. */
  lastAssignedByMeAt?: string | null;
  /** What this member may do in the `projectId` the roster was read for; absent without one. */
  projectAccess?: ProjectAccess;
}

/** A member's access to one project, as `GET /teams/members?project_id=` reports it. */
export type ProjectAccess = "edit" | "view" | "none";

const MemberSpendLimitSchema = v.object({ limitUsd: v.number(), spentUsd: v.number(), remainingUsd: v.number() });

export const TeamMemberSchema = v.object({
  id: v.string(),
  name: v.nullable(v.string()),
  email: v.string(),
  role: v.string(),
  avatarUrl: v.nullable(v.string()),
  joinedAt: v.string(),
  spendLimit: v.optional(v.nullable(MemberSpendLimitSchema)),
  allowedAgentModels: v.optional(v.nullable(v.array(v.string()))),
  groupId: v.optional(v.nullable(v.string())),
  jobTitle: v.optional(v.nullable(v.string())),
  groupName: v.optional(v.nullable(v.string())),
  lastAssignedByMeAt: v.optional(v.nullable(v.string())),
  projectAccess: v.optional(v.picklist(["edit", "view", "none"])),
});

export const TeamMembersResponseSchema = v.object({
  members: v.array(TeamMemberSchema),
  /** Sent with `project_id`: the viewer owns that project, so may add a member to it. */
  viewerCanAddToProject: v.optional(v.boolean()),
});

export interface TeamInvite {
  id: string;
  email: string;
  /** Present only for team admins/owners; used to privately share the personal link. */
  token?: string;
  role: string;
  invitedBy: string | null;
  inviterName: string | null;
  createdAt: string;
  expiresAt: string;
}

// Team settings
export const getTeamSettings = () => request<{ team: TeamSettings }>("/teams/settings");

export const updateTeamSettings = (data: {
  name?: string;
  domainAllowlist?: string[];
  maxUsagePerUserMonthlyUsd?: number | null;
  /** Owner-only. `null` clears the restriction; the server stores an emptied list as `null` too. */
  allowedAgentModels?: string[] | null;
  /** Owner-only, same contract as `allowedAgentModels`, one per media category. */
  allowedImageModels?: string[] | null;
  allowedVideoModels?: string[] | null;
  humanMatch?: boolean;
  /** Same people who set member limits. `null` clears it; existing members keep their own limits. */
  newMemberBudgetUsd?: number | null;
}) =>
  request<{ team: TeamSettings }>("/teams/settings", {
    method: "PATCH",
    body: data,
  });

// Team logo (owner or platform admin). The body must be the WebP or PNG that
// `fitTeamLogo` produced, labelled with its own type; the server checks the
// bytes and refuses anything else, SVG included.
export const uploadTeamLogo = (blob: Blob) =>
  request<{ logoUrl: string }>("/teams/logo", {
    method: "POST",
    body: blob,
    headers: { "Content-Type": blob.type },
    // A streamed POST body is not idempotent.
    retry: false,
  });

export const deleteTeamLogo = () => request<{ logoUrl: null }>("/teams/logo", { method: "DELETE" });

// Join code
export const generateJoinCode = () => request<{ joinCode: string }>("/teams/join-code", { method: "POST" });

export const deleteJoinCode = () => request<{ message: string }>("/teams/join-code", { method: "DELETE" });

// Members
/** The team roster; with `projectId`, each member also carries their access to that project. */
export const getTeamMembers = (projectId?: string | null) =>
  request<{ members: TeamMember[]; viewerCanAddToProject?: boolean }>(
    projectId ? `/teams/members?project_id=${encodeURIComponent(projectId)}` : "/teams/members",
    { schema: TeamMembersResponseSchema },
  );

export const updateMemberRole = (userId: string, role: string) =>
  request<{ message: string; role: string }>(`/teams/members/${userId}`, {
    method: "PATCH",
    body: { role },
  });

/** Set or change a member's spending limit; `null` removes it. */
export const setMemberSpendLimit = (userId: string, spendLimitUsd: number | null) =>
  request<{ spendLimit: MemberSpendLimit | null }>(`/teams/members/${userId}`, {
    method: "PATCH",
    body: { spendLimitUsd },
    schema: v.object({ spendLimit: v.nullable(MemberSpendLimitSchema) }),
  });

export const updateMemberModels = (userId: string, allowedAgentModels: string[] | null) =>
  request<{ message: string; role: string; allowedAgentModels: string[] | null }>(`/teams/members/${userId}`, {
    method: "PATCH",
    body: { allowedAgentModels },
  });

// Never auto-retried: a retry after a removal that landed answers 404, and a
// 503 asks the admin to remove the member again on purpose.
export const removeMember = (userId: string) =>
  request<{ message: string }>(`/teams/members/${userId}`, {
    method: "DELETE",
    retry: false,
  });

// Join via code — the team's own link or one of its groups'
export const validateJoinCode = (joinCode: string) =>
  request<{ valid: boolean; teamName: string; memberCount?: number; groupName?: string }>(`/join/${joinCode}`);

export const acceptJoinCode = (joinCode: string) =>
  request<{ teamId: string; teamName: string; alreadyMember?: boolean }>(`/join/${joinCode}`, {
    method: "POST",
  });

// Team groups (owner or platform admin). Mirrors worker-engine/src/projects/viewer-scope.ts.
export const VIEWER_SCOPES = ["all", "team", "own"] as const;
export type ViewerScope = (typeof VIEWER_SCOPES)[number];
export type { CodexRoute };

export interface TeamGroup {
  id: string;
  name: string;
  viewerScope: ViewerScope;
  joinCode: string | null;
  newMemberBudgetUsd: number | null;
  codexRoute: CodexRoute;
  memberCount: number;
}

const TeamGroupSchema = v.object({
  id: v.string(),
  name: v.string(),
  viewerScope: v.picklist(VIEWER_SCOPES),
  joinCode: v.nullable(v.string()),
  newMemberBudgetUsd: v.nullable(v.number()),
  codexRoute: v.picklist(CODEX_ROUTES),
  memberCount: v.number(),
});

export type TeamGroupInput = {
  name?: string;
  viewerScope?: ViewerScope;
  newMemberBudgetUsd?: number | null;
  /** Platform admins only; the server answers 403 to anyone else. */
  codexRoute?: CodexRoute;
};

export const getTeamGroups = () =>
  request<{ groups: TeamGroup[] }>("/teams/groups", { schema: v.object({ groups: v.array(TeamGroupSchema) }) });

export const createTeamGroup = (input: TeamGroupInput) =>
  request<{ group: TeamGroup }>("/teams/groups", {
    method: "POST",
    body: input,
    schema: v.object({ group: TeamGroupSchema }),
  });

export const updateTeamGroup = (id: string, input: TeamGroupInput) =>
  request<{ group: TeamGroup }>(`/teams/groups/${id}`, {
    method: "PATCH",
    body: input,
    schema: v.object({ group: TeamGroupSchema }),
  });

export const deleteTeamGroup = (id: string) => request<void>(`/teams/groups/${id}`, { method: "DELETE" });

export const generateGroupJoinCode = (id: string) =>
  request<{ joinCode: string }>(`/teams/groups/${id}/join-code`, { method: "POST" });

export const deleteGroupJoinCode = (id: string) =>
  request<{ message: string }>(`/teams/groups/${id}/join-code`, { method: "DELETE" });

/** Move a member into a group, or out of every group with `null`. */
export const setMemberGroup = (userId: string, groupId: string | null) =>
  request<{ groupId: string | null; hiddenDefaultProjectChats: number; spendLimitUsd: number | null }>(
    `/teams/members/${userId}`,
    {
      method: "PATCH",
      body: { groupId },
    },
  );

// Invites
export const getInvites = () => request<{ invites: TeamInvite[] }>("/invites");

export const createInvite = (email: string, role: string) =>
  request<{ invite: TeamInvite }>("/invites", {
    method: "POST",
    body: { email, role },
  });

export const revokeInvite = (id: string) => request<{ message: string }>(`/invites/${id}`, { method: "DELETE" });
