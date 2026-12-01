import { buildShownTaskTitle } from "./task-title";

const APP_NAME = "Awesomic";
const MAX_TITLE_PART_LENGTH = 80;

interface TitleTask {
  id: string;
  title: string | null | undefined;
  brief: string;
}

interface TitleProject {
  id: string;
  name: string | null | undefined;
}

export interface StudioDocumentTitleInput {
  pathname: string;
  tasks: readonly TitleTask[];
  projects: readonly TitleProject[];
}

export interface StudioTitleRouteIds {
  taskId: string | null;
  projectId: string | null;
}

export function buildStudioDocumentTitle({ pathname, tasks, projects }: StudioDocumentTitleInput): string {
  const segments = splitPath(pathname);
  return formatStudioDocumentTitle(resolvePageTitle(segments, tasks, projects));
}

/**
 * The tab title for a page that knows a better name than its URL — e.g. an app
 * whose slug is not its display name.
 */
export function formatStudioDocumentTitle(pageTitle: string | null): string {
  if (!pageTitle || pageTitle === APP_NAME) return APP_NAME;
  return `${pageTitle} · ${APP_NAME}`;
}

export function getStudioTitleRouteIds(pathname: string): StudioTitleRouteIds {
  const segments = splitPath(pathname);
  const [section, id] = segments;
  if ((section === "tasks" || section === "agent-v2" || section === "t" || section === "inbox") && id) {
    return { taskId: decodeSegment(id), projectId: null };
  }
  if (section === "projects" && id) {
    return { taskId: null, projectId: decodeSegment(id) };
  }
  return { taskId: null, projectId: null };
}

function resolvePageTitle(
  segments: string[],
  tasks: readonly TitleTask[],
  projects: readonly TitleProject[],
): string | null {
  const [section, id, child] = segments;

  if (!section) return APP_NAME;
  if ((section === "tasks" || section === "agent-v2" || section === "inbox") && id)
    return taskTitle(decodeSegment(id), tasks);
  if (section === "projects" && id) return projectTitle(decodeSegment(id), projects);
  if (section === "admin") return adminTitle(id);
  if (section === "settings") return settingsTitle(id);
  if (section === "skills") return id ? `Skill: ${titleizeSegment(id)}` : "Skills";
  if (section === "apps" || section === "tools") return id ? `App: ${titleizeSegment(id)}` : "Apps";
  if (section === "showcase") return "Showcase";
  if (section === "invite") return "Invite";
  if (section === "join") return "Join team";
  if (section === "playground" && id === "preview-comments") return "Preview comments";
  if (section === "t" && id) return taskTitle(decodeSegment(id), tasks);

  const staticTitle = STATIC_ROUTE_TITLES[child ? `${section}/${child}` : section] ?? STATIC_ROUTE_TITLES[section];
  return staticTitle ?? titleizeSegment(section);
}

function taskTitle(taskId: string, tasks: readonly TitleTask[]): string {
  const task = tasks.find((candidate) => candidate.id === taskId);
  if (!task) return `Task ${taskId.slice(0, 8)}`;
  return cleanTitlePart(buildShownTaskTitle(task)) || `Task ${taskId.slice(0, 8)}`;
}

function projectTitle(projectId: string, projects: readonly TitleProject[]): string {
  const project = projects.find((candidate) => candidate.id === projectId);
  return cleanTitlePart(project?.name ?? "") || `Project ${projectId.slice(0, 8)}`;
}

function adminTitle(page: string | undefined): string {
  const pageTitle = page ? ADMIN_ROUTE_TITLES[page] : null;
  return pageTitle ? `Admin: ${pageTitle}` : "Admin";
}

function settingsTitle(page: string | undefined): string {
  if (page === "account") return "Account settings";
  if (page === "team") return "Team settings";
  if (page === "company") return "Company profile";
  if (page === "billing") return "Plans & pricing";
  if (page === "black-friday") return "Black Friday";
  if (page === "usage") return "Usage settings";
  if (page === "agent") return "Agent settings";
  return "Settings";
}

function splitPath(pathname: string): string[] {
  return pathname.split("?")[0]?.split("#")[0]?.split("/").filter(Boolean) ?? [];
}

function titleizeSegment(segment: string): string {
  return cleanTitlePart(
    decodeSegment(segment)
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase()),
  );
}

function cleanTitlePart(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_PART_LENGTH);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const STATIC_ROUTE_TITLES: Record<string, string> = {
  login: "Sign in",
  signup: "Create account",
  pricing: "Pricing",
  waitlist: "Waitlist",
  "verify-email": "Verify email",
  trends: "Trends",
  board: "My tasks",
  inbox: "Inbox",
  feedback: "Forum",
  forum: "Forum",
  recents: "Recents",
  projects: "Projects",
};

const ADMIN_ROUTE_TITLES: Record<string, string> = {
  usage: "Usage",
  profitability: "Profitability",
  retention: "Retention",
  users: "Users",
  waitlist: "Waitlist",
  errors: "Errors",
  comments: "Comments",
  sessions: "Sessions",
  consistency: "Consistency",
};
