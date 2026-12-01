---
name: site-management
description: Configure and publish the current project's free Awesomic site.
---

# Site management

Use `site_status`, `add_or_update_page`, `set_page_source`, and `publish_site` to configure and publish generated HTML from the current project, and `set_site_access` and `rename_site_link` to change who can open its free site link and the link's name.

- Pass the generated HTML file's workspace-relative `file_path` (for example `index.html` or `site/about.html`). The server resolves and, when needed, durably projects that exact current-project file; never pass storage paths, task IDs, session IDs, or project IDs.
- `set_page_source` needs both `page_path` (which page to change, for example `/about`) and `file_path` (the generated HTML to serve there).
- When a build step wrote the site into a folder (usually `out`, `dist`, or `build`), always call `publish_site` with `publish_root` set to that complete workspace-relative folder. Without it only registered pages and the files they reference publish, so routes and runtime-loaded files go missing. Every durable file under that folder publishes as-is except hidden paths (any file or folder whose name starts with `.`, other than a top-level `.well-known/`); pass `null` only to return the site to HTML/CSS crawl mode.
- A folder publish may carry an optional `somic.site.json` at the top of the `publish_root` folder. It configures how the site answers and is never served as a file. Every key is optional; an unknown key, a wrong value, or a page that is not in the folder fails the publish with `SITE_CONFIG_INVALID` and leaves the live site unchanged, so fix the file and publish again:

  ```json
  { "not_found_page": "/404.html", "spa_fallback": "/index.html", "folder_index": "serve" }
  ```

  - `not_found_page`: the page shown, with status 404, for any address the site does not have. Without it visitors get a plain "Not found".
  - `spa_fallback`: for a single-page app, the page served (status 200) for a missing address without a file extension, such as `/dashboard/settings`. Missing files such as `/logo.png` still get the 404.
  - `folder_index`: `"redirect"` (the default) sends `/about` to `/about/` when the page is `about/index.html`; `"serve"` answers `/about` directly with no redirect. Choose `"serve"` only when the site's links and assets use root-relative paths (`/about/photo.png`), because a relative `photo.png` would load from `/photo.png` at `/about`.
  - Page values are site paths that start with `/` and name an `.html` file in the folder.
  - The 404 page and the SPA fallback are served at whatever address the visitor asked for, at any depth, so they and everything they load must use root-relative paths (`/style.css`, `/assets/app.js`); a build tool's base path must be `/`, not `./`.
- Use `site_status` before mutations when the current page mapping is uncertain.
- Report the exact live URL and page list returned by `publish_site`, including superseded outcomes.
- Report any publish warnings with the successful result; missing assets may return 404, but do not block the available site snapshot.
- `SITE_PUBLISH_FOLDER_INCOMPLETE` means the folder could not be copied from the project computer whole, so nothing was published and the live site is unchanged. The message names each file under the reason that left it behind, with that reason's fix (a file another chat still keeps private, one over the Files size limit, a letter-case twin, a backslash in a name, a file still being written); do that fix, then publish again, and never tell the user the new version is live.
- `SITE_PUBLISH_FOLDER_SAVED_VERSION` means the live site may still show the folder as saved before this turn, and the turn republishes it by itself when it finishes. Never show warning codes to the user or claim the new build is live already; say in plain words that the site updates a few seconds after your reply and that they can ask you to publish again if it does not. When a user says the site looks old, compare the saved file with what the live URL serves before blaming a cache; Studio never caches published pages.
- A new site opens only for project members (`platform_access: project`): visitors must sign in to Studio, and non-members see a private page. After a site's first publish, or while the result still shows `platform_access: project` and the user has not chosen, ask whether anyone with the link should be able to open it and whether the generated link name suits them. Never make a site public or rename its link without the user asking or agreeing.
- `set_site_access` takes `project` (members only) or `public` (anyone with the link) and applies at once without republishing. The free site link stays hidden from search engines (noindex) unless the site is public and someone who can edit the project turns on "Show in search engines" in Settings; point questions about Google or SEO to that switch. When `set_site_access` returns `shows_in_search_engines: true`, tell the user the site will also appear in Google.
- `rename_site_link` takes the new first label of the free site address (3–48 lowercase letters, numbers, and single hyphens). The old link stops working immediately, so confirm first when the user may have shared it; a taken or reserved name is refused, so offer a few alternatives and let the user pick; never choose a different name yourself.
- These tools manage only the free subdomain site. They cannot unpublish, delete pages or sites, or attach/change custom domains. For a custom domain or any destructive action, direct the user to manual Settings.
