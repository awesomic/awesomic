<div align="center">

<a href="https://awesomic.com"><img src=".github/assets/supernova-hero.gif" alt="Awesomic" width="100%"></a>

<h3>Agents + Humans = Super Intelligence</h3>

<p>An open-source AI workspace for you and your team.<br>Turn a brief into landing pages, decks, web apps, code, data analyses, reports, images and video.</p>

<p>
  <a href="#run-it-yourself">Self-host</a> ·
  <a href="https://studio.awesomic.com">Awesomic Cloud</a> ·
  <a href="docs/self-hosting.md">Docs</a> ·
  <a href="https://github.com/awesomic/awesomic/issues/new/choose">Report a bug</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="LICENSE">License</a>
</p>

<p>
  <a href="https://dl.todesktop.com/2608133vtijp2nt/mac/dmg/arm64"><img src="https://img.shields.io/badge/Download-macOS-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download macOS"></a>
  <a href="https://dl.todesktop.com/2608133vtijp2nt/windows/nsis/x64"><img src="https://img.shields.io/badge/Download-Windows-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Download Windows"></a>
  <a href="https://dl.todesktop.com/2608133vtijp2nt/linux/appImage/x64"><img src="https://img.shields.io/badge/Download-Linux-333333?style=for-the-badge&logo=linux&logoColor=white" alt="Download Linux"></a>
  <a href="https://apps.apple.com/app/id6802838980"><img src="https://img.shields.io/badge/App%20Store-iPhone-0D96F6?style=for-the-badge&logo=appstore&logoColor=white" alt="App Store iPhone"></a>
  <a href="https://play.google.com/store/apps/details?id=com.awesomic.studio"><img src="https://img.shields.io/badge/Google%20Play-Android-01875F?style=for-the-badge&logo=googleplay&logoColor=white" alt="Google Play Android"></a>
</p>

<sub>Desktop and mobile apps for <a href="https://studio.awesomic.com">Awesomic Cloud</a> · the macOS button is for Apple Silicon, <a href="https://dl.todesktop.com/2608133vtijp2nt/mac/dmg/x64">Intel Mac here</a></sub>

</div>

---

**Install with your coding agent.** Open Claude Code, Codex or any coding agent in an empty folder
and say:

```text
Install Awesomic on this computer by following https://raw.githubusercontent.com/awesomic/awesomic/main/skills/install-awesomic/SKILL.md
```

It runs the [install skill](https://github.com/awesomic/awesomic/blob/main/skills/install-awesomic/SKILL.md):
checks Docker, sets everything up and hands you one link to create your owner account. It never
sees your password, and you type your model keys into the file yourself. On Windows, run the
agent inside WSL 2. By hand instead: [Run it yourself](#run-it-yourself).

---

Awesomic is an AI workspace for your team. Drop a brief into a project and an agent takes it
from there: it reads your brand notes, browses references, writes files, generates images and
video, checks its own work, and hands you something you can preview, comment on, publish or
export.

<img src=".github/assets/tasktypes.gif" alt="One flow for a landing page, a pitch deck, an app, a video and a brand kit" width="100%">

## What you can build

- **Landing pages and sites**: sections, original copy, AI imagery, responsive, publishable
- **Presentations**: multi-slide decks, exported to PDF or PowerPoint
- **Web apps**: calculators, dashboards, widgets and full projects with a live preview
- **Code**: scripts, tests and repository changes, with GitHub connected
- **Data analyses and reports**: CSV, JSON and SQL exploration, tables, summaries, specs
- **Images and video**: single shots or batches

## Why teams use it

- **Projects, not prompts.** Every project keeps its files, brand notes and history; all its
  chats share them. Long runs keep going in the background.

<img src=".github/assets/computer.gif" alt="Project files, a long background run, scheduled tasks and sharing" width="100%">

- **Work together.** Teams, invites, shared projects, comments and per-team usage.

<img src=".github/assets/control.gif" alt="Every prompt your team writes, a chat saved as a team skill, and per-person budgets and models" width="100%">

- **Every task on one board.** See what's running, done, or waiting on you.

<img src=".github/assets/workflows.gif" alt="From a trend to a video, a site, a task and the team board" width="100%">

- **The agents you already pay for.** Claude or Codex, with your subscriptions or
  API keys.
- **Skills and apps.** Add your own skills and MCP apps; a free Awesomic account adds
  Awesomic's skills, apps and trends.

<img src=".github/assets/office.gif" alt="Apps, a shared keychain and every top model in one composer" width="100%">

## Awesomic Cloud

The fastest way to use Awesomic is the hosted version: nothing to install, always up to date.
Cloud also adds hosted extras, such as handing a task to a vetted Awesomic expert who delivers
in the same project.

<img src=".github/assets/experts.gif" alt="Hand a task to a vetted expert who delivers in the same project (Awesomic Cloud)" width="100%">

**Start free at https://studio.awesomic.com**

## Run it yourself

Awesomic also runs on your own laptop or server for your team, with Docker:

```bash
git clone https://github.com/awesomic/awesomic.git awesomic && cd awesomic
./awesomic setup
```

The guide covers laptops, servers with HTTPS, sign-up, backups and updates:
[docs/self-hosting.md](docs/self-hosting.md).

Or let your coding agent do it with the one-line prompt at the top of this page, which runs
[skills/install-awesomic/SKILL.md](skills/install-awesomic/SKILL.md).

## License

Awesomic is open source under the [MIT license](LICENSE). A few enterprise features live in `ee/`
folders under the [Awesomic Enterprise License](LICENSE-ENTERPRISE):

- **Everything outside `ee/` is MIT.** Use it at work, change it, fork it, ship it, at any team size.
  You never have to ask us or pay us.
- **Enterprise code** (it goes in `ee/` folders and says it is covered by the Awesomic Enterprise
  License) needs an Awesomic Enterprise license to run in production. You may read, change and test
  it for free. Talk to us: https://www.awesomic.com/pricing. The placeholder files this repository
  ships in `ee/` folders are MIT, so the open-source build is MIT end to end.
- What you create with Awesomic is yours.

> **Why the split?** The core stays MIT for everyone, forever. The companies that need enterprise
> features pay for them, and that is what funds the open core. If something in `ee/` is what you
> need and the price is what stops you, talk to us. We'd rather find a way than lose you.
> — Roman, Awesomic

The Awesomic name and logo are covered by [TRADEMARK.md](TRADEMARK.md).
