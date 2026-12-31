# 🐋 Whale Assistant (dsh-whale-assistant)

![CI](https://github.com/LengMu-Cloud/dsh-whale-assistant/actions/workflows/ci.yml/badge.svg)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/LengMu-Cloud/dsh-whale-assistant/blob/main/LICENSE)
[![npm](https://img.shields.io/npm/v/@lengmu-cloud/dsh-whale-assistant?label=npm)](https://www.npmjs.com/package/@lengmu-cloud/dsh-whale-assistant)

A desktop whale and task notification assistant for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`). A small whale floats on your Windows desktop and watches your tasks: started, done, needs your review or answer, failed, aborted, truncated — all become notifications. **Double-click a notification bubble to jump straight back to that conversation**; the desktop pet also brings the DSH window to the front. The **Whale Assistant** panel page in the DSH sidebar holds settings, pet forms, weekly reports and the built-in manual.

> **Read-only & private**: the plugin only consumes DSH's task event stream and projections — it never intercepts or modifies agent behavior. All data stays on your machine (`~/.dsh/whale-assistant.json` + `localStorage`), and the plugin makes no external network requests.

## 🐋 Desktop whale (Windows official desktop app · primary form)

- **Appears with DSH, disappears with DSH**: a borderless floating window on your wallpaper that can move across the whole desktop; not auto-started, no tray icon
- **Remembers where you dragged it**: drag it anywhere; next time DSH opens it is still there. Double-click to swim back to the corner; grab it mid-swim to stop it
- **Three forms** (right-click → 🎭 Switch form):
  - 🐋 **Full whale** — the whole whale floating on the desktop
  - 🪟 **Mini window** — a ~64×64 px dark glass rounded card with a line-art whale; badge and notifications keep working
  - 🙈 **Hide-and-seek bubble** — shrinks into a small bubble in the bottom-right corner; click it to pop back out
- **Right-click menu**: status line, ⏰ Remind me, 🔊 Sound on/off, 🎨 My gear, 📜 Task history, ⚙️ Settings, 📊 Weekly report, 🖥️ DSH window (refresh / open), 🔄 Restart whale, 🎭 Switch form, ✕ Close
- **Self-healing**: restarts if it exits unexpectedly; falls back to the in-page whale when the desktop form is unavailable

## 🔔 Notifications & jump-back (core)

- **Six task notification kinds**: started / done / needs your review or answer / failed / aborted / truncated — only what needs your attention; subtasks and subagents stay silent; background sessions still notify; sounds are customizable per category (audition in Settings)
- **Unread badge**: the red number on the whale shows unread notifications (up to 99+); click to read one, double-click to clear all, and it disappears as soon as you read the last one; pressure reminders also count
- **Double-click a notification to wake the conversation**: double-clicking a bubble jumps back to its conversation and marks it read; clicking any history row jumps back too; on the desktop pet this also brings the DSH window to the front (minimized, covered, closed, or running in the background)
- **Hover to pause**: hovering a bubble pauses its countdown; moving away resumes with the remaining time

## 📊 Usage, history & weekly reports

- **Three-line usage report** on task completion / failure: this task's tokens, conversation total, context-pressure percentage
- **Context-pressure reminder**: warns when context nears the limit; threshold adjustable with a slider (20–100%)
- **Long-task & stuck alerts**: tasks over 2 minutes show elapsed time and completed subtask count; stuck tool calls alert after the threshold (default 15 s, adjustable 5–60 s)
- **Task history**: search (case-insensitive), clear by range (all / older than 7 days / older than 30 days), click an entry to jump back; shared by every window on the same machine; export Markdown to clipboard / CSV download (Settings → Data)
- **Weekly report**: 7-day daily stats, today's summary, per-session details (click to jump), failures-only filter, last-night summary card, heartbeat row, companion ledger and pressure reminder count
- **Reminders**: countdown (5 / 10 / 25 / 60 minutes) or a specific time; triple beep and unread badge when due

## 💙 Companion & personalization

- **Petting** (right-click double-click): friendship +1, tiered lines, milestone heart rain at 10+/50+/100+
- **Mood**: gets grumpier the busier you are, with matching lines
- **Daily gear**: 5 completed tasks in a day earn ☕ coffee, 15 earn ⛑️ a red helmet; resets daily
- **Idle hearts / guide lines / sleeping**

## ⚙️ Settings & manual

The sidebar page **小鲸鱼助手** has four tabs: **Settings / Whale forms / Weekly report / Manual**.

- **Settings** has six sections: Notifications / Sounds / Monitoring / Data / Diagnostics / About — sound picker, one-tap mute, do-not-disturb window, tool timeout, pressure threshold, history export, debug mode, current version
- **Whale forms**: three-card switcher plus on-duty status
- **Manual**: searchable, collapsible sections with match highlighting
- Colors follow DSH light / dark themes automatically

## 🩺 Reliability & privacy

- Health self-check every 60 seconds; anomalies show a ⚠️ chip with details, and stay invisible when healthy
- SSE circuit breaker with probe self-healing; client retry with backoff
- Read-only task events; local storage; no external network requests

## 📦 Install & update

- **DSH Plugins page (recommended, supports one-click update)**: Plugins → Add plugin → enter `@lengmu-cloud/dsh-whale-assistant`, then restart DSH once. When installed from the npm registry, the **Version information** rail on the plugin detail page checks updates automatically: it shows "Up to date" or "Update to x.y.z available" with the publish date, unfolds the list of newer versions, and offers **Upgrade to x.y.z** — it stops and removes the installed version, installs the new one, and reinstalls the previous version automatically if the installation fails
- **Custom plugin index**: add `https://cdn.jsdelivr.net/gh/LengMu-Cloud/dsh-whale-assistant@main/market/market-index.json` in DSH Discover
- **GitHub + scripts**: clone `https://github.com/LengMu-Cloud/dsh-whale-assistant.git` and run `install.ps1` (local `link:` install for source development; the version check is not shown for this install type)
- **Compatibility**: `dsh.engines >= 0.1.7`; tested on 0.1.7-rc.2 / 0.2.0-rc.2 / 0.2.1-rc.3 / 0.2.2-rc.5 / 0.3.0-rc.1 / 0.4.0-rc.1. **On DSH ≥ 0.2.3 use 0.4.4 or newer** (older desktop pets are blocked by the host admission gate; restart DSH once after upgrading)
- **Platform**: the desktop whale is Windows official desktop only (PowerShell + WebView2); page features and the sidebar page are pure JavaScript (build and unit tests pass on Linux CI; macOS not tested on device)

## 🕘 Recent updates

### 0.4.52

- Fixed DSH 0.4.0 foreground shell tool (pwsh / bash) `attached` jobs being mistaken for background jobs and suppressing the "Tool timeout" warning; background job roster and subtask counts are unchanged

### 0.4.51

- Fixed the sidebar "Whale form" tab falsely reporting the desktop pet as away; it now shows it as active when running
- Fixed the "Tool timeout" warning not firing with the desktop whale, and adapted to DSH 0.4.0's preparing tool state and background job API (subtask count and slow-job exemption restored)
- Aborted tasks no longer pop a bubble while Do Not Disturb is on; tool result cleanup adapted to the DSH 0.4.0 event shape

### 0.4.5

- Plugin manager metadata: added the plugin icon, Chinese/English title and description, and Chinese/English Overview documents; fixed locale exports so DSH can read the title, description and Overview
- Metadata and documentation only — no runtime behavior changes

### 0.4.4

- DSH 0.2.3+ host admission: the desktop pet's eight routes declare themselves credential-free (keeping the host source check, loopback fence and pet token); the shared event stream decides per connection
- Only the latest state frame in a batch is applied, fixing form flipping and position resets
- Pressure threshold slider 20–100%, badge fixes, bubble tail fix, right-click "Restart whale", CSV formula-injection neutralization, etc.

### 0.4.3

- Sidebar "Whale Assistant" page, weekly report 3.0, notification read-state sync, theme following, UI polish v5, SSE probe self-healing, etc.

Full history: [CHANGELOG.md](https://github.com/LengMu-Cloud/dsh-whale-assistant/blob/main/CHANGELOG.md).

## 🔗 Links

- [GitHub repository](https://github.com/LengMu-Cloud/dsh-whale-assistant)
- [Features (FEATURES.md)](https://github.com/LengMu-Cloud/dsh-whale-assistant/blob/main/FEATURES.md)
- [Chinese README](https://github.com/LengMu-Cloud/dsh-whale-assistant/blob/main/README.md)
- [Issues](https://github.com/LengMu-Cloud/dsh-whale-assistant/issues)
- [npm package](https://www.npmjs.com/package/@lengmu-cloud/dsh-whale-assistant)
