#!/usr/bin/env bash
# Per-area unit-test loops, one copy for the Tests workflow, preflight and scripts/ci-core.sh.
#
#   bash scripts/ci-unit-tests.sh worker|ui
#
# Runs from anywhere (it anchors on its own repo root). Every area runs and records its own
# failure; the script exits 1 at the end when any area failed. `::group::` markers are printed only
# under GitHub Actions. The comments below moved here verbatim from tests.yml; they explain each
# exclusion. The open-source export removes UI_FOCUSED entries it does not publish or leaves without
# a test file (here such an entry still fails: it means a rename), so keep one path per line in that list.
#
# UNIT_TESTS_SKIP_ENV_ONLY=1 marks a local sandbox run (no browser, a newer bun than CI pins, host
# variables leaking into tests): the files in scripts/test-env-only.txt are then skipped. CI never
# skips them; under CI or GitHub Actions the variable is refused.
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# env_only <package>: the package-relative paths scripts/test-env-only.txt lists for a local
# sandbox run, space-separated; empty unless UNIT_TESTS_SKIP_ENV_ONLY=1.
env_only() {
  [ "${UNIT_TESTS_SKIP_ENV_ONLY:-}" = "1" ] || return 0
  if [ -n "${CI:-}" ] || [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    echo "::error::UNIT_TESTS_SKIP_ENV_ONLY is for local sandbox runs; CI runs every test" >&2
    exit 2
  fi
  local path paths=''
  while read -r path _; do
    case "$path" in "$1"/*) paths="$paths ${path#"$1"/}" ;; esac
  done < <(sed 's/#.*//' "$repo_root/scripts/test-env-only.txt")
  printf '%s' "$paths"
}

group() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then printf '::group::%s\n' "$1"; else printf -- '--- %s\n' "$1"; fi
}
endgroup() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then printf '::endgroup::\n'; fi
  return 0
}

# Both lanes select by EXCLUDING what is known-red, never by listing what is
# green: a new `src/<area>/` is covered the day it appears instead of being
# silently unchecked, and each exclusion is a named debt that disappears when
# it is paid. Counts are from 25db6ba9e (2026-08-16). Neither lane gets
# DATABASE_URL, so `*.db.test.ts` files skip exactly as they do locally; the
# DB-backed contract below owns that lane.
# One invocation per area, not one for all. Two reasons, both measured on
# this runner (PR #1998): 937 files in a single process pushed the job past
# its timeout, and under that load timing-sensitive cases failed that pass
# alone — pushWorkspaceToSandbox took 51s against a millisecond budget.
# Per-area is also faster overall (364s vs ~15min locally), because each
# process starts clean instead of carrying every earlier file's state.
# Every area runs and records its own failure, so one broken area cannot
# hide the ones after it.
run_worker() {
  cd "$repo_root/worker-engine"
  # `agent` and `api` stay excluded, but for a named reason now, measured
  # here (PR #2021): their suites write to FIXED paths under /tmp
  # (`/tmp/test`, `/tmp/work`, `/tmp/somic-task`, `/tmp/artifacts/...`,
  # 200+ occurrences). On a shared runner those already exist owned by
  # another job's user, so they fail with EACCES while passing on any
  # machine that happens to own them. The fix is per-run `mkdtemp` roots,
  # file by file — started here for the three provider adapters — not a
  # looser gate.
  excluded_areas='agent api'
  # Excluded for the HOST, not for their content: the first five compile a
  # C shim, drive systemd/apt/mysql, read another process's /proc environ,
  # or need the Landlock native binary. All 5 pass locally (85 pass, 0
  # fail); on this runner they produce 62 failures.
  #
  # The rest are the same host story, each measured in this PR's runs: the
  # two agent-worker files time out (33 cases) and hang (36 minutes) even
  # alone in their own invocation, and file-bridge hits the same
  # fixed-/tmp collision as the two excluded areas.
  #
  # file-bridge-real-volume writes ~1.2 GB to prove the deletion fix at
  # the shipped 1 GiB page; it takes ~90 s here. Both file-bridge files
  # match the settlement-bridge suite's `*bridge*` family, so each still
  # runs exactly once per CI run, in that step.
  excluded_files='src/runtime/__tests__/provisioning-helper.test.ts src/runtime/__tests__/runner-daemon.test.ts src/runtime/__tests__/agent-filesystem-policy-native.test.ts src/tools/__tests__/project-files-workspace-attestor.test.ts src/tools/__tests__/landing-runtime-server.test.ts src/queue/__tests__/agent-worker.test.ts src/queue/__tests__/agent-worker-media-settlement-wiring.test.ts src/sandbox/__tests__/file-bridge.test.ts src/sandbox/__tests__/file-bridge-real-volume.test.ts'
  excluded_files="$excluded_files$(env_only worker-engine)"
  local status=0 total=0 dir area file files
  for dir in src/*/; do
    area=${dir#src/}; area=${area%/}
    case " $excluded_areas " in *" $area "*) continue ;; esac
    files=()
    while IFS= read -r file; do
      case " $excluded_files " in *" $file "*) continue ;; esac
      files+=("$file")
    done < <(find "$dir" -name '*.test.ts' | sort)
    [ "${#files[@]}" -gt 0 ] || continue
    total=$((total + ${#files[@]}))
    group "worker $area (${#files[@]} files)"
    # The runner is far slower than a dev machine on allocation-heavy
    # work: binary-doc-extract's zip-bomb cases run in well under a second
    # locally and hit bun's 5s default here.
    USE_VERCEL_SANDBOX=false bun test --timeout 30000 "${files[@]}" || status=1
    endgroup
  done
  printf 'worker test files: %s\n' "$total"
  return "$status"
}

# One invocation per area, not one for all: several UI files leak module
# state, so areas that are green alone produce 128 failures once bun loads
# them in a single process. Every area still runs and its failure is
# recorded, so one broken area cannot hide the ones after it.
run_ui() {
  cd "$repo_root/ui"
  # failing files pass on their own, and dropping all 9 moves the failure
  # onto 6 others (945 tests wait behind that cleanup). `pages`: the file
  # that fails locally (trends-responsive-categories, stale assertions on
  # TrendsPage source that moved into TrendCategoryTabs) is not the one
  # that fails on the runner (project-site-page-options). Both need the
  # same `mock.module` cleanup `hooks` just got, not a longer list.
  excluded_areas='components pages'
  excluded_files=''
  local env_only_files
  env_only_files="$(env_only ui)"
  excluded_files="$excluded_files$env_only_files"
  local status=0 total=0 dir area file files focused
  for dir in src/*/; do
    area=${dir#src/}; area=${area%/}
    case " $excluded_areas " in *" $area "*) continue ;; esac
    files=()
    while IFS= read -r file; do
      case " $excluded_files " in *" $file "*) continue ;; esac
      files+=("$file")
    done < <(find "$dir" \( -name '*.test.ts' -o -name '*.test.tsx' \) | sort)
    [ "${#files[@]}" -gt 0 ] || continue
    total=$((total + ${#files[@]}))
    group "ui $area (${#files[@]} files)"
    bun test "${files[@]}" || status=1
    endgroup
  done
  # `prompt` is the chat composer: its suites guard sending, the queue behind a running
  # turn, attachments and skills, and the whole directory passes in one process.
  # `home` is the My Tasks board: its suites guard the card's compact content, the board
  # status vocabulary that maps agent and talent tasks onto one set of words, and the
  # column headers. It arrived with the board design port and would otherwise have run in
  # no lane at all, because `components` is excluded above.
  # `chat` is the agent chat transcript: its suites guard the file card, tool rows, message
  # rendering, workspace file links, code blocks, doc citations and external links, and the
  # whole directory passes in one process.
  # `gallery` is Trends: its suites guard the card (likes, copy count, model badges,
  # description, category and author links), cover autoplay, the category blocks and the
  # model picker, and the whole directory passes in one process.
  # `push` is the task notification nudge: its suites guard the 24h per-task dismissal, the
  # opt-in lifecycle across an account switch, and the click-through that opens the chat it
  # belongs to. Its dismissal regression landed inside the excluded `components` area, so
  # without this the snooze would be unproven after merge.
  # Two single files join them: chat file links open the Files panel at the named file, and
  # these guard that hand-off on both ends. `use-chat-folder-navigation` sends the request
  # (it lives in `pages`, excluded above) and `ProjectFilesPanel` picks it up. Each runs in
  # its own process, so the leaks documented above cannot reach them.
  # `TeamSettingsPage` guards that Team settings loads once instead of re-fetching after every
  # render (which overwrote a typed team name) and who sees the per-person Models column on
  # Members (only those the server sends the lists to); it lives in `pages`, excluded above.
  # `onboarding` and `new-task` are the first-run Welcome: the first guards the landing
  # redirect and the in-tab answered marker (reset on sign-out), the second the six stories
  # and their actions.
  # `comment-send-to-chat` guards that a project viewer is never offered "Send to chat" on a
  # comment (the server refuses it); it lives in `components/comments`, excluded above, and
  # runs in its own process.
  # Three more guard project and Files deletion, all in that same excluded directory.
  # `MiraSidebar` holds the sidebar's delete-project journey (leave a deleted project for
  # Projects, stay on one opened meanwhile); `project-list-delete-plan` decides which
  # selected rows a bulk delete sends. `ProjectListView.selection-bar.isolated` is the only
  # suite that deletes two selected folders through the real `useProjectWorkspace` across
  # the React render after each refresh, and keeps a failed delete selected. Its body has
  # no env gate, so running it as its own entry here is the isolation it needs.
  # `TeamMemberDialog` is the team owner's card for one member's role and spending limit:
  # it refuses an amount that is not one, removes a limit, saves a role before a limit,
  # keeps the card open on the server's refusal and marks a used-up limit. It sits in
  # `components`, excluded above, so it is named here and runs in its own process.
  # `TeamGroupsTab` is the owner's Groups tab beside them (what each group sees, its
  # signup link, its starting budget), named for the same reason.
  # `ProviderAccountGroup` and `provider-subscription-ui` hold a team-blocked provider's
  # Disconnect-only card and its status hint: a stored credential must stay revocable.
  # `ProviderSubscriptionsSection` keeps Your subscriptions on screen while accounts load or
  # fail to load when the team allows no provider, so that Disconnect stays reachable.
  # `TeamModelAllowlistPanel` holds the owner's model policy save and the /auth/me refresh
  # that keeps the signed-in member's narrowed list in the store.
  # `ShowcasePage` and `TrendsIframePage` are the public Trend pages that must never load a
  # trend's real files; `pages` is excluded above, so they are named here.
  # `DownloadPage` keeps /download and /downloads open to signed-out visitors and sends the iOS
  # app home; `LoginPage.admission` keeps the Terms checkbox in the iOS app only. Both sit in
  # `pages`, so they are named here.
  # `RouteErrorBoundary` keeps the sidebar alive when one page throws and clears the error
  # on navigation without remounting the page; it sits in the excluded `components` area.
  # `chat-task-breadcrumb` guards the chat header's project crumb: a found project links to it,
  # an unavailable one is muted text, a chat outside any project has no project item, and the
  # placeholder shows only while loading. It sits in `components/task`, inside the excluded
  # `components` area, so it is named here.
  # The two Preview export wrappers guard the one Download control: a plain button for a single
  # download, a menu for several with PowerPoint first and one file per line, and a failed
  # PowerPoint export that says why. Their `.isolated` suites mock modules at import time and
  # only run under an env flag, so each wrapper spawns its suite in a child process and asserts
  # its real count. Both live in `pages`, excluded above, so they are named here.
  # `project-storage-rows` is the project Settings → Storage bar: the share of the disk it
  # draws must match the "N% full" beside it. It lives in `pages`, excluded above.
  # `ProjectFileMenu.isolated` names the file menu's two destinations — a Studio tab and the
  # browser — and installs its own DOM before Radix loads, so it needs its own process. It
  # lives in `components/project`, excluded above, so it is named here too.
  # `use-panel-tab-expansion` holds the panel's tab rules and spawns the mounted page that
  # follows Back to chat back to the chat, so it needs its own process too. It lives in
  # `components/task`, excluded above, so it is named here as well.
  # `agent-panel-title` pins the Files and Skills panel trails moved out of AgentV2Page; it
  # lives in `components/task` too.
  # `SitePlatformAccessControl` is the site settings "Who can open" switch (optimistic, reverts on
  # error); it lives in `pages`, excluded above. Its wrapper spawns the env-gated `.isolated` suite
  # in a child process and asserts the real test count, so an unset flag cannot pass as an empty run.
  # `SiteSearchIndexingControl` (the "Show in search engines" switch beside it) follows the same pattern.
  # `editable-breadcrumb-name` and `GenerationRow` show a chat's title and last message through
  # the chat's path display layer (no `/vercel/` path, the stored title still renamed); both
  # sit in `components/project`, excluded above, and each runs in its own process.
  # `composer-settings-card` and `composer-settings-tab` are the phone composer's settings capsule
  # and the tab its card shows, shared by Recents and a chat; they sit in `components/project` too.
  # `browser` (the in-app browser tabs, panels and phone controls) and `keychain` (Browser logins:
  # save, import, share) sit in the excluded `components` area; each directory passes in one process.
  for focused in "${UI_FOCUSED[@]}"; do
    files=()
    while IFS= read -r file; do
      files+=("$file")
    done < <(find "$focused" \( -name '*.test.ts' -o -name '*.test.tsx' \) | sort)
    if [ "${#files[@]}" -eq 0 ]; then
      echo "::error::UI suites: $focused matched no test files -- was it moved or renamed?"
      return 1
    fi
    if [ -n "$env_only_files" ]; then
      local kept=()
      for file in "${files[@]}"; do
        case " $env_only_files " in *" $file "*) ;; *) kept+=("$file") ;; esac
      done
      [ "${#kept[@]}" -gt 0 ] || continue
      files=("${kept[@]}")
    fi
    total=$((total + ${#files[@]}))
    group "ui ${focused#src/} (${#files[@]} files)"
    bun test "${files[@]}" || status=1
    endgroup
  done
  printf 'ui test files: %s\n' "$total"
  return "$status"
}

# Focused UI lanes (the comment above run_ui's loop says why each is here). One path per line.
UI_FOCUSED=(
  src/components/chat
  src/components/gallery
  src/components/home
  src/components/prompt
  src/components/push
  src/components/browser
  src/components/keychain
  src/components/connect
  src/components/shell
  src/components/skills
  src/components/apps
  src/components/agent-tools
  src/components/explore/__tests__/ExploreAgents.test.tsx
  src/components/explore/__tests__/use-model-works.isolated.test.ts
  src/components/explore/__tests__/ExploreSkills.test.tsx
  src/components/explore/__tests__/ExploreDetailRoute.test.ts
  src/components/explore/__tests__/ExploreFeatured.isolated.test.tsx
  src/components/explore/__tests__/ExploreApps.logos.test.ts
  src/components/explore/__tests__/ExploreApps.test.tsx
  src/components/explore/__tests__/explore-review-regressions.isolated.test.tsx
  src/components/explore/__tests__/explore-trend-card.test.tsx
  src/pages/__tests__/new-task-explore-layout.test.ts
  src/components/explore/detail/__tests__/ExploreDetailDialog.test.tsx
  src/components/explore/detail/__tests__/AppDetailBody.isolated.test.tsx
  src/components/explore/detail/__tests__/TryAskingList.test.tsx
  src/pages/__tests__/ConnectedSettingsPage.test.tsx
  src/pages/__tests__/AppsConnectedPage.test.tsx
  src/pages/__tests__/ShowcasePage.test.tsx
  src/pages/__tests__/TrendsIframePage.test.tsx
  src/pages/__tests__/LoginPage.admission.test.tsx
  src/components/connect/__tests__/ConnectedRow.menu.isolated.test.tsx
  src/components/onboarding
  src/components/new-task
  src/components/video-studio/comments
  src/pages/__tests__/ProjectsPage.free-plan.test.tsx
  src/components/project/__tests__/PersonalSidebarView.desktop-footer.test.tsx
  src/components/project/responsibility-segmented-control.test.tsx
  src/pages/__tests__/use-chat-folder-navigation.test.tsx
  src/pages/__tests__/SitePlatformAccessControl.isolated.test.tsx
  src/pages/__tests__/SiteSearchIndexingControl.isolated.test.tsx
  src/pages/__tests__/PreviewExportActions.isolated.test.tsx
  src/pages/__tests__/PresentationExportAction.isolated.test.tsx
  src/components/project/__tests__/ProjectFilesPanel.test.tsx
  src/components/project/__tests__/MiraSidebar.test.tsx
  src/components/project/__tests__/editable-breadcrumb-name.test.tsx
  src/components/project/__tests__/GenerationRow.test.tsx
  src/components/project/__tests__/project-list-delete-plan.test.ts
  src/components/project/__tests__/ProjectFileMenu.isolated.test.tsx
  src/components/project/__tests__/ProjectListView.selection-bar.isolated.test.tsx
  src/components/comments/__tests__/comment-send-to-chat.test.tsx
  src/components/project/__tests__/composer-settings-card.test.tsx
  src/components/project/__tests__/composer-settings-tab.test.ts
  src/components/project/__tests__/new-chat-first-send-outcome.test.ts
  src/components/project/__tests__/talent-brief-attempt-fingerprint.test.ts
  src/components/project/__tests__/talent-brief-submission.test.ts
  src/components/project/__tests__/composer-responsibility-slot.test.tsx
  src/components/project/__tests__/use-human-task-type.test.tsx
  src/components/project/__tests__/use-unresolved-human-create.test.ts
  src/components/task/__tests__/chat-task-breadcrumb.test.tsx
  src/components/task/__tests__/use-panel-tab-expansion.test.ts
  src/components/task/__tests__/agent-panel-title.test.tsx
  src/components/settings/__tests__/TeamMemberDialog.test.tsx
  src/components/settings/__tests__/team-member-ui.test.ts
  src/components/settings/__tests__/TeamLogoPanel.test.tsx
  src/components/settings/__tests__/ProviderAccountGroup.test.tsx
  src/components/settings/__tests__/ProviderSubscriptionsSection.test.tsx
  src/components/settings/__tests__/TeamModelAllowlistPanel.test.tsx
  src/components/settings/__tests__/provider-subscription-ui.test.ts
  src/components/settings/__tests__/TeamGroupsTab.test.tsx
  src/components/settings/__tests__/UsageTokenSources.test.tsx
  src/components/settings/__tests__/ProviderAccountUsage.test.tsx
  src/components/shell/__tests__/RouteErrorBoundary.test.tsx
  src/pages/project-storage-rows.test.ts
)

case "${1:-}" in
  worker) run_worker ;;
  ui) run_ui ;;
  *) echo "usage: ci-unit-tests.sh worker|ui" >&2; exit 2 ;;
esac
