---
name: install-awesomic
description: |
  Install, self-host, set up or upgrade Awesomic on a laptop or a server with Docker. Use when
  asked to "install Awesomic", "self-host Awesomic", "run Awesomic on my server/laptop" or to fix
  a broken install. Works from this file's URL alone; never handles the human's password or keys.
---

# Install Awesomic

You install Awesomic for a human, often starting from only this file's URL in an empty folder.
Do the steps in order. From step 2 on, `docs/self-hosting.md` in the checkout has the detail;
follow it, do not improvise around it.

Safety, always:
- Never run `docker compose down -v`, `docker volume rm` or any `docker ... prune`: that deletes their data.
- Never delete, recreate or overwrite `worker-engine/.env` once it exists: its generated passwords
  are baked into the database. Only append to the `.env` next to `docker-compose.selfhost.yml`
  (setup keeps its image pins there).
- Never read, print or summarise either `.env` file, and never run `docker compose config` or
  `docker inspect` here. Change one setting at a time with `perl -pi -e`, as shown below.
- Never ask the human to paste a key or password into this chat: they connect their AI (Claude plan or
  an API key) in the app. Never choose, type or see the owner's password.
- The setup link signs its opener in as the owner: give it only to the human, never in a public
  place. Worker logs contain it too, so always filter them with `grep`.
- Never stop another program on their machine without asking. A command blocked by your sandbox,
  a permission prompt or sudo: ask the human; do not work around it.

## 1. Get the code

- Already inside a checkout (`./awesomic` and `docker-compose.selfhost.yml` exist)? Use it.
- Otherwise clone the repository this file came from. For
  `https://raw.githubusercontent.com/<owner>/<repo>/<branch>/skills/install-awesomic/SKILL.md`
  run `git clone -b <branch> https://github.com/<owner>/<repo>.git awesomic` (a
  `github.com/<owner>/<repo>/blob/<branch>/...` link works the same way). Private repository: once
  the human ran `gh auth login`, `gh repo clone <owner>/<repo> awesomic -- -b <branch>`; then `git -C awesomic status` must show `<branch>`.
- Clone into a path without spaces. Windows: work inside WSL 2 (Ubuntu) under `~`, never `/mnt/c`.
  No `git`: ask the human to install it (macOS: the Xcode command line tools).
- Start every later command with `cd <absolute path of the checkout> &&`.

## 2. Preflight (stop at the first failure and tell the human the named fix)

1. `docker compose version` prints v2 and `docker info` succeeds. Missing: Docker Desktop (macOS;
   Windows with WSL integration on for this distro) or Docker Engine (Linux), see
   docs/self-hosting.md § Requirements. Linux "permission denied" on the Docker socket: the human
   adds this user to the `docker` group (root-equivalent; log out and in) or runs setup themselves.
2. `docker info -f '{{.KernelVersion}} {{.MemTotal}}'`: kernel 6.2 or newer (the kernel Docker runs
   on, not the laptop's) and at least 4 GB of memory (Docker Desktop: Settings → Resources).
   Older kernel: docs/self-hosting.md § Requirements. The worker's own check in step 5 decides.
3. `docker volume ls -q -f name=awesomic_` prints nothing, or Awesomic was started from this checkout
   (`docker ps -aq -f label=com.docker.compose.project=awesomic -f label=com.docker.compose.project.working_dir=<absolute path>` prints an id):
   then it is this install, resume it. Otherwise another folder owns it: stop and ask the human.
4. Note which of ports 80 and 443 are busy (`lsof -nP -iTCP:80 -iTCP:443 -sTCP:LISTEN` on macOS, `ss -ltn`
   on Linux). Busy on a laptop: the port recipe in step 3. Busy on a server with a domain: ask the human (Caddy needs both).

## 3. Configure (before setup, while nothing secret is in the file yet)

`[ -f worker-engine/.env ] || cp worker-engine/.env.example worker-engine/.env`

Ask "laptop or server?" once unless it is obvious (macOS, Windows or a desktop = laptop).
- Laptop: Awesomic answers on `http://localhost`. Port 80 or 443 busy: append the two lines
  `AWESOMIC_HTTP_PORT=8080` and `AWESOMIC_HTTPS_PORT=8443` to the `.env` next to
  `docker-compose.selfhost.yml` (with `>>`), then
  `perl -pi -e 's|^PUBLIC_APP_URL=.*|PUBLIC_APP_URL=http://localhost:8080|' worker-engine/.env`.
- Server with a domain: its DNS A record (and AAAA, if any) points at this machine
  (`dig +short <domain>`). Then
  `perl -pi -e 's|^PUBLIC_APP_URL=.*|PUBLIC_APP_URL=https://<domain>|; s|^# APP_HOST=.*|APP_HOST=<domain>|' worker-engine/.env`.
  Published sites are optional: the same for `SITES_BASE_DOMAIN=` (needs wildcard DNS). Never
  leave either key set to an empty value: Caddy then fails to start.
- Server without a domain: plain http works only on localhost. Use the laptop recipe, but with the
  lines `AWESOMIC_HTTP_PORT=127.0.0.1:8080` and `AWESOMIC_HTTPS_PORT=127.0.0.1:8443` so nothing
  listens on the internet; the human opens it through `ssh -L 8080:localhost:8080 <server>`.
- Server on the internet for private use: settle access before setup with a cloud firewall that
  limits port 443 to their networks (their own IP included) and keeps port 80 open to everyone:
  the HTTPS certificate is issued through it. Do not rely on editing `Caddyfile.selfhost`: every
  update replaces that file. docs/self-hosting.md § Private use on a public host.
- Model keys: nothing to do here. The human connects their AI in the app on their first Send
  (or in **Settings → Models**); no file to edit, no restart.

## 4. Install

Setup takes 5 to 30 minutes, longer than a tool call may run: never run it in the foreground.
Start it in the background, then read `tail -n 5 logs/setup.out` about every 30 seconds until a
`setup exit` line appears:

`mkdir -p logs && nohup sh -c './awesomic setup --no-open; echo "setup exit $?"' > logs/setup.out 2>&1 &`

The checkout is a fork or a test copy, not `awesomic/awesomic`? Add `--build` after `setup`:
signed releases always come from `awesomic/awesomic`, so only `--build` installs this checkout.

- `setup exit 0`: the line starting with `AWESOMIC_SETUP_URL=` holds the human's link
  (`<PUBLIC_APP_URL>/install#code=XXXX-XXXX-XXXX`). "Automatic updates are off" means it built from
  this checkout; tell the human.
- `setup exit 3`: Awesomic is already installed; `./awesomic open --no-open` prints a one-time
  sign-in link for the owner (`AWESOMIC_SIGNIN_URL=`). Go to step 7.
- Anything else: section 8. After an interrupted run the next run may only roll back ("the install
  did not finish"); run it once more.

Fully headless only (no browser anywhere, the human asked for it and wrote the password into a
file themselves): the human runs `./awesomic setup --owner-email <email> --owner-name <name> --owner-password-stdin < <their file>`.

## 5. Verify

1. `curl -sf <PUBLIC_APP_URL>/api/health` answers `"status":"healthy"` (retry for up to 2 minutes).
2. `curl -sf <PUBLIC_APP_URL>/api/auth/admission` shows `"install_required":true`.
3. `docker compose -f docker-compose.selfhost.yml logs worker 2>&1 | grep -E 'host chat isolation: PASS|host chat isolation failed' | tail -n 1`
   shows `host chat isolation: PASS` (each chat runs as its own Linux user).

## 6. Hand off (the human's step)

Give the human the `AWESOMIC_SETUP_URL` link and say: open it in your browser; it signs you in
as the owner, no form. Type your first prompt; on the first Send Awesomic asks how to power the AI
(your Claude plan, or an API key you paste). Add your email and password in Settings
whenever you like. Treat the link like a password: it works until it is claimed, even after a
restart, then never again. Lost link: `./awesomic open --no-open` prints the setup link again, or,
once claimed, a one-time sign-in link that works for 10 minutes.

## 7. After the human confirms

1. `curl -sf <PUBLIC_APP_URL>/api/auth/admission` now shows `"install_required":false`.
2. Model keys live in the app (**Settings → Models**; an OpenRouter key adds images and video).
   Never ask for a key in chat, and never edit one into a file for them.
3. Teammates join by invite from Team settings (`INTERNAL_ADMISSION_MODE=invite-only` is the
   default). Opening sign-up is the human's choice: docs/self-hosting.md § Sign-up.
4. Tell them: Awesomic runs while Docker runs; updates install themselves nightly when setup
   turned them on (docs/self-hosting.md § Updates); backups: docs/self-hosting.md § Backup.

## 8. Troubleshooting

| Seen | Fix |
| --- | --- |
| `the install did not finish` | `tail -n 20 logs/update.log`; after an interrupted run setup only rolls back, so run it once more. |
| `port is already allocated` or `ports are not available` | The port recipe in step 3, then setup again. |
| `PUBLIC_APP_URL must use HTTPS outside loopback` | Step 3, server without a domain. |
| `has neither an image nor a build context` | The first install rolled back: read the worker's last words with the command below, fix that, run setup again. |
| `host chat isolation failed` | The kernel or Docker Desktop lacks Landlock: docs/self-hosting.md § Requirements. |
| `INSTALL_REQUIRED` | Nobody owns this instance yet: open the setup link first. |
| `SETUP_CODE_INVALID` | The link is old or used: `./awesomic open --no-open` prints a working one. |
| `SIGNIN_CODE_INVALID` | The sign-in link timed out (10 minutes) or was used: run `./awesomic open` again. |
| `INSTALL_DONE` | Already set up: `./awesomic open`, sign in at `/login`, or ask the owner for an invite. |
| `REDIS_PASSWORD is empty` | The generate-once block is empty: run `./awesomic setup` again. |
| A database login error | `worker-engine/.env` no longer matches the database (replaced, or old volumes). Stop and tell the human; never delete a volume or change a generated value. |
| An update question | Updates log to `logs/update.log`: docs/self-hosting.md § Updates. Never `git pull` over an installed Studio. |
| `EMAIL_NOT_CONFIGURED` on password reset | No mail sender: docs/self-hosting.md § Password recovery (`--reset-password`). |

Worker log after a rolled-back install (compose commands fail then): `docker logs awesomic-worker-1 2>&1 | grep -E 'host chat isolation: PASS|host chat isolation failed|Error' | tail -n 5`
