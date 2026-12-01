import { createContext, type ReactElement, useContext } from "react";

const NO_COVERED_FILES: ReadonlySet<string> = new Set();

/** The live file rows a drawn result card replaces (see `coveredFileRowIds`), by message id. */
export const ResultCoveredFilesContext = createContext<ReadonlySet<string>>(NO_COVERED_FILES);

/** Hides a live file row whose file the result card under the reply already shows. */
export function CoveredFileGate({ id, children }: { id: string; children: ReactElement }): ReactElement | null {
  const covered = useContext(ResultCoveredFilesContext);
  return covered.has(id) ? null : children;
}
