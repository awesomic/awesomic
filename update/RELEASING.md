# Release checklist

Every installed Studio installs a new release by itself overnight (`./awesomic update`,
docs/self-hosting.md § Updates). A release that breaks reaches every instance, so each one
follows these rules. They are rules, not code: the reviewer of the release checks them.

## Rules for every change that ships

1. **Expand/contract across one release.** A migration only adds (tables, nullable columns,
   indexes, new enum values). Removing or renaming waits for the next release, once no
   running version reads the old shape. The previous release must run on this release's
   schema: that is what makes the automatic image rollback safe.
2. **Backfills live in SQL migrations, never in app code.** Skipping releases (a laptop that
   slept for a month) then stays safe.
3. **No release needs operator action.** No new required `.env` key, no manual step, no
   "run this script after upgrading". A new setting has a working default.
4. **Long data migrations run as resumable background jobs**, never as a boot step: the
   updater waits about ten minutes for `/health` before it rolls back.
5. **Host files change only through `files[]`.** `docker-compose.selfhost.yml`,
   `Caddyfile.selfhost` and `awesomic` reach instances only inside a release; `update/trust`
   never does. Every image stays pinned (release images by digest through `.env`, third-party
   images by digest in the compose file) and no container mounts the Docker socket.

## Before pushing the `v<VERSION>` tag

- [ ] `VERSION` holds the new CalVer `YYYY.MM.DD-N`, dated today in San Francisco
      (America/Los_Angeles), and the tag is `v` + that value.
- [ ] The commit has already run in a live deployment.
- [ ] Upgrade proof on pulled images: N-1 → N with a running chat;
      N+1 failing health rolls back by itself; a tampered image digest is refused; a full
      backup disk is refused; a revoked N goes back to N-1.
- [ ] Each migration in the release passes rules 1-2; the release notes list any contract
      step deferred to the next release.

## Revoking a release (the kill switch)

Push `revoke/v<VERSION>` with the signing key. The public `release.yml` re-signs the latest
`release.json` with that version added to `revoked[]`. On their next run, instances never
install it, and instances running it go back to the newest earlier release they kept. Then
ship a fixed release: a version later than the revoked one installs normally.
