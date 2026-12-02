import { useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { AwesomicUnlock } from "@/components/awesomic/AwesomicUnlock";
import { Search01Icon } from "@/components/maia/hugeicons";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/maia/input-group";
import { ToggleGroup, ToggleGroupItem } from "@/components/maia/toggle-group";
import { routeSectionForLocation } from "@/components/nav/route-section";
import { useNavV2Active } from "@/components/nav/use-nav-v2-active";
import { cn } from "@/components/ui/cn";
import { type ExploreType, readExploreType, VISIBLE_EXPLORE_TYPES, writeExploreType } from "@/lib/explore-url-state";
import { TABLET_TOUCH_PANEL_CONTROLS } from "@/lib/tablet-touch";
import { useAuthStore } from "@/stores/auth-store";
import { ExploreAgents } from "./ExploreAgents";
import { ExploreApps } from "./ExploreApps";
import { ExploreFeatured } from "./ExploreFeatured";
import { CATEGORY_CHIP, ExploreMadeWithAwesomic } from "./ExploreMadeWithAwesomic";
import { ExploreSkills } from "./ExploreSkills";
import { CatalogIcon } from "./explore-trend-card";
import { useTrendCopyParam } from "./use-trend-copy-param";

/** The catalog heading names the section the app panel (or, on a phone, the section row) picked. */
const SECTION_TITLES: Record<ExploreType, string> = {
  featured: "Featured",
  made: "Made with Awesomic",
  agents: "Agents",
  skills: "Skills",
  apps: "Apps",
};

const CATALOG_SEARCH: Partial<Record<ExploreType, string>> = {
  agents: "Search agents",
  skills: "Search skills and prompts",
  apps: "Search apps",
};

/** Apps "All" is the absence of `category`; this value never reaches the URL. */
const ALL_APPS = "__all_apps__";

/** The picked section reads as the filled primary pill, a step louder than the category chips under it. */
const SECTION_CHIP =
  "border-foreground/7 data-[pressed]:border-primary data-[pressed]:bg-primary data-[pressed]:text-primary-foreground";

/**
 * Gutters never drop under the side insets (a sideways phone's Dynamic Island is wider than 40px), and a
 * wide phone shell sets the catalog in the same centred column as the composer above and the tab bar below.
 */
const CATALOG_GUTTERS =
  "pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))] phone-wide:pl-[max(0.75rem,var(--app-inset-left),calc(50%_-_var(--container-xl)/2))] phone-wide:pr-[max(0.75rem,var(--app-inset-right),calc(50%_-_var(--container-xl)/2))]";

/** The catalog under the Explore hero: the section the app panel picked, with its own search and filters. */
export function ExploreCatalog() {
  // A Remix resumed from a social sign-in waits for the session check (see the hook).
  const sessionSettled = useAuthStore((s) => !s.isLoading);
  useTrendCopyParam(sessionSettled);
  const [searchParams, setSearchParams] = useSearchParams();
  // The app panel's Explore items set `type`; the page carries no tab row of its own.
  const tab = readExploreType(searchParams);
  // The Explore panel exists only in a signed-in, non-phone shell whose route opens Explore: a phone keeps
  // the bottom bar, a signed-out visitor gets no app shell, and "New task" keeps the Tasks panel. Everywhere
  // else the sections come back as a row here. Until the session check settles the row stays hidden, so a
  // signed-in reader never sees it flash before the panel arrives. The stored section only steers chat pages,
  // never an Explore route, so none is passed.
  const { pathname, state } = useLocation();
  const shellMayOpenPanel = useAuthStore((s) => s.user !== null || s.isLoading);
  const sectionsInPanel =
    useNavV2Active() && shellMayOpenPanel && routeSectionForLocation(pathname, state, null) === "explore";
  const selectSection = (next: ExploreType) =>
    // `category` is read per section (a trend category is not an app category), so a switch drops it.
    setSearchParams((params) => {
      const nextParams = writeExploreType(params, next);
      nextParams.delete("category");
      return nextParams;
    });
  const catalogQuery = searchParams.get("q") ?? "";
  const setCatalogQuery = (value: string) =>
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params);
        if (value) next.set("q", value.slice(0, 100));
        else next.delete("q");
        return next;
      },
      { replace: true },
    );
  const [appCategories, setAppCategories] = useState<readonly string[]>([]);
  const appCategory = searchParams.get("category") ?? ALL_APPS;
  // A picked app category is a history entry, so Back returns to the previous one.
  const selectAppCategory = (next: string) =>
    setSearchParams((params) => {
      const nextParams = new URLSearchParams(params);
      if (next === ALL_APPS) nextParams.delete("category");
      else nextParams.set("category", next);
      return nextParams;
    });

  return (
    <section
      aria-labelledby="explore-catalog-heading"
      // overflow-x-clip: a phone's category carousels bleed past the gutters to the screen edge, never beyond it.
      className={cn("mx-auto w-full max-w-explore overflow-x-clip py-5", CATALOG_GUTTERS, TABLET_TOUCH_PANEL_CONTROLS)}
    >
      <div className="flex flex-col gap-4">
        {sectionsInPanel ? null : (
          <ToggleGroup
            aria-label="Explore sections"
            variant="outline"
            size="sm"
            spacing={1.5}
            value={[tab]}
            onValueChange={(next) => next[0] && selectSection(next[0] as ExploreType)}
            data-chip-row=""
            className="w-full pb-1"
          >
            {VISIBLE_EXPLORE_TYPES.map((value) => (
              <ToggleGroupItem key={value} value={value} className={SECTION_CHIP}>
                {SECTION_TITLES[value]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="explore-catalog-heading" className="min-w-0 font-heading text-xl font-semibold">
            {SECTION_TITLES[tab]}
          </h2>
          {CATALOG_SEARCH[tab] ? (
            <InputGroup className="ml-auto w-full sm:w-64">
              <InputGroupAddon>
                <CatalogIcon icon={Search01Icon} />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label={CATALOG_SEARCH[tab]}
                placeholder={CATALOG_SEARCH[tab]}
                maxLength={100}
                value={catalogQuery}
                onChange={(event) => setCatalogQuery(event.target.value)}
              />
            </InputGroup>
          ) : null}
        </div>

        {tab === "apps" && appCategories.length > 0 ? (
          <ToggleGroup
            aria-label="App categories"
            variant="outline"
            size="sm"
            spacing={1.5}
            value={[appCategory]}
            onValueChange={(next) => next[0] && selectAppCategory(String(next[0]))}
            data-chip-row=""
            className="w-full pb-1"
          >
            {[ALL_APPS, ...appCategories].map((value) => (
              <ToggleGroupItem key={value} value={value} className={CATEGORY_CHIP}>
                {value === ALL_APPS ? "All apps" : value}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : null}

        {tab === "made" ? (
          <ExploreMadeWithAwesomic />
        ) : (
          <div className="style-mira w-full" data-explore-tab={tab}>
            {tab === "featured" ? <ExploreFeatured /> : null}
            {tab === "agents" ? <ExploreAgents query={catalogQuery} /> : null}
            {tab === "skills" ? (
              <>
                <AwesomicUnlock kind="skills" />
                <ExploreSkills query={catalogQuery} />
              </>
            ) : null}
            {tab === "apps" ? (
              <>
                <AwesomicUnlock kind="apps" />
                <ExploreApps query={catalogQuery} onCategoriesChange={setAppCategories} />
              </>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
