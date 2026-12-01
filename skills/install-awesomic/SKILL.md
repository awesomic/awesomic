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
- Never ask the human to paste a key or password into this chat: they type secrets into the
  file in their own editor. Never choose, type or see the owner's password.
- The setup link creates the owner account: give it only to the human, never in a public place.
  Worker logs contain it too, so always filter them with `grep`.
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
- Model key (now saves a restart later): open the file for the human (macOS
  `open -e worker-engine/.env`; on a server they run `nano worker-engine/.env` themselves). They fill
  `ANTHROPIC_API_KEY=` or `OPENAI_API_KEY=` in the self-host block at the end of the file and tell
  you. Check without printing values:
  `awk -F= '/^(ANTHROPIC|OPENAI)_API_KEY=/{v[$1]=$2} END{for(k in v) print k, (v[k]==""?"empty":"set")}' worker-engine/.env`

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
- `setup exit 3`: Awesomic is already installed; the owner signs in at `/login`. Go to step 7.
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

Give the human the `AWESOMIC_SETUP_URL` link and say: open it in your browser and create your owner
account; Awesomic then asks you to connect a free Awesomic account (it adds Awesomic skills, apps
and trends; you need to own the Awesomic team you connect). Treat the link like a password: it
works once, and only until the worker restarts (reboot, Docker restart, the nightly update,
applying a key). Restart nothing until they confirm. Lost or dead link: the current one is
`<PUBLIC_APP_URL>/install#code=` followed by the output of
`docker compose -f docker-compose.selfhost.yml exec -T worker sh -c 'cat /app/worker-engine/artifacts/install/setup-code 2>/dev/null || true'`;
empty output means the owner already exists.

## 7. After the human confirms

1. `curl -sf <PUBLIC_APP_URL>/api/auth/admission` now shows `"install_required":false`.
2. No model key yet: the recipe in step 3 (optional `OPENROUTER_API_KEY` adds images and video),
   then `docker compose -f docker-compose.selfhost.yml up -d worker`. Never echo a key.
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
| `SETUP_CODE_INVALID` | The link is old or used: read the current code as in step 6. |
| `INSTALL_DONE` | Already set up: sign in at `/login`, or ask the owner for an invite. |
| `REDIS_PASSWORD is empty` | The generate-once block is empty: run `./awesomic setup` again. |
| A database login error | `worker-engine/.env` no longer matches the database (replaced, or old volumes). Stop and tell the human; never delete a volume or change a generated value. |
| An update question | Updates log to `logs/update.log`: docs/self-hosting.md § Updates. Never `git pull` over an installed Studio. |
| `EMAIL_NOT_CONFIGURED` on password reset | No mail sender: docs/self-hosting.md § Password recovery (`--reset-password`). |

Worker log after a rolled-back install (compose commands fail then): `docker logs awesomic-worker-1 2>&1 | grep -E 'host chat isolation: PASS|host chat isolation failed|Error' | tail -n 5`
