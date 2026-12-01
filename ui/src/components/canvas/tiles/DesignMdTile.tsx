import type { ProjectFile } from "@/api/files";
import { Document } from "@/components/files/preview-molds/Document";

/**
 * Canvas tile for project-scope DESIGN.md. Uses the Document mold with the
 * `isDesignMd` flag so it gets the 2 px terracotta left ribbon + JetBrains
 * Mono filename per FINAL-PLAN §4.2.3.
 */

export interface DesignMdTileProps {
  file: ProjectFile;
  className?: string;
}

export function DesignMdTile({ file, className }: DesignMdTileProps) {
  return <Document name={file.name} isDesignMd {...(className ? { className } : {})} />;
}
