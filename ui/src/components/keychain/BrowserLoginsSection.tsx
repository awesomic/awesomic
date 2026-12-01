import { CookieIcon, MoreHorizontal, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  BROWSER_KEYCHAIN_HUMAN_CODES,
  type BrowserLogin,
  browserLoginErrorMessage,
  deleteBrowserLogin,
  listBrowserLogins,
  updateBrowserLoginScope,
} from "@/api/browser";
import { SiteIcon } from "@/components/browser/BrowserAddressField";
import { shareWarning } from "@/components/browser/SaveLoginDialog";
import {
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  Skeleton,
} from "@/components/ui";
import { relativeTimeVerbose } from "@/lib/relative-time";
import { useProjectStore } from "@/stores/project-store";
import { ImportBrowserLoginsSheet } from "./ImportBrowserLoginsSheet";

const BROWSER_LOGINS_COPY = {
  title: "Browser logins",
  intro: "Sign-ins your in-app browser uses on the project's computer. Your agent never sees their values.",
  help: "Your browser runs on this project's computer. Other members can't open it, but it isn't a separate machine. Sites that keep logins only in browser databases may sign you out when the computer sleeps.",
  empty: "No saved logins yet. Sign in to a site in a browser tab and choose Save login, or upload a cookies file.",
  scope: { user: "Just me", project: "This project" },
  shareFailed: "Couldn't update sharing. Try again.",
} as const;

/** "You · 12 cookies · Updated 2 hours ago" — who it belongs to, how big, how fresh. */
function loginDetailLine(login: BrowserLogin, projectName: string | null): string {
  const owner = login.isMine ? "You" : (login.ownerName ?? "A teammate");
  const shared = login.scope === "project" && projectName ? ` · Shared with ${projectName}` : "";
  const cookies = `${login.cookieCount} ${login.cookieCount === 1 ? "cookie" : "cookies"}`;
  return `${owner}${shared} · ${cookies} · Updated ${relativeTimeVerbose(login.updatedAt)}`;
}

type PendingShare = { login: BrowserLogin; projectId: string; projectName: string };

/**
 * Keychain → Browser logins: the sign-ins the person's in-app browser starts
 * with, their own and the ones teammates shared with a project. Owners can
 * share a login with a project, stop sharing it, or delete it.
 */
/** The list with the row `id` swapped for `next`, which may carry a new id. */
export function replaceBrowserLogin(list: readonly BrowserLogin[], id: string, next: BrowserLogin): BrowserLogin[] {
  return list.map((item) => (item.id === id ? next : item));
}

export function BrowserLoginsSection() {
  const projects = useProjectStore((state) => state.projects);
  const activeProjectId = useProjectStore((state) => state.activeProjectId);
  const [logins, setLogins] = useState<BrowserLogin[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [pendingShare, setPendingShare] = useState<PendingShare | null>(null);
  const [pendingDelete, setPendingDelete] = useState<BrowserLogin | null>(null);

  useEffect(() => {
    let alive = true;
    // With the current project, the list also shows the logins teammates shared with it.
    listBrowserLogins(activeProjectId).then(
      (loaded) => alive && setLogins(loaded),
      (error: unknown) => {
        console.warn("[keychain] loading browser logins failed", error);
        if (alive) setLoadFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [activeProjectId]);

  const projectName = (id: string | null) => (id ? (projects.find((item) => item.id === id)?.name ?? null) : null);
  const shareable = projects.filter((project) => project.currentUserCanEdit && project.kind !== "inbox");

  const replace = (id: string, next: BrowserLogin) =>
    setLogins((current) => replaceBrowserLogin(current ?? [], id, next));

  /** Optimistic: the row changes first and goes back if the server refuses. */
  const changeScope = async (login: BrowserLogin, scope: BrowserLogin["scope"], projectId: string | null) => {
    replace(login.id, { ...login, scope, projectId });
    try {
      // A new scope is a new saved row with its own id: later actions must use that id.
      replace(login.id, await updateBrowserLoginScope(login.id, scope, projectId));
      toast.success(scope === "project" ? `${login.site} shared` : `${login.site} is yours alone again`);
    } catch (error) {
      replace(login.id, login);
      console.warn("[keychain] changing a login's sharing failed", error);
      toast.error(browserLoginErrorMessage(error, BROWSER_LOGINS_COPY.shareFailed, BROWSER_KEYCHAIN_HUMAN_CODES));
    }
  };

  const remove = async (login: BrowserLogin) => {
    setLogins((current) => (current ?? []).filter((item) => item.id !== login.id));
    try {
      await deleteBrowserLogin(login.id);
      toast.success(`${login.site} login deleted`);
    } catch (error) {
      console.warn("[keychain] deleting a browser login failed", error);
      setLogins((current) => [...(current ?? []), login].sort((a, b) => a.site.localeCompare(b.site)));
      toast.error(
        browserLoginErrorMessage(error, `Couldn't delete ${login.site}. Try again.`, BROWSER_KEYCHAIN_HUMAN_CODES),
      );
    }
  };

  return (
    <section aria-label={BROWSER_LOGINS_COPY.title} className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{BROWSER_LOGINS_COPY.title}</h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{BROWSER_LOGINS_COPY.intro}</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setImportOpen(true)}>
          <Upload />
          Upload cookies file
        </Button>
      </div>

      {loadFailed ? (
        <p className="text-xs text-destructive">We couldn't load your browser logins. Reload to try again.</p>
      ) : logins === null ? (
        <Skeleton className="h-16 w-full rounded-lg" />
      ) : logins.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CookieIcon />
            </EmptyMedia>
            <EmptyDescription>{BROWSER_LOGINS_COPY.empty}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup className="gap-2">
          {logins.map((login) => (
            <Item key={login.id} role="listitem" variant="outline" size="sm" data-browser-login={login.site}>
              <ItemMedia>
                <SiteIcon url={`https://${login.site}`} className="size-4" />
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="truncate">{login.site}</span>
                  <Badge variant={login.scope === "project" ? "info" : "secondary"}>
                    {BROWSER_LOGINS_COPY.scope[login.scope]}
                  </Badge>
                </ItemTitle>
                <ItemDescription className="truncate">
                  {loginDetailLine(login, projectName(login.projectId))}
                </ItemDescription>
              </ItemContent>
              {login.isMine && (
                <ItemActions>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${login.site}`}>
                        <MoreHorizontal />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56">
                      {login.scope === "project" ? (
                        <DropdownMenuItem onSelect={() => void changeScope(login, "user", null)}>
                          Stop sharing
                        </DropdownMenuItem>
                      ) : shareable.length > 0 ? (
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>Share with a project</DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
                            <DropdownMenuLabel className="text-xs text-muted-foreground">
                              Everyone there signs in as you
                            </DropdownMenuLabel>
                            {shareable.map((project) => (
                              <DropdownMenuItem
                                key={project.id}
                                onSelect={() =>
                                  setPendingShare({
                                    login,
                                    projectId: project.id,
                                    projectName: project.name.trim() || "this project",
                                  })
                                }
                              >
                                <span className="truncate">{project.name.trim() || "Untitled project"}</span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      ) : null}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => setPendingDelete(login)}>
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </ItemActions>
              )}
            </Item>
          ))}
        </ItemGroup>
      )}

      <p className="text-xs leading-5 text-muted-foreground">{BROWSER_LOGINS_COPY.help}</p>

      <ImportBrowserLoginsSheet
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={(result) =>
          setLogins((current) => {
            const fresh = new Map((current ?? []).map((item) => [item.id, item]));
            for (const login of result.logins) fresh.set(login.id, login);
            return [...fresh.values()].sort((a, b) => a.site.localeCompare(b.site));
          })
        }
      />

      <ConfirmDialog
        open={pendingShare !== null}
        onOpenChange={(open) => !open && setPendingShare(null)}
        title={`Share your ${pendingShare?.login.site ?? ""} login?`}
        description={pendingShare ? shareWarning(pendingShare.projectName, pendingShare.login.site) : undefined}
        confirmLabel="Share login"
        onConfirm={() => pendingShare && void changeScope(pendingShare.login, "project", pendingShare.projectId)}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title={`Delete your ${pendingDelete?.site ?? ""} login?`}
        description={
          pendingDelete?.scope === "project"
            ? "Teammates who used it are signed out. You stay signed in in your own browser."
            : "The saved copy goes away. Your own browser stays signed in."
        }
        confirmLabel="Delete"
        destructive
        onConfirm={() => pendingDelete && void remove(pendingDelete)}
      />
    </section>
  );
}
