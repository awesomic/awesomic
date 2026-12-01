# projects

## Purpose

The project use cases Admin → Operations needs (epic #4485). Only the queries they need live
here; the rest of the `projects` SQL stays in `api/routes/projects.ts` and `projects/`.

- Reads (#4486): `searchProjectsPage` (exact id or partial name; team, owner and status filters,
  active unless asked; newest first, 50 per page, `created_at DESC, id DESC` keyset; the filters'
  total) and `readProjectDetail` (team, owner, timestamps, task and chat counts,
  with role, latest published site, Marketplace link; unknown facts listed in `unavailable`).
  `suggestTeamProjectOwners` (#4534) lists who a team's owner filter can match: its projects'
  creators, members or not, and its current members, by name or email, at most 20.
- Writes (#4488), **one writer** for the customer routes and Operations: `createProject`
  (POST /projects and Operations create), `archiveProject` (DELETE /projects/:id and Operations
  archive), `renameProject` / `restoreProject` (Operations), and `writeProjectUpdate`, the row
  write the PATCH and every use case make. Archiving disables the free subdomains in the same
  transaction under the free-subdomain lock and retires the idle VM after commit; restoring
  does not re-enable them. Tasks, chats, collaborators, sites, custom domains and the
  Marketplace link are never touched. The customer cannot reach an archived project (access
  resolves active projects only), so restore exists only in Operations.
- Previewed actions pass `expected` (the preview's name and status): under the row lock a
  changed project is refused (409) and every blocker applies. The Inbox (`kind = 'inbox'`) is
  the only protected project: never renamed or archived.

The owner is the creator (`projects.created_by`). Tasks are every kind but the conversation
kinds (`legacyTaskKindSql`); chats are the conversations. The site rules an archive follows
live in `api/lib/site-project-subdomain.ts` (`PROJECT_FREE_SUBDOMAINS`), handed in through
`createProjectLifecycle`. Import this module only through `index.ts`.

## Tables

Writes `projects` (`updateProjectRow`, `insertProjectWithFreeSlug`) and, through the caller's
rules, `site_domains`; reads `teams`, `users`, `memberships`, `tasks`, `sites`,
`project_collaborators`. `infra/project-repository.ts` is the module's only SQL. The
unfiltered list and a partial name across teams read the whole `projects` table: no index
serves `name ILIKE '%…%'` or cross-team `created_at` order (not added).

## Events

Writes the team's `project_activity_events` entries, with `source: admin_operations` from Operations,
in the same transaction as the change they record (a failed entry rolls the change back).
