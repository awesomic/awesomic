import { valibotResolver } from "@hookform/resolvers/valibot";
import { Info, Link as LinkIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { copyWithToast } from "@/components/shared/copy-toast";
import { accountLabel, personLabel } from "@/lib/display-email";
import type { AuthUser } from "../../api/auth";
import { deleteAvatarApi, updateMeApi, uploadAvatarApi } from "../../api/auth";
import { isNativeShell } from "../../lib/runtime-platform";
import { type ProfileValues, profileSchema } from "../../lib/validation/profile";
import { useAuthStore } from "../../stores/auth-store";
import { ACCEPTED_AVATAR_TYPES, resizeToSquareWebP, UnsupportedImageError } from "../../utils/resize-image";
import {
  Button,
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../ui";
import { AccountDeletionPage } from "./AccountDeletionPage";
import { AccountDeletionSection } from "./AccountDeletionSection";
import { AiTrainingSettingsSection } from "./AiTrainingSettingsSection";
import {
  ACCOUNT_SETTINGS_ROOT_DESCRIPTION,
  ACCOUNT_SETTINGS_ROOT_TITLE,
  type AccountSettingsNavigation,
  type AccountSettingsView,
  type AccountStepHistoryState,
  isPushedFrom,
  parentView,
  SETTINGS_SECTION_PARAM,
  sectionParamForView,
  viewForSectionParam,
} from "./account-settings-step";
import { BlockedCreatorsSection } from "./BlockedCreatorsSection";
import { DevicesSection } from "./DevicesSection";
import { MemoryImportPage } from "./MemoryImportPage";
import { MemoryPage } from "./MemoryPage";
import { MemorySettingsSection } from "./MemorySettingsSection";
import { SettingsSaveBar } from "./SettingsSaveBar";
import { settingsSaveStatus } from "./settings-save-status";
import { useMemorySettings } from "./use-memory-settings";

interface AccountSettingsPanelProps {
  /** Lets the host render one header for whichever level the panel is showing. */
  onNavigationChange?: (navigation: AccountSettingsNavigation) => void;
}

type Status = "idle" | "saving" | "removing";

export function AccountSettingsPanel({ onNavigationChange }: AccountSettingsPanelProps) {
  const accountRootRef = useRef<HTMLDivElement>(null);
  const memory = useMemorySettings();
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [stepBusy, setStepBusy] = useState(false);
  // The URL owns which level shows, so Memory has its own address, a reload stays
  // on it, and the browser Back button steps out of it. Going deeper pushes an entry;
  // going back up pops the entry that step pushed (or replaces, after a cold deep
  // link), so the page's own Back and the browser's never loop between levels.
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const view = viewForSectionParam(searchParams.get(SETTINGS_SECTION_PARAM));
  const goView = useCallback(
    (next: AccountSettingsView) => {
      setStepBusy(false);
      if (next === view) return;
      const goingUp = parentView(view) === next;
      if (goingUp && isPushedFrom(location.state, next)) {
        navigate(-1);
        return;
      }
      const state: AccountStepHistoryState | undefined = goingUp ? undefined : { accountStepParent: view };
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          const section = sectionParamForView(next);
          if (section) params.set(SETTINGS_SECTION_PARAM, section);
          else params.delete(SETTINGS_SECTION_PARAM);
          return params;
        },
        { replace: goingUp, state },
      );
    },
    [view, location.state, navigate, setSearchParams],
  );
  const user = useAuthStore((state) => state.user);
  const setUser = useAuthStore((state) => state.setUser);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pendingBlob, setPendingBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [profilePublic, setProfilePublic] = useState(user?.profilePublic ?? true);
  const [savingVisibility, setSavingVisibility] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const [saved, setSaved] = useState(false);

  const form = useForm<ProfileValues>({
    resolver: valibotResolver(profileSchema),
    defaultValues: { name: user?.name ?? "", jobTitle: user?.jobTitle ?? "" },
  });

  // Only a new saved name or title resets the fields. The Public profile switch replaces the user
  // too (optimistically, and again on rollback), and must not wipe a nickname being edited.
  useEffect(() => {
    form.reset({ name: user?.name ?? "", jobTitle: user?.jobTitle ?? "" });
  }, [form, user?.name, user?.jobTitle]);

  useEffect(() => {
    setProfilePublic(user?.profilePublic ?? true);
  }, [user?.profilePublic]);

  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  // "Saved" describes this visit to the form; a step away and back starts a new one.
  useEffect(() => {
    if (view !== "account") setSaved(false);
  }, [view]);

  const goAccount = useCallback(() => goView("account"), [goView]);
  const goMemory = useCallback(() => goView("memory"), [goView]);
  // The browser Back button can leave a step while its request is still running, so a
  // late completion checks the level is still showing before it moves the URL.
  const liveViewRef = useRef<AccountSettingsView | null>(view);
  useEffect(() => {
    liveViewRef.current = view;
    return () => {
      liveViewRef.current = null;
    };
  }, [view]);

  useEffect(() => {
    // Focus without scrolling: the panel sits under the page header, and a scroll to it
    // would open the page with its Back control and title above the fold.
    if (view === "account") accountRootRef.current?.focus({ preventScroll: true });
  }, [view]);

  useEffect(() => {
    if (!onNavigationChange) return;
    if (view === "memory")
      onNavigationChange({
        title: "Memory",
        description: "Personal context Awesomic reuses in new chats. Edit or delete anything here.",
        onBack: goAccount,
        backDisabled: stepBusy,
        backTo: ACCOUNT_SETTINGS_ROOT_TITLE,
      });
    else if (view === "import")
      onNavigationChange({
        title: "Import from another AI",
        description: "Copy one prompt, paste the answer back here.",
        onBack: goMemory,
        backDisabled: stepBusy,
        backTo: "Memory",
      });
    else if (view === "delete")
      onNavigationChange({
        title: "Delete account",
        description: "This cannot be undone. Review what goes, then confirm with your password.",
        onBack: goAccount,
        backDisabled: stepBusy,
        backTo: ACCOUNT_SETTINGS_ROOT_TITLE,
      });
    else onNavigationChange({ title: ACCOUNT_SETTINGS_ROOT_TITLE, description: ACCOUNT_SETTINGS_ROOT_DESCRIPTION });
  }, [view, stepBusy, onNavigationChange, goAccount, goMemory]);

  if (!user) return null;
  const activeUser = user;

  async function handleFile(file: File) {
    try {
      const blob = await resizeToSquareWebP(file, 256);
      setPendingBlob(blob);
      setPreviewUrl(URL.createObjectURL(blob));
    } catch (error) {
      toast.error(
        error instanceof UnsupportedImageError
          ? "Unsupported image. Use PNG, JPEG, or WebP."
          : "Could not read this image.",
      );
    }
  }

  async function handleSave(values: ProfileValues) {
    const username = values.name.trim();
    const jobTitle = values.jobTitle.trim();
    const nameDirty = username !== activeUser.name;
    const titleDirty = jobTitle !== (activeUser.jobTitle ?? "");
    const avatarDirty = pendingBlob !== null;
    if (!nameDirty && !titleDirty && !avatarDirty) return;

    setStatus("saving");
    try {
      if (nameDirty || titleDirty) {
        const { user: updated } = await updateMeApi({
          ...(nameDirty ? { name: username } : {}),
          ...(titleDirty ? { jobTitle: jobTitle || null } : {}),
        });
        setUser(updated);
      }
      if (avatarDirty && pendingBlob) {
        const { user: updated } = await uploadAvatarApi(pendingBlob);
        setUser(updated);
      }
      setPendingBlob(null);
      setPreviewUrl(null);
      setStatus("idle");
      setSaved(true);
      toast.success("Profile updated");
    } catch {
      toast.error("Failed to update profile");
      setStatus("idle");
    }
  }

  async function handleProfileVisibilityChange(next: boolean) {
    if (savingVisibility) return;
    const previous = activeUser;
    setSavingVisibility(true);
    setProfilePublic(next);
    setUser({ ...activeUser, profilePublic: next });
    try {
      const { user: updated } = await updateMeApi({ profilePublic: next });
      setUser(updated);
    } catch {
      setUser(previous);
      toast.error("Couldn't update profile visibility");
    } finally {
      setSavingVisibility(false);
    }
  }

  async function handleRemove() {
    setStatus("removing");
    try {
      const { user: updated } = await deleteAvatarApi();
      setUser(updated);
      toast.success("Avatar removed");
      setStatus("idle");
    } catch {
      toast.error("Failed to remove avatar");
      setStatus("idle");
    }
  }

  const displayedAvatar = previewUrl ?? activeUser.avatarUrl;
  const hasExistingAvatar = !!activeUser.avatarUrl;
  const busy = status !== "idle";
  const nameValue = form.watch("name");
  const nameDirty = (nameValue?.trim() ?? "") !== activeUser.name;
  const titleDirty = (form.watch("jobTitle")?.trim() ?? "") !== (activeUser.jobTitle ?? "");
  const avatarDirty = pendingBlob !== null;
  const saveStatus = settingsSaveStatus({
    dirty: nameDirty || titleDirty || avatarDirty,
    saving: status === "saving",
    saved,
  });

  function copyProfileLink() {
    void copyWithToast(`${window.location.origin}/u/${activeUser.id}`, "Profile link copied");
  }

  function viewProfile() {
    navigate(`/u/${activeUser.id}`);
  }

  if (view === "import") {
    return (
      <div className="style-mira">
        <MemoryImportPage
          onCancel={goMemory}
          onBusyChange={setStepBusy}
          onTransferred={() => {
            setImportNotice(
              "Import received. Awesomic is reading your paste now — reopen Memory in a minute to see the new items.",
            );
            void memory.onReload();
            if (liveViewRef.current === "import") goMemory();
          }}
        />
      </div>
    );
  }

  if (view === "memory") {
    return (
      <div className="style-mira">
        <MemoryPage
          {...memory}
          notice={importNotice}
          onNoticeShown={() => setImportNotice(null)}
          onOpenImport={() => goView("import")}
        />
      </div>
    );
  }

  if (view === "delete") {
    return (
      <div className="style-mira">
        <AccountDeletionPage onCancel={goAccount} onBusyChange={setStepBusy} />
      </div>
    );
  }

  return (
    <div ref={accountRootRef} tabIndex={-1} className="style-mira outline-none">
      <Form {...form}>
        <form onSubmit={form.handleSubmit(handleSave)}>
          <div className="flex items-center gap-4">
            <AvatarPreview avatarUrl={displayedAvatar} user={activeUser} />

            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">{accountLabel(activeUser)}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ACCEPTED_AVATAR_TYPES.join(",")}
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void handleFile(file);
                    event.target.value = "";
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy}
                >
                  {pendingBlob ? "Choose different photo" : "Upload photo"}
                </Button>
                {hasExistingAvatar && !pendingBlob && (
                  <Button type="button" variant="ghost" size="sm" onClick={handleRemove} disabled={busy}>
                    {status === "removing" ? "Removing…" : "Remove photo"}
                  </Button>
                )}
              </div>
            </div>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">PNG, JPEG, or WebP. We resize to 256×256 before upload.</p>

          <div className="mt-5">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <div className="flex items-center gap-1.5">
                    <FormLabel className="text-xs font-medium text-muted-foreground phone:text-sm">Nickname</FormLabel>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            aria-label="About nicknames"
                            className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring phone:relative phone:after:absolute phone:after:-inset-x-3.5 phone:after:-top-5 phone:after:-bottom-2 phone:after:content-['']"
                          >
                            <Info className="size-3" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-64">
                          This nickname appears on your profile, chats, comments, and shared work.
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <FormControl>
                    <Input placeholder="Your nickname" disabled={busy} maxLength={100} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <div className="mt-4">
            <FormField
              control={form.control}
              name="jobTitle"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs font-medium text-muted-foreground phone:text-sm">Title</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g. Brand designer" disabled={busy} maxLength={80} {...field} />
                  </FormControl>
                  <FormDescription className="text-xs">Teammates see it when they assign you a task.</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          {/* Save sits with the fields it saves; the switches below save on their own. */}
          <div className="mt-5">
            <SettingsSaveBar status={saveStatus} disabled={status === "removing"} />
          </div>
        </form>
      </Form>

      <div className="mt-5 rounded-lg border border-border bg-background p-3 phone:p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground phone:text-base">Public profile</p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground phone:text-sm">
              Anyone with the link can see your nickname, avatar, AI activity, and showcase. When private, only you can
              view your profile.
            </p>
          </div>
          <Switch
            aria-label="Make my profile public"
            checked={profilePublic}
            disabled={busy || savingVisibility}
            onCheckedChange={handleProfileVisibilityChange}
          />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={copyProfileLink}>
            <LinkIcon className="size-3.5" />
            Copy profile link
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={viewProfile}>
            View profile
          </Button>
        </div>
      </div>
      <MemorySettingsSection memory={memory} onManage={goMemory} />
      <AiTrainingSettingsSection />
      {/* Blocking is an iOS app feature, so its list lives there too. */}
      {isNativeShell() ? <BlockedCreatorsSection /> : null}
      <DevicesSection />
      <AccountDeletionSection onReview={() => goView("delete")} />
    </div>
  );
}

function AvatarPreview({ avatarUrl, user }: { avatarUrl: string | null; user: AuthUser }) {
  return (
    <div className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-muted text-lg font-semibold text-foreground">
      {avatarUrl ? (
        <img src={avatarUrl} alt="" className="size-full object-cover" />
      ) : (
        <span aria-hidden="true">{initialsFor(personLabel(user))}</span>
      )}
    </div>
  );
}

function initialsFor(value: string): string {
  return value
    .split(/\s+|@/)
    .map((word) => word[0] ?? "")
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
}
