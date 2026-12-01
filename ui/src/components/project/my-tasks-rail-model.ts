import { HOME_COLUMNS, type HomeColumn, type HomeResponse, type HomeTask, homeColumnKey } from "../../api/home";

/** The My tasks tab in the sidebar: Human tasks first, then Agent tasks. */
export type MyTasksSource = "agent" | "human";

export const MY_TASKS_SOURCES: readonly { value: MyTasksSource; label: string }[] = [
  { value: "human", label: "Human" },
  { value: "agent", label: "Agent" },
];

/** What `GET /home` takes for the selected responsibility. */
export function homeSourceParam(source: MyTasksSource): HomeTask["source"] {
  return source;
}

interface RailColumn {
  items: HomeTask[];
  nextCursor: string | null;
  /** How many pages of this column are loaded; a refresh reads the same number again. */
  pages: number;
}

export type RailColumns = Record<HomeColumn, RailColumn>;

export const EMPTY_RAIL_COLUMNS: RailColumns = {
  on_hold: { items: [], nextCursor: null, pages: 0 },
  active: { items: [], nextCursor: null, pages: 0 },
  done: { items: [], nextCursor: null, pages: 0 },
};

/** The first page of every column, as `GET /home` answers it. */
export function railColumnsFromHome(response: HomeResponse): RailColumns {
  const columns = { ...EMPTY_RAIL_COLUMNS };
  for (const column of HOME_COLUMNS) {
    const page = response.columns[homeColumnKey(column)];
    columns[column] = { items: page.items, nextCursor: page.nextCursor, pages: 1 };
  }
  return columns;
}

/**
 * The next page of one column. A task already shown in any column is skipped, so a task that moved while
 * the pages were being read never appears twice.
 */
export function applyLoadMore(
  current: RailColumns,
  column: HomeColumn,
  page: Pick<RailColumn, "items" | "nextCursor">,
): RailColumns {
  const known = new Set(HOME_COLUMNS.flatMap((name) => current[name].items.map((task) => task.id)));
  const added = page.items.filter((task) => !known.has(task.id));
  return {
    ...current,
    [column]: {
      items: [...current[column].items, ...added],
      nextCursor: page.nextCursor,
      pages: current[column].pages + 1,
    },
  };
}

/** The sidebar's own memory: whether the section is open, which tab, and which columns are open. */
export interface MyTasksRailPrefs {
  open: boolean;
  source: MyTasksSource;
  openColumns: HomeColumn[];
}

const DEFAULT_MY_TASKS_RAIL_PREFS: MyTasksRailPrefs = { open: false, source: "human", openColumns: ["active"] };

function isSource(value: unknown): value is MyTasksSource {
  return value === "agent" || value === "human";
}

function isColumn(value: unknown): value is HomeColumn {
  return HOME_COLUMNS.some((column) => column === value);
}

export function parseMyTasksRailPrefs(raw: string | null): MyTasksRailPrefs {
  if (!raw) return DEFAULT_MY_TASKS_RAIL_PREFS;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const openColumns = Array.isArray(parsed.openColumns)
      ? [...new Set(parsed.openColumns.filter(isColumn))]
      : DEFAULT_MY_TASKS_RAIL_PREFS.openColumns;
    return {
      open: parsed.open === true,
      source: isSource(parsed.source) ? parsed.source : DEFAULT_MY_TASKS_RAIL_PREFS.source,
      openColumns,
    };
  } catch {
    return DEFAULT_MY_TASKS_RAIL_PREFS;
  }
}

export function serializeMyTasksRailPrefs(prefs: MyTasksRailPrefs): string {
  return JSON.stringify(prefs);
}

export function toggleColumn(openColumns: readonly HomeColumn[], column: HomeColumn): HomeColumn[] {
  return openColumns.includes(column) ? openColumns.filter((open) => open !== column) : [...openColumns, column];
}
