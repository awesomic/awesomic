# Self-hosting Awesomic

Run Awesomic for your own team on a laptop or a server. Everything runs on that one machine:
the app, the database, and the agents, each chat as its own Linux user confined to its
project. Prefer not to run anything? Start free at https://studio.awesomic.com.

Every command below runs in the repository root and uses `docker-compose.selfhost.yml`.
Never run `docker compose down -v`: it deletes the database and every project file.

## Requirements

- **Docker** with Compose v2 (`docker compose version`). macOS and Windows: a current Docker
  Desktop (its Linux VM is the machine the agents run in). Linux: Docker Engine.
- **4 GB of RAM** or more (or swap) for the first build; 8 GB is comfortable for a team.
- **Linux 6.2 or newer** with Landlock (ABI 3), which confines each chat to its project.

Supported systems:

| System | Notes |
| --- | --- |
| Ubuntu 24.04 or newer | works as installed |
| Ubuntu 22.04 | with the HWE kernel: `sudo apt install linux-generic-hwe-22.04 && sudo reboot` |
| Debian 13 | works as installed |
| Debian 12 | with the backports kernel: `sudo apt install -t bookworm-backports linux-image-amd64 && sudo reboot` (enable `bookworm-backports` in apt first) |
| Fedora (current) | works as installed |
| macOS, Windows | a current Docker Desktop; if its kernel lacks Landlock, Colima or Lima with Ubuntu 24.04 |

**Kernel recipe.** Check with `uname -r` (6.2 or newer). If the worker log says
`host chat isolation failed: Landlock ABI 3 is not available`, install the newer kernel from
the table, reboot, and run `./awesomic setup` again.

## Install

**On a laptop:**

```bash
git clone https://github.com/awesomic/awesomic.git awesomic && cd awesomic
./awesomic setup
```

`./awesomic setup` copies `worker-engine/.env.example` to `worker-engine/.env`, fills its
"generate once" block (database and Redis passwords, encryption keys), installs the newest
signed release (see [Updates](#updates)), starts everything, turns on the daily update, and
opens your secret setup link (`http://localhost/install#code=…`). Opening it signs you in as
the owner, with no form to fill: type your first prompt right away. The first download takes
several minutes. Docker must be running: setup stops with a
message, before it changes anything, when it is not.

**No signed release yet?** When no signed release can be installed (none published yet, or the
release feed is unreachable on a first install), `./awesomic setup` builds the images from this
checkout instead with `docker-compose.build.yml`, starts them and leaves automatic updates off.
`./awesomic setup --build` does the same on purpose. The first build takes several minutes and
needs the RAM listed under [Requirements](#requirements).

Ports 80 or 443 already taken on your machine? Put `AWESOMIC_HTTP_PORT=8080` (and
`AWESOMIC_HTTPS_PORT=8443` if needed) in a `.env` file next to `docker-compose.selfhost.yml`, and
set `PUBLIC_APP_URL=http://localhost:8080` in the self-host block, before `./awesomic setup`.

**On a server:**

1. Point a DNS A record (for example `studio.example.com`) at the server.
2. `[ -f worker-engine/.env ] || cp worker-engine/.env.example worker-engine/.env` (never
   overwrite an existing one: its generated passwords are baked into the database), then in the self-host block at the end
   set `PUBLIC_APP_URL=https://studio.example.com` and uncomment `APP_HOST=studio.example.com`
   (leave it commented out on a laptop: an empty value stops Caddy).
   Caddy gets the HTTPS certificate automatically. Ports 80 and 443 must be reachable.
3. Private use? Turn on the allowlist first (see [Private use on a public host](#private-use-on-a-public-host)).
4. `./awesomic setup --no-open` prints `AWESOMIC_SETUP_URL=https://studio.example.com/install#code=…`.
   Open it in your browser: it signs you in as the owner.

The setup link is the key to your Studio: keep it private. It works until you claim it, even
after a restart, and then never again. Lost it? `./awesomic open` prints it again (or, once
claimed, a sign-in link). The owner starts as "Owner" with no email or password; add yours
in **Settings** whenever you like, so you can also sign in with them.

**Sign back in from the shell:** `./awesomic open` opens (or with `--no-open`, prints) a
one-time sign-in link, `<PUBLIC_APP_URL>/install#signin=…`, that works once, for 10 minutes.
Anyone with shell access to this machine can do this, so treat the server shell as the owner's.

**Power the AI:** on your first Send, Awesomic asks how to run it: your own Claude plan, or an
API key you paste (Anthropic, OpenAI, or OpenRouter for images and video). Keys
live encrypted in the database; manage them any time in **Settings → Models**. No file to edit,
no restart.

**From a script, with no browser:** write the password to a file yourself, then
`./awesomic setup --owner-email you@example.com --owner-name "Your Name" --owner-password-stdin < password.txt`.
It exits with 3 when Awesomic is already installed.

**With your coding agent:** in an empty folder, tell Claude Code, Codex or another coding agent
"Install Awesomic on this computer by following
https://raw.githubusercontent.com/awesomic/awesomic/main/skills/install-awesomic/SKILL.md".
It clones the repository, prepares everything and hands you the one setup link; it never asks
for your passwords or model keys: you connect your AI in the app.

Never change a value in the generate-once block after setup: the database login and stored
secrets depend on it. `docker-compose.yml` is the development stack; never use it on a public host.

## Awesomic connection

Connect a free Awesomic account any time from **Settings → Awesomic**; a banner reminds you until
you do or dismiss it. Connecting needs this instance on HTTPS or on `localhost`.

What a free Awesomic account adds: Awesomic skills, apps and trends, kept up to date from
Awesomic, and the services your own keys do not cover (for example video), which come from
your Awesomic account. Without it, everything else keeps working with your own keys, your
own skills and your own custom MCP apps.

## Sign-up

A new instance is invite-only (`INTERNAL_ADMISSION_MODE=invite-only`): the owner invites
teammates from Team settings, and an invite link creates their account directly, with no mail
sender. Every member spends the instance's model keys (**Settings → Models**); each team's spend
shows on its Usage page.

To open sign-up to anyone who can reach the instance, remove `INTERNAL_ADMISSION_MODE` and
either configure a mail sender (below) or set `SKIP_EMAIL_VERIFICATION=true`. The second skips
proving that an email address is real, so use it only on a laptop, a private network or behind
the allowlist. With sign-up open, an invite link means "sign up, then accept the invite".
Apply with `docker compose -f docker-compose.selfhost.yml up -d worker`.

## Lifecycle email

Sender addresses are rows in the `app_settings` table, not env. A fresh install reads the
placeholder `noreply@example.com`, which your Mailtrap account refuses, so set real addresses on a
domain verified in Mailtrap before you rely on email (the worker picks them up within a minute):

```bash
docker compose -f docker-compose.selfhost.yml exec postgres psql -U worker -d worker_engine -c "
INSERT INTO app_settings (key, value) VALUES
  ('email.transactional_from', '\"hello@mail.example.org\"'),
  ('email.transactional_reply_to', '\"hello@example.org\"'),
  ('email.marketing_from', '\"hello@news.example.org\"'),
  ('email.marketing_reply_to', '\"hello@example.org\"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();"
```

Transactional keys cover every app email; marketing keys cover lifecycle mail. The optional `email.account_from` and `email.account_reply_to` keys give account mail (verification, password reset, invites) its own sender; each one left unset uses its transactional value.
Lifecycle mail goes through Mailtrap's Bulk stream using `MAILTRAP_API_KEY` unless overridden by
`MAILTRAP_BULK_API_KEY`; `MAILTRAP_BULK_FROM_NAME` and `MAILTRAP_BULK_API_URL` are optional.
Without any Mailtrap key, lifecycle email is skipped.

## Password recovery

With a mail sender (`MAILTRAP_API_KEY` in `worker-engine/.env`),
"Forgot password" sends a reset mail. Without one, reset it from the server shell (needs no
mail and works in any sign-up mode; the account must exist):

```bash
printf '%s' 'the-new-password' | docker compose -f docker-compose.selfhost.yml exec -T worker \
  bun run scripts/create-admin.ts --reset-password you@example.com
```

The owner can always get back in with `./awesomic open`, password or not.

## Private use on a public host

Anyone who can open the instance can try to sign in, and every member spends your keys.
On a server reachable from the internet, limit who reaches it: uncomment the four `@outside`
lines in `Caddyfile.selfhost`, list your networks (office, VPN), then
`docker compose -f docker-compose.selfhost.yml restart caddy`. Others get 403. Every update
replaces `Caddyfile.selfhost`, so check those lines after each update, or prefer a VPN or a
cloud firewall in front of the server: they survive updates. A firewall limits port 443 only
and keeps port 80 open to everyone, because the HTTPS certificate is issued through it.

## How it runs

The machine is the VM. Each chat runs as its own Linux user in its project's group, confined
to its project folder with Landlock, and chats run in parallel (four at once by default).
A chat can read and write its project, run any tool, reach the internet and start a preview.
It cannot read another project, another chat's private files or the worker's settings.

Trust statement: a shared kernel is not a VM. Host your own team, not strangers.

Project files live on the local disk, in the `worker_artifacts` Docker volume.

## Published sites

Uncomment `SITES_BASE_DOMAIN` and set it (for example `example-sites.com`, a different registrable domain from
`APP_HOST`) and point a wildcard DNS record `*.example-sites.com` at the server. Sites then
answer at `http://<slug>.example-sites.com`. On a laptop they answer at
`http://<slug>.localhost`.

## Figma and GitHub

Both use your own OAuth app.

- **Figma:** create an app in Figma's developer settings with the callback
  `<PUBLIC_APP_URL>/api/integrations/figma/oauth/callback`, then set `FIGMA_OAUTH_CLIENT_ID`,
  `FIGMA_OAUTH_CLIENT_SECRET` and `FIGMA_OAUTH_REDIRECT_URI` (that callback) in
  `worker-engine/.env`.
- **GitHub:** create a GitHub App with the callback
  `<PUBLIC_APP_URL>/api/me/github-connection/oauth/callback`, turn off user-token expiration
  (Optional features), then set `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`,
  `GITHUB_OAUTH_REDIRECT_URI` and `GITHUB_APP_SLUG`.

Apply with `docker compose -f docker-compose.selfhost.yml up -d worker`.

## Operating with psql

There is no admin screen; the few operator tasks are one SQL line each. Open a database shell:

```bash
docker compose -f docker-compose.selfhost.yml exec postgres psql -U worker worker_engine
```

```sql
-- Give another member owner rights (the database calls this role admin)
UPDATE users SET role = 'admin' WHERE email = 'teammate@example.com';
-- Disable a member and sign them out everywhere (enable: disabled = false)
UPDATE users SET disabled = true WHERE email = 'teammate@example.com';
DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = 'teammate@example.com');
-- Let a team use custom model proxy connections
UPDATE teams SET feature_flags = COALESCE(feature_flags, '{}'::jsonb) || '{"custom_proxy": true}'
 WHERE id IN (SELECT m.team_id FROM memberships m JOIN users u ON u.id = m.user_id
               WHERE u.email = 'owner@example.com');
```

Team members are managed by the team owner in Team settings.

## Logs

The worker writes one file per day to `logs/worker-<date>.jsonl` (root-owned; read with `sudo`
on Linux). Live output: `docker compose -f docker-compose.selfhost.yml logs -f worker`.

## Backup

Back up both the database and the project files:

```bash
docker compose -f docker-compose.selfhost.yml exec -T postgres pg_dump -U worker worker_engine > awesomic.sql
docker run --rm -v awesomic_worker_artifacts:/data -v "$PWD":/backup alpine \
  tar -czf /backup/awesomic-files.tgz -C /data .
```

## Updates

Updates are automatic and always on. `./awesomic setup` installs a daily trigger: a systemd
timer (04:00 plus up to an hour of random delay, and again after boot), launchd on macOS
(04:MM and at login), or cron elsewhere. Each run of `./awesomic update`:

1. downloads the newest `release.json` from the source named in `update/trust` and checks its
   cosign signature (the public repository's release workflow), then every file's sha256 and
   every image's signature. Anything that does not verify stops the run; nothing changes.
2. never installs a revoked release and never moves to an older one.
3. checks disk space and saves the database to `backups/awesomic-<time>-<version>.dump`
   (`pg_dump -Fc`; the newest 3 are kept).
4. stops the worker: running chats finish or go back to the queue (up to 10 minutes).
5. puts the new `docker-compose.selfhost.yml`, `Caddyfile.selfhost` and `awesomic` in place,
   pins the images by digest in `.env`, starts, and waits until the worker reports the new
   version on `/health`.
6. if the new version does not become healthy, puts the previous files and images back by
   itself. The database is never restored automatically: every release runs on the schema of
   the release after it.

Every step is one line in `logs/update.log`. You can run `./awesomic update` yourself at any
time. An update cut off half-way (power loss) is undone by the next run.

**Revoked releases.** When the running version is revoked, the next run goes back to the
newest earlier release kept under `update/releases/` (the last 3 installed).

**Pausing.** There is no setting. Stop the trigger in the OS:
`systemctl --user disable --now awesomic-update.timer` (`sudo systemctl disable --now
awesomic-update.timer` if setup ran as root), `launchctl unload
~/Library/LaunchAgents/com.awesomic.update.plist` on macOS, or delete the `# awesomic-update`
lines with `crontab -e`. `./awesomic setup` turns it back on.

**Restoring a backup by hand** (everything written after the backup is lost):

```bash
docker compose -f docker-compose.selfhost.yml stop worker
docker compose -f docker-compose.selfhost.yml exec -T postgres \
  pg_restore --clean --if-exists -U worker -d worker_engine < backups/awesomic-<time>-<version>.dump
docker compose -f docker-compose.selfhost.yml up -d worker
```

**This checkout.** Updates replace the three files above in place, so `git status` shows them
as changed; do not `git pull` over an installed Studio. To run your own build instead, pause
the trigger and run `./awesomic setup --build`.

**From a source build to signed releases.** A Studio built from this checkout has no release
to roll back to, so `./awesomic update` refuses to replace it on its own. To move: take a
[backup](#backup), delete the `AWESOMIC_*_IMAGE` lines from the `.env` next to
`docker-compose.selfhost.yml`, then run `./awesomic update` and `./awesomic setup`
(which turns the daily update on).

**Forks** point the four lines of `update/trust` at their own public repository; releases
never change that file. The release rules are in `update/RELEASING.md`.

## Outbound connections

Installing and updating call GitHub (the release feed named in `update/trust`, on
`github.com`) and the GitHub container registry (`ghcr.io`: the release images and the cosign
verifier); a build from this checkout and the stack's own images also pull from Docker Hub.
The instance itself calls: the model providers whose keys you set; Google Fonts, Fontshare and
jsDelivr (fonts and libraries in generated pages); Google's favicon service; and, once
connected, Awesomic, sending this instance's id and its `PUBLIC_APP_URL` origin. Agents reach
whatever their tasks need.

## What this edition includes

Everything in this guide runs on your own machine: projects and chats, agents on your own
model keys, your own skills and custom MCP apps, teams with invites, published sites and
signed automatic updates. Connecting Awesomic adds its skills, apps and trends (see
[Awesomic connection](#awesomic-connection)).

`worker-engine/.env.example` lists the settings a self-hosted instance uses; anything it does
not list can stay unset. If the model picker lists a model this instance cannot run, picking it fails with a
message that names the reason.

## Troubleshooting

- `docker compose -f docker-compose.selfhost.yml ps`, then `… logs <service>`.
- `service "worker" has neither an image nor a build context`: no release is installed yet;
  run `./awesomic setup` (or `./awesomic update`).
- An update did not happen: read `logs/update.log`; its last line names the step and reason.
- `REDIS_PASSWORD is empty`, or the worker cannot log in to the database: the generate-once
  block is empty or was changed. Run `./awesomic setup`; never edit a generated value.
- `host chat isolation failed`: see the kernel recipe under [Requirements](#requirements).
- `SETUP_CODE_INVALID`: the link is old or used; `./awesomic open` prints a working one.
- `SIGNIN_CODE_INVALID`: the sign-in link timed out (10 minutes) or was used; run `./awesomic open` again.
- `INSTALL_DONE`: the instance already has an owner; sign in at `/login`, or run `./awesomic open`.
