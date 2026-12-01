/**
 * The `ignore` list a brand-new `somic.runtime.json` starts with: reproducible
 * dependency trees and build/tool caches that should stay on the project
 * computer instead of being copied into Files.
 *
 * Owner-approved user-facing default (2026-10-21). It is written only when
 * Studio creates a config that does not exist yet; an existing config is never
 * merged with it. (A capped turn-end listing adds only the generated folders
 * it met, and a config it creates holds only those, `project-ignore-add.ts`.) Do not remove this under "Give users the system":
 * the user can edit or delete the list like any other line they own.
 *
 * Never list `dist/`, `build/` or `out/` (site publish reads them), `.env`,
 * source folders, or `.git/`. `vendor/` is anchored to the project root
 * (`/vendor/`, where Composer and Go keep dependencies) so a site's
 * `assets/vendor/` keeps publishing.
 */
export const DEFAULT_PROJECT_IGNORE: readonly string[] = Object.freeze([
  "node_modules/",
  ".next/",
  ".nuxt/",
  ".svelte-kit/",
  ".turbo/",
  ".parcel-cache/",
  ".cache/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".pytest_cache/",
  ".mypy_cache/",
  ".ruff_cache/",
  "/vendor/",
  ".worktrees/",
]);
