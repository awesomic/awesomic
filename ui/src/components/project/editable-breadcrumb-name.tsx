import { Link } from "react-router-dom";
import { BreadcrumbLink, BreadcrumbPage } from "@/components/ui";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename, useRenameRequest } from "@/hooks/use-inline-rename";
import { displayPaths } from "@/lib/display-paths";
import { cn } from "@/lib/utils";

interface EditableBreadcrumbNameProps {
  value: string;
  canEdit: boolean;
  onRename: (next: string) => void;
  className?: string;
  inputClassName?: string;
  /** Rename asked for from a menu; any change to this counter starts the edit. */
  renameRequest?: number;
  /**
   * Set where the name is not the last crumb (a view follows it): it links there, and Rename from
   * the menu is the way to edit it.
   */
  href?: string;
}

export function EditableBreadcrumbName({
  value,
  canEdit,
  onRename,
  className,
  inputClassName,
  renameRequest = 0,
  href,
}: EditableBreadcrumbNameProps) {
  // The rename field edits the stored name; only the shown name reads machine paths plainly.
  const { editing, start, inputProps } = useInlineRename({ value, onSubmit: onRename });

  useRenameRequest(renameRequest, canEdit, start);

  if (editing) {
    return (
      <input
        {...inputProps}
        aria-label={`Rename ${displayPaths(value)}`}
        className={cn(INLINE_RENAME_INPUT_CLASS, inputClassName)}
      />
    );
  }

  if (href) {
    return (
      <BreadcrumbLink asChild>
        <Link to={href} className={className}>
          {displayPaths(value)}
        </Link>
      </BreadcrumbLink>
    );
  }

  return (
    <BreadcrumbPage className={className} onDoubleClick={canEdit ? start : undefined}>
      {displayPaths(value)}
    </BreadcrumbPage>
  );
}
