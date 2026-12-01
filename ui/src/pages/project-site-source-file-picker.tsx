import { Check, ChevronDown, ExternalLink } from "lucide-react";
import { useState } from "react";
import { buildDownloadUrl, type ProjectFile } from "@/api/files";
import {
  Button,
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui";
import { matchSourceFileKeywords } from "@/lib/site-source-file-search";
import { pageSourceDisplayPaths, pageSourceFileName, pageSourcePath } from "./project-site-page-options";

/**
 * Display paths per source-file list. Every option and preview link of one
 * list shares the same array, so the paths are computed once per list instead
 * of once per rendered option.
 */
const displayPathsByList = new WeakMap<ProjectFile[], Map<string, string>>();

/**
 * Secondary path text shown next to the file name, or null when the path is
 * only the file name again (a root-level file) and would duplicate it.
 */
function sourcePathHint(file: ProjectFile, sourceFiles: ProjectFile[]): string | null {
  let displayPaths = displayPathsByList.get(sourceFiles);
  if (!displayPaths) {
    displayPaths = pageSourceDisplayPaths(sourceFiles);
    displayPathsByList.set(sourceFiles, displayPaths);
  }
  // Every caller passes a file taken from `sourceFiles`; should one ever come
  // from elsewhere, its full path is the label that cannot be ambiguous.
  const displayPath = displayPaths.get(file.id) ?? pageSourcePath(file);
  return displayPath === pageSourceFileName(file) ? null : displayPath;
}

export function SourceFileOption({
  file,
  sourceFiles,
  compact = false,
}: {
  file: ProjectFile;
  sourceFiles: ProjectFile[];
  /** Single-line layout for fixed-height hosts such as a select trigger. */
  compact?: boolean;
}) {
  const fileName = pageSourceFileName(file);
  const pathHint = sourcePathHint(file, sourceFiles);
  if (compact) {
    return (
      <span className="flex min-w-0 items-baseline gap-1.5 text-left">
        <span className="shrink-0 font-medium text-foreground">{fileName}</span>
        {pathHint && <span className="min-w-0 truncate text-muted-foreground">{pathHint}</span>}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col items-start gap-0.5 py-0.5 text-left">
      <span className="font-medium text-foreground">{fileName}</span>
      {pathHint && <span className="max-w-full break-all text-xs text-muted-foreground">{pathHint}</span>}
    </span>
  );
}

/**
 * Combobox options are not an interactive-link host. Keep the exact-file
 * preview as a sibling of the picker so it remains keyboard and pointer usable.
 */
export function SourceFilePreviewLink({ file, sourceFiles }: { file: ProjectFile; sourceFiles: ProjectFile[] }) {
  const pathHint = sourcePathHint(file, sourceFiles);
  return (
    <a
      className="inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
      href={buildDownloadUrl(file.id)}
      target="_blank"
      rel="noreferrer"
      aria-label={`Preview ${pageSourcePath(file)}`}
    >
      <ExternalLink className="size-3 shrink-0" />
      <span className="min-w-0 truncate font-medium">{pageSourceFileName(file)}</span>
      {pathHint && <span className="max-w-40 min-w-0 truncate sm:max-w-64">{pathHint}</span>}
    </a>
  );
}

/**
 * Searchable picker for a page's HTML source. A project can hold hundreds of
 * generated HTML files, so the list filters as the user types and its options
 * mount only while the popover is open. `autoOption` adds a leading "no exact
 * file" choice. `placeholder` wins over it while there is no list to choose from.
 */
export function SourceFileCombobox({
  value,
  sourceFiles,
  disabled,
  placeholder,
  ariaLabel,
  onChange,
  triggerId,
  autoOption,
}: {
  value: string;
  sourceFiles: ProjectFile[];
  disabled: boolean;
  placeholder: string | undefined;
  ariaLabel: string;
  onChange(value: string): void;
  triggerId?: string;
  autoOption?: { value: string; label: string };
}) {
  const [open, setOpen] = useState(false);
  const selectedFile = sourceFiles.find((file) => file.id === value) ?? null;
  const pick = (next: string) => {
    setOpen(false);
    if (next !== value) onChange(next);
  };
  return (
    // Modal so the list scrolls inside a dialog, whose scroll lock would otherwise swallow the wheel.
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={triggerId}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={disabled}
          className="w-full justify-between font-normal!"
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {selectedFile ? (
              <SourceFileOption file={selectedFile} sourceFiles={sourceFiles} compact />
            ) : (
              <span className="text-muted-foreground">{placeholder ?? autoOption?.label}</span>
            )}
          </span>
          <ChevronDown className="size-4 shrink-0 opacity-50" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) min-w-72 p-0" align="start">
        <Command filter={matchSourceFileKeywords}>
          <CommandInput placeholder="Search HTML files" />
          <CommandList className="max-h-72">
            <CommandEmpty>No HTML file matches.</CommandEmpty>
            {autoOption && (
              <CommandItem
                value={autoOption.value}
                keywords={[autoOption.label]}
                onSelect={() => pick(autoOption.value)}
              >
                <span className="flex-1">{autoOption.label}</span>
                {!selectedFile && <Check className="size-4" aria-hidden />}
              </CommandItem>
            )}
            {sourceFiles.map((file) => (
              <CommandItem
                key={file.id}
                value={file.id}
                keywords={[pageSourcePath(file)]}
                onSelect={() => pick(file.id)}
              >
                <span className="min-w-0 flex-1">
                  <SourceFileOption file={file} sourceFiles={sourceFiles} />
                </span>
                {file.id === value && <Check className="size-4 shrink-0" aria-hidden />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
