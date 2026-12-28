# 🐋 dsh-whale-assistant — a whale companion for DeepSeek Harness

![CI](https://github.com/LengMu-Cloud/dsh-whale-assistant/actions/workflows/ci.yml/badge.svg)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@lengmu-cloud/dsh-whale-assistant?label=npm)](https://www.npmjs.com/package/@lengmu-cloud/dsh-whale-assistant)

A third-party plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`).
Install it in the DSH Windows desktop app and you get a small whale floating on your wallpaper — drag it
anywhere on the desktop; the next time you open DSH it's still where you left it — and switch between
three forms from the right-click menu. The whale watches your tasks for you: started, done, needs your
review or answer, failed, aborted, truncated — all become notifications, even while DSH runs in the
background with no window open. **Double-click a notification bubble to jump straight back to that
conversation** — the DSH window comes to the front with it. Clicking a history row jumps back too.
On top of that, the **Whale Assistant** panel page in the DSH sidebar holds notifications, usage,
history, weekly reports and settings — the desktop pet's right-click menu jumps straight to it.

> **Read-only**: it never intercepts or modifies agent behavior. All data stays on your machine
> (`~/.dsh/whale-assistant.json` + `localStorage`), and the plugin makes no external network requests.

中文说明见 [README.md](README.md)。

## What it does

- **Cross-session task notifications** — task started / done / needs your review or answer / failed /
  aborted / truncated. Only what needs your attention; sounds can be customized per category or muted.
  Works across conversations — and even while DSH runs in the background with no window open (in the
  web UI, a browser discarding the tab pauses notifications).
- **Unread badge** — click to read one, double-click to clear all; it disappears as soon as you read the
  last one.
- **Double-click a notification to wake the conversation (core)** — double-clicking a notification bubble
  jumps straight to the conversation it came from, and **clicking any history row** jumps there too; on
  the desktop pet this also **brings the DSH window to the front** — whether it's minimized, covered,
  or has no window open at all while DSH runs in the background.
- **Usage reports** — a three-line report on task completion: this task's tokens, the conversation
  total, and context-pressure percentage, with a configurable pressure warning threshold (20–100%).
- **Long-task & stuck alerts** — tasks running over 2 minutes show elapsed time and completed
  sub-task count; stuck tool calls raise an alert.
- **Task history** — search, clear by range (all / older than 7 days / older than 30 days), and click an
  entry to jump straight back to that conversation.
- **Weekly report** — 7-day stats, a last-night summary card, failures-only view. History export
  (Markdown / CSV) lives in Settings → Data.
- **Reminders** — countdown or wall-clock time; triple beep on fire, counted into the unread badge.
- **Companion & desktop pet** — petting & friendship, moods, daily props, sleeping. On the Windows desktop
  the whale floats right on your wallpaper in one of **three looks** you can switch anytime: the **full whale**,
  a **mini glass card** with a line-art whale, or a **hide-and-seek bubble** in the screen corner (click it and
  the whale pops back). Double-click sends it swimming back to its home corner — and if you grab it
  mid-swim, it startles ("哎呀！被你抓住了！😱") before you drag it wherever you like. A `🖥️ DSH window`
  menu refreshes the page or brings DSH back to the front, and `🔄 Restart pet` reloads the desktop pet.
- **Health self-check** — checks its own dependencies every 60 seconds; anomalies show a ⚠️ chip with
  per-item details, and the desktop pet self-heals / falls back to the in-page whale.
- **Built-in manual** — a searchable usage manual, in the DSH sidebar page ("小鲸鱼助手" → "📖 使用说明" tab).
- **Settings** — six sections (Notifications / Sounds / Monitoring / Data / Diagnostics / About): sound
  picker, one-tap mute, do-not-disturb window, tool timeout, history export.

## Comparison with similar plugins

> Based on the public one-line descriptions in the
> [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) list (2026-11-27),
> cross-checked cell-by-cell against each plugin's own repository docs (2026-11-29).
> `—` means "not mentioned in its public docs" (not necessarily unsupported); `△` means partially
> covered (see cell). Differences only; no quality judgement.

| Capability | Whale Assistant (dsh-whale-assistant) | dsh-pet (zealot00) | dsh-pet (FlytoMAYDAY80, macOS only) | dsh-token-pet | dsh-whale-galgame | whale-girl (vlln) |
|---|---|---|---|---|---|---|
| Form factor | In-page **+ Windows desktop pet** (separate process, 3 forms) | In-page sprite | Standalone desktop overlay (Electron) | In-page pet + usage overlay | In-page dialogue UI + resident desktop pet | In-page pet |
| Cross-session task notifications (6 kinds: started / done / review-or-answer / failed / aborted / truncated; customizable sounds) | ✅ + unread badge | — | △ status notifications (multi-session bubbles + sounds, no 6-kind split / no badge) | — | — | — |
| Badge interaction (click = read one / double-click = clear all / clears when read) | ✅ | — | — | — | — | — |
| Double-click a notification to jump back (desktop pet brings the DSH window to front; notifications arrive while DSH runs in the background) | ✅ | — | △ click opens the DSH window (no history-list jump) | — | — | — |
| Usage: per-task + conversation-total tokens + context pressure (20–100% threshold) | ✅ | — | — | ✅ (usage overlay) | — | — |
| History: search / range clear / click-to-jump to conversation | ✅ | — | — | — | — | — |
| Weekly report: 7-day / last-night summary / failures-only (history export lives in Settings → Data) | ✅ | — | — | — | — | — |
| Reminders | ✅ countdown / wall clock | ✅ alarm + pomodoro + sedentary/water nudges | — | — | — | — |
| Dependency health self-check + desktop-pet self-healing | ✅ | — | — | — | — | — |
| Companion interaction | petting / moods / props / sleep | skins + animation + status-linked | status-linked | doll animation + skin switching | affection / memory / CG | feed / play |
| Read-only (never intercepts agent behavior) | ✅ | unknown | ✅ (read-only per its README) | unknown | unknown | unknown |

**In one line**: most similar projects are "in-page status / companion" plugins. This one focuses on
**complete notification semantics** (6 event kinds + unread badge with jump-to-conversation), **usage
& weekly reports with history export**, and a **Windows desktop-pet mode with self-healing** — all strictly read-only.
Capability matrix, component layout and migration notes: see the Chinese [README.md](README.md).

## Requirements

| Item | Requirement |
|---|---|
| DeepSeek Harness | `dsh.engines >= 0.1.7` (in `whale-assistant/package.json`); tested with 0.1.7-rc.2, 0.2.0-rc.2, 0.2.1-rc.3 and 0.2.2-rc.5; on 0.3.0-rc.1 the coupling check and the desktop-pet verification passed; on 0.4.0-rc.1 the static compatibility scan (20/20), live probe (5/5) and desktop pet on-duty check passed. **Upgrade note:** since DSH 0.2.3 the host admits plugin routes with a host credential, so plugin builds 0.4.3 and older cannot load the **desktop pet** there (the in-app whale is unaffected) — update the plugin to 0.4.4 and restart DSH once |
| OS | The plugin runs inside DSH — supported platforms are determined by DSH itself. **In-page features** (sidebar panel + in-page whale) are pure JavaScript: the build and the full unit-test suite run continuously on Linux CI (ubuntu-latest). The **desktop pet** is Windows-only — its always-on-top window is launched via PowerShell + WebView2, both Windows components; macOS not yet tested |
| Git | Used by the route-2 installer to clone the repo (skip with `-Repo <local path>`); not needed for routes 1/3 |
| Node.js | Only needed to build from source / run tests |
| Runtime | Official desktop app (recommended) or any modern browser |

## Install (pick ONE route — do not mix, or you get two whales)

> Run DSH **once** before installing. The plugin does nothing without DSH, and a never-run fresh
> profile lacks the web-app skeleton (the plugin would stay pending).

1. **DSH plugin market (experimental UI, no command line; requires DSH 0.2.1+)** — in DSH open
   *Plugins → Experimental plugins → Custom plugin indexes*, enable it, then go to **Discover → Add index
   source** and paste:

   ```text
   https://cdn.jsdelivr.net/gh/LengMu-Cloud/dsh-whale-assistant@main/market/market-index.json
   ```

   Find **Whale Assistant** (打工小鲸鱼), pick a version, install, restart DSH. The market page only
   *notifies* about updates — reinstall to upgrade; if anything goes wrong, fall back to route 2.

2. **GitHub + scripts (Windows one-liner / manual for macOS & Linux)**:

   ```powershell
   git clone https://github.com/LengMu-Cloud/dsh-whale-assistant.git
   powershell -ExecutionPolicy Bypass -File "<repo>\install.ps1" -Repo "<repo>"
   ```

   Then restart DSH. Manual steps for macOS/Linux and troubleshooting are documented in the Chinese
   [README.md](README.md).

3. **npm package** — `@lengmu-cloud/dsh-whale-assistant` (published since 0.4.3):

   ```text
   dsh plugin --profile web add @lengmu-cloud/dsh-whale-assistant
   ```

   Note: this command targets the **web** profile. The Windows desktop app uses a separate `desktop`
   profile — the route-2 script targets it by default, or install from the market inside the desktop
   app (route 1).

4. **Community lists / third-party markets** — the plugin is also discoverable via community indexes
   that collect by the GitHub topic `dsh-plugin`. Ecosystem notes live in the Chinese [README.md](README.md).

After installing, restart DSH once (the host half must be loaded), then the whale appears on your
desktop (or in the page's bottom-right corner on the web). Right-click it for settings, history,
weekly report, reminders and the mode menu.

## Upgrade & uninstall (summary)

- **Upgrade**: `git pull` (+ `node build-whale.js` only if you changed `src/`). Page-half changes take
  effect via the right-click refresh menu (desktop) or F5 (web); host-half changes need a **DSH
  restart** — 0.4.3 touched both halves, so restart once after upgrading. Desktop-pet updates:
  right-click **🔄 Restart pet** (after one full DSH restart to register that menu item).
- **Uninstall**: remove the plugin in the official plugin manager (or delete the `package.json`
  dependency row + `dsh.profile.bundles` entry), delete the node_modules link, and remove any legacy
  `cordis.patch.yml` registration. Full details in the Chinese [README.md](README.md).

## Safety & privacy

- Consumes DSH's public event stream and projections **read-only**; never intercepts or rewrites tasks.
- Server half adds local loopback HTTP routes only; no external requests, no telemetry, no analytics.
- Since DSH 0.2.3 the host admits plugin routes with a host credential. The routes the in-app whale uses keep
  that default. The eight routes the desktop pet uses declare themselves credential-free (the pet window
  cannot carry the host credential) and are guarded instead by the host's source check plus the plugin's
  own loopback fence and a pet token generated at random on every launch. The one route both forms share,
  the real-time push stream, decides per connection: a connection carrying the pet token is admitted without
  the host credential, every other connection keeps the host default.
- Data lives in `~/.dsh/whale-assistant.json` (server-side mirror) and browser `localStorage`; nothing is
  synced across machines.
- The whale body is the DeepSeek whale mark (rights belong to DeepSeek); this project is unofficial and
  not affiliated with DeepSeek.

## Development

```text
node build-whale.js       # rebuild whale.js + whale-map.md from src/ (35 modules) and sync release copies
node test-whale.js        # vm sandbox unit tests (1290 assertions)
node test-chip-gate.js    # chip gate pure functions (19 assertions)
node test-host-store.js   # host-side ledger tests (281 checks)
node scripts/audit-deps.js
node check-dsh-compat.js --static "<DSH install dir>"   # before a DSH upgrade: scan the new package for coupling points (reads inside app.asar on 0.3.0+)
node check-dsh-compat.js --live --port <port> [--cdp]   # after a DSH upgrade: probe the running instance (routes / pet routes / debug port)
node scripts/run-e2e.js        # end-to-end drive (see Chinese README for scenarios)
```

See [docs/architecture.md](docs/architecture.md) and [docs/seams.md](docs/seams.md) (Chinese).

## Links

- Chinese README (full docs): [README.md](README.md)
- Features: [FEATURES.md](FEATURES.md) (Chinese)
- Changelog: [CHANGELOG.md](CHANGELOG.md) — current version **0.4.51**
- License: [MIT](LICENSE)

---

*Third-party, unofficial plugin for DeepSeek Harness, maintained by [LengMu-Cloud](https://github.com/LengMu-Cloud).
DSH and the DeepSeek whale mark belong to DeepSeek and their respective owners — the whale mark is used
only as an unofficial plugin icon; the MIT license covers this repository's original code.*
