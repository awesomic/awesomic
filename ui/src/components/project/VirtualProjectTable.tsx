import { useVirtualizer } from "@tanstack/react-virtual";
import { Fragment, type KeyboardEvent, type ReactElement, useCallback, useLayoutEffect, useRef, useState } from "react";
import { Table, TableBody, TableCell, TableRow } from "../ui/table";
import { estimateProjectListRowHeight, type ProjectListTreeRow } from "./project-list-tree";

interface VirtualProjectTableProps {
  rows: readonly ProjectListTreeRow[];
  renderRow: (row: ProjectListTreeRow) => ReactElement;
  /** Column header, rendered inside the table so its cells share the row
   *  columns — a bar outside the table cannot line up with them without
   *  hardcoding widths. Sticky, so it survives scrolling the list. */
  header?: ReactElement;
}

/** Keeps the full file list in the model while mounting only the viewport.
 * Selection and mutations remain owned by ProjectListView. */
export function VirtualProjectTable({ rows, renderRow, header }: VirtualProjectTableProps) {
  const viewportRef = useRef<HTMLElement>(null);
  const [pendingFocus, setPendingFocus] = useState<number | null>(null);
  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return index;
      switch (row.kind) {
        case "file":
          return `file:${row.file.id}`;
        case "folder":
          return `folder:${row.folder.id}`;
        case "virtual_folder":
          return row.id;
        case "empty":
          return `empty:${row.folderId}`;
        case "pending_generation":
          return `pending:${row.generation.id}`;
      }
    },
    [rows],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewportRef.current,
    getItemKey,
    estimateSize: (index) => estimateProjectListRowHeight(rows[index] as ProjectListTreeRow),
    overscan: 8,
  });
  const virtualRows = virtualizer.getVirtualItems();

  useLayoutEffect(() => {
    if (pendingFocus === null || !virtualRows.some((item) => item.index === pendingFocus)) return;
    const target = viewportRef.current?.querySelector<HTMLElement>(
      `[data-row-index="${pendingFocus}"] [data-list-row="true"]:not([disabled])`,
    );
    if (target) {
      target.focus({ preventScroll: true });
      setPendingFocus(null);
    }
  }, [pendingFocus, virtualRows]);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (!event.currentTarget.contains(target) || target.closest("input, textarea, select, [contenteditable=true]"))
      return;
    const direction = event.key === "ArrowDown" || event.key === "Home" ? 1 : -1;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = target.closest<HTMLElement>("[data-row-index]")?.dataset.rowIndex;
    let index =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : current === undefined
            ? 0
            : Number(current) + direction;
    while (index >= 0 && index < rows.length) {
      const row = rows[index];
      if (row && (row.kind === "file" || row.kind === "folder" || row.kind === "virtual_folder")) {
        virtualizer.scrollToIndex(index, { align: "auto" });
        setPendingFocus(index);
        return;
      }
      index += direction;
    }
  };

  return (
    <section
      ref={viewportRef}
      className="h-full min-h-0 overflow-auto"
      aria-label="Project files list"
      onKeyDown={handleKeyDown}
      data-testid="project-files-viewport"
    >
      {/* This `section` is already the scroll container. The table's own wrapper
          would become a second one — `overflow-x: auto` drags `overflow-y` along
          — and the sticky header would anchor to it and scroll away. */}
      <Table aria-rowcount={rows.length} unwrapped>
        {header}
        {virtualRows.map((item, index) => {
          const row = rows[item.index];
          if (!row) return null;
          const previousEnd = virtualRows[index - 1]?.end ?? 0;
          return (
            <Fragment key={item.key}>
              {item.start > previousEnd && <TableSpacer height={item.start - previousEnd} />}
              <TableBody ref={virtualizer.measureElement} data-index={item.index} data-row-index={item.index}>
                {renderRow(row)}
              </TableBody>
            </Fragment>
          );
        })}
        <TableSpacer height={Math.max(0, virtualizer.getTotalSize() - (virtualRows.at(-1)?.end ?? 0))} />
      </Table>
    </section>
  );
}

/**
 * The empty run the virtualizer leaves above or below the mounted rows.
 *
 * `pointer-events-none`, not `hover:bg-transparent`: that utility and
 * `.cn-table-row:hover` (mira.css) have the same specificity, so source order
 * decides and the component style wins. The opt-out read as if it worked while
 * the spacer went on highlighting like a real row — an empty strip lighting up
 * under the cursor after the last file, with nothing to click. Taking it out of
 * hit-testing removes the hover instead of trying to outrank it, and lets a
 * drag aimed at the empty space below the list reach the drop target behind it.
 */
function TableSpacer({ height }: { height: number }) {
  return (
    <TableBody aria-hidden="true">
      <TableRow className="pointer-events-none border-0">
        <TableCell colSpan={6} className="border-0 p-0" style={{ height }} />
      </TableRow>
    </TableBody>
  );
}
