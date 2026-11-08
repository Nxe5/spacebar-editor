# Spec 57 — Assistant / Spotlight Mode, Home Workspace & Onboarding Expansion

> **Status:** 📋 **Proposed — design draft, not scheduled.** A Raycast-style, globally-summonable assistant surface that runs against a persistent **Home workspace** (not a specific project), with use-case-organized actions (shell / web / files), real **web search**, and a small durable **assistant memory** of what was edited and searched. Extends first-run onboarding to configure it.
> **Version:** 0.1 — 2026-09-07
> **Area:** App lifecycle · New surface (Spotlight) · Tools · Web search · Memory · Onboarding · Security · Trust
> **Depends on:** [53-system-tray-desktop-assistant.md](53-system-tray-desktop-assistant.md) (tray/global-hotkey/lifecycle) · [54-project-hub-notes-boards.md](54-project-hub-notes-boards.md) (command palette · SQLite data layer) · [56-configurable-panel-layout.md](56-configurable-panel-layout.md) (chat side) · [36-first-run-onboarding.md](36-first-run-onboarding.md) · [45-security-hardening-and-capability-expansion.md](45-security-hardening-and-capability-expansion.md) · [55-pluggable-harness-adapters.md](55-pluggable-harness-adapters.md)
> **Companion docs:** [OVERVIEW.md](../overview/OVERVIEW.md) · [17-roadmap.md](17-roadmap.md) · [09-tool-system.md](09-tool-system.md)

---

## Table of Contents

1. [Motivation](#1-motivation)
2. [How this relates to specs 53 / 54 / 56](#2-how-this-relates-to-specs-53--54--56)
3. [Launch modes](#3-launch-modes)
4. [The Home workspace](#4-the-home-workspace)
5. [The Spotlight surface](#5-the-spotlight-surface)
6. [Global quick-launch shortcut](#6-global-quick-launch-shortcut)
7. [Use-case-organized actions](#7-use-case-organized-actions)
8. [Web search tool](#8-web-search-tool)
9. [Assistant memory](#9-assistant-memory)
10. [Onboarding expansion](#10-onboarding-expansion)
11. [Security & trust](#11-security--trust)
12. [Settings](#12-settings)
13. [Phased rollout](#13-phased-rollout)
14. [Open questions](#14-open-questions)
15. [Files to change](#15-files-to-change)

---

## 1. Motivation

Spacebar today only launches *into a project*: `spacebar <dir>`, or the Welcome screen asking you to open a folder. But a huge fraction of assistant use is **not** project-scoped — "what's the shell command to…", "search the web for…", "rename these files on my Desktop", "what did I change yesterday?". Forcing every such question through "open a folder first" is friction, and it's exactly the niche Raycast/Spotlight-style launchers own.

This spec defines a **globally-summonable assistant** that:

- opens on a keystroke from anywhere (§6), as a **minimal Spotlight surface** (§5) rather than the full workbench;
- runs against a persistent **Home workspace** (§4) — a real, sandboxed folder that is the default "assistance area" when you don't have a specific project open;
- organizes what it can do into **use cases** — shell, web, files — instead of one undifferentiated chat (§7);
- can genuinely **search the internet** (§8), not just fetch an allowlisted URL; and
- keeps a **small durable memory** (§9) of what it edited and searched, so it has continuity across sessions without a full project.

It also folds the new setup choices (this mode, the quick-launch key, chat side, theme) into **first-run onboarding** (§10).

## 2. How this relates to specs 53 / 54 / 56

This spec is the **product glue** over three existing drafts; it does not re-implement their plumbing.

| Need here | Provided by | This spec adds |
|-----------|-------------|----------------|
| Tray icon, launch-at-login, run-without-window, single-instance, global hotkey | **[53](53-system-tray-desktop-assistant.md)** §3–4 | The *Spotlight UX* on top of it; a concrete default hotkey (§6) |
| Raycast-style command palette, SQLite data layer | **[54](54-project-hub-notes-boards.md)** §6, §8 | Use-case action groups (§7) and the assistant-memory schema (§9) that ride the same SQLite layer |
| Chat on left/right | **[56](56-configurable-panel-layout.md)** | Exposed as an onboarding step (§10) |
| System-scope tools + trust escalation | **[53](53-system-tray-desktop-assistant.md)** §6–7, **[45](45-security-hardening-and-capability-expansion.md)** | Scopes the assistant to the **Home workspace** by default (§4) so we get most of the value *without* 53's full system-mutation surface |

**Ordering:** 54's SQLite layer and 53's tray/hotkey plumbing are prerequisites for the richest form of this spec, but §4–§5 (Home workspace + a Spotlight window launched from the existing app) can ship on top of 53's hotkey alone, before 53's `system_*` write tools.

## 3. Launch modes

Three ways the one binary starts:

| Mode | Entry | Scope | Surface |
|------|-------|-------|---------|
| **Editor** (today) | `spacebar <dir>`, Welcome, dock icon | one project folder | full workbench |
| **Home Assistant** (new) | app icon with no project / "Open Assistant" | the **Home workspace** (§4) | full workbench, rooted at Home |
| **Spotlight** (new) | global hotkey (§6), tray → Quick Ask | Home workspace + opt-in system scope | **minimal floating surface** (§5) |

All three share the same agent loop, providers, skills, settings, and — per [55](55-pluggable-harness-adapters.md) — the same swappable harness. They differ only in **root scope** and **presentation**.

## 4. The Home workspace

A persistent, first-class workspace that is *not* a git project — the default "area for assistance on the local drive."

- **Location:** a user-chosen root, default `~/Spacebar` (created on first run if absent). Configurable in Settings and onboarding.
- **It is a real sandboxed workspace:** the two-layer path sandbox ([33](33-rust-path-enforcement.md)) applies with the Home root as the boundary, so all existing file tools work unchanged and safely.
- **`.sidebar/` lives here too:** Home gets its own session history, skills, prompts, tool-policy — same machinery as any project, so nothing special-cases it.
- **Opening the app with no project** boots into Home instead of the "Open a folder" Welcome gate. Welcome still lists recent projects and offers "Open Assistant (Home)".
- **Distinct from 53's full-system scope:** Home is a *bounded* default. Reaching outside Home (Desktop, Downloads, arbitrary paths) still requires 53's opt-in system-scope escalation and its stricter trust model (§11). This gives the "general local assistant" feel with a real sandbox by default.

## 5. The Spotlight surface

A compact, keyboard-first window — the minimal desktop assistant.

- Frameless, centered, ~640px wide, single input with results/answer below; `Esc` dismisses, does not quit (tray/process stays alive per [53](53-system-tray-desktop-assistant.md) §4).
- New Svelte entry point (`spotlight.html` / `SpotlightApp.svelte`), reusing `ChatPane`'s agent plumbing in a stripped presentation — **not** the full `WorkbenchShell`.
- First keystrokes route through the **action router** (§7): a leading token or picker chooses the use case (ask / shell / web / files), else defaults to chat.
- "Expand to full editor" promotes the current session into a Home-rooted workbench window.
- Streams answers inline; long/tool-heavy runs can be pushed to a background task with a completion notification ([53](53-system-tray-desktop-assistant.md) optional notifications).

## 6. Global quick-launch shortcut

- Uses `tauri-plugin-global-shortcut` ([53](53-system-tray-desktop-assistant.md) §3); rebindable via [37](37-shortcut-rebinding.md).
- **Default: `Cmd/Ctrl+Space`** (decided).
  > ⚠️ **Collision handling:** on macOS `Cmd+Space` is the system Spotlight hotkey and cannot be reliably captured while macOS still owns it. We ship `Cmd+Space` as the intended default and **detect the collision during onboarding** (registration fails / OS retains the binding), then surface a one-click fallback to `Option+Space` (primary fallback) or `Cmd+Shift+Space`, with a short note on disabling macOS Spotlight's binding for users who want the literal `Cmd+Space`.
- Registered at launch when the assistant/tray is enabled; unregistered when disabled. Conflicts surface in the shortcut-rebinding UI.

## 7. Use-case-organized actions

Instead of one undifferentiated prompt, the assistant exposes **action groups** so intent is explicit and the right tools/policy load per use case.

| Group | Intent | Tools loaded | Notes |
|-------|--------|--------------|-------|
| **Ask** (default) | Q&A, reasoning | none (or read-only) | pure chat |
| **Shell** | run a command | `run_shell` (+ approval) | history captured to memory (§9); dangerous-command patterns from [40](40-product-hardening-and-agent-ux.md) apply |
| **Web** | search + read the internet | `web_search` (§8) + `web_fetch` | requires web access on ([45](45-security-hardening-and-capability-expansion.md) §4.7 toggle) |
| **Files** | find/edit in Home (or scoped path) | file tools | sandboxed to Home unless escalated (§4, §11) |

Implementation: an `ActionGroup` registry (id, label, icon, tool allowlist, default policy, memory category). The Spotlight input parses a leading token (`>` shell, `?`/`web:` web, `/` files) or a group picker; the palette from [54](54-project-hub-notes-boards.md) §6 renders them. Each group maps to a memory category (§9), which is how "organize different use cases" is realized in storage, not just UI.

## 8. Web search tool

Today the only network tool is `web_fetch` (fetch one allowlisted URL). There is **no search**. Add a `web_search` tool.

- **Signature:** `web_search(query: string, count?: number) → [{ title, url, snippet }]`.
- **Execution:** Rust-side (`src-tauri/src/modules/web_search.rs`), so keys/endpoints never touch the webview and it composes with the existing `web_fetch` sandbox.
- **Provider:** pluggable backend (SearXNG/Brave/Bing/Tavily/etc.) configured in Settings with the user's own key or a self-hosted endpoint — consistent with the local-first, bring-your-own-key posture. No default cloud key baked in.
- **Gated by the web-access toggle** ([45](45-security-hardening-and-capability-expansion.md) §4.7) exactly like `web_fetch`; `isNetworkAgentTool()` must include it so the execution-layer block in `toolRunner.ts` covers it.
- Results feed the **Web** action group and are recorded to memory (§9) as search history.

## 9. Assistant memory

A **small, durable memory** so the assistant has continuity without a full project — "what we've edited or searched in the past."

- **Storage:** the SQLite layer from [54](54-project-hub-notes-boards.md) §8 (single DB, no new engine). Tables:
  - `assistant_activity(id, ts, category, summary, detail, workspace)` — category ∈ `edit | shell | web | ask`, one row per notable action (file edited, command run, search performed).
  - `assistant_memory(id, key, value, updated_at)` — tiny durable key/value facts the assistant chooses to remember (preferences, recurring paths).
- **Capture:** the built-in harness ([55](55-pluggable-harness-adapters.md)) already emits a `HarnessEvent` stream — a lightweight subscriber writes activity rows from `tool-result` events (edits, shell, search), so capture is uniform across harnesses and requires no loop changes.
- **Recall:** a compact recent-activity digest (last N per category) is injectable into the system prompt for Home/Spotlight sessions, and searchable from the palette ("what did I change yesterday?"). Bounded size (ring-buffer / retention window) — this is *small* by design, not a knowledge base.
- **Privacy:** local-only, in the Home `.sidebar/`; a Settings control to clear or disable it. Never leaves the machine.

## 10. Onboarding expansion

Extend the first-run wizard ([36](36-first-run-onboarding.md), currently theme → provider → project) to configure the assistant. Proposed step order:

1. **Theme** (existing).
2. **Chat position** — Left / Right ([56](56-configurable-panel-layout.md)). *(new)*
3. **Provider** (existing).
4. **Quick launcher** — enable the global assistant + pick/confirm the hotkey (with the macOS `Cmd+Space` collision check from §6), enable launch-at-login (off by default). *(new)*
5. **Home workspace** — confirm/choose the Home folder (default `~/Spacebar`). *(new)*
6. **Start** — open a project, or **Open Assistant (Home)**. *(was: project)*

Each new step is skippable with a sensible default; all choices are re-editable in Settings. Onboarding still runs once per install ([36](36-first-run-onboarding.md)).

## 11. Security & trust

- Home workspace = a normal sandboxed root; nothing new to trust for edits **inside** Home.
- Reaching **outside** Home (system scope) inherits [53](53-system-tray-desktop-assistant.md) §7 escalation and **must not ship before [45](45-security-hardening-and-capability-expansion.md) P0 trust-boundary items land** — same gate 53 already states.
- `web_search` + `web_fetch` remain behind the per-session web-access toggle; Spotlight surfaces the web-access globe like the status bar does.
- External harnesses ([55](55-pluggable-harness-adapters.md)) in Spotlight still show the external-trust badge.
- Assistant memory is local-only and clearable (§9).

## 12. Settings

New `settings.assistant` block:

```ts
assistant: {
  enabled: boolean;            // tray + global hotkey active
  hotkey: string;              // default per §6 decision
  launchAtLogin: boolean;      // default false
  homeRoot: string;            // default "~/Spacebar"
  spotlight: { width: number; dismissOnBlur: boolean };
  memory: { enabled: boolean; retentionDays: number };
  webSearch: { provider: string; endpoint?: string; apiKey?: string };
}
```

Plus `layout.chatSide` ([56](56-configurable-panel-layout.md)) and existing theme settings. Settings → new **Assistant** section; web-search provider under Tools.

## 13. Phased rollout

| Phase | Scope | Depends on |
|-------|-------|-----------|
| **1 — Home workspace** | 🔶 **Started 2026-09-07:** Welcome screen "Assistant (home)" button + `ensure_assistant_home` Rust command open a sandboxed `~/Spacebar`. Remaining: boot-into-Home when no project, Home-specific `.sidebar/` seeding | none (pure app) |
| **2 — Onboarding expansion** | Add chat-side + Home steps to the wizard | 56, Phase 1 |
| **3 — Global hotkey + Spotlight surface** | 53 tray/hotkey plumbing; minimal `SpotlightApp`; expand-to-editor | 53 §3–4 |
| **4 — Action groups + web_search** | `ActionGroup` registry; `web_search` tool + Settings | 54 §6 palette |
| **5 — Assistant memory** | SQLite activity/memory tables; capture via HarnessEvent; recall digest | 54 §8, 55 |
| **6 — System scope (optional)** | Reach outside Home | **45 P0 first**, 53 §6–7 |

## 14. Open questions

1. ~~**Hotkey default.**~~ **Resolved:** ship `Cmd+Space` with onboarding collision-check + `Option+Space` fallback (§6).
2. **Home root default:** `~/Spacebar`? `~/Documents/Spacebar`? Respect XDG on Linux?
3. Is the Spotlight surface a **separate window/entry point** or a special mode of the main window? (Separate is cleaner for lifecycle; heavier to build.)
4. Should **Ask** with no group load *read-only* file tools by default (so "summarize this folder" works) or truly no tools?
5. Memory recall: always-injected digest vs. explicit "remember/recall" — how much context budget do we spend by default?
6. Does the Home workspace get its **own harness selection** ([55](55-pluggable-harness-adapters.md)), or inherit the global default?

## 15. Files to change

**New**
- `src/spotlight.html`, `src/modules/spotlight/SpotlightApp.svelte` — Spotlight entry point
- `src/lib/assistant/actionGroups.ts` — action-group registry (§7)
- `src/lib/assistant/homeWorkspace.ts` — Home root resolution/creation
- `src/lib/assistant/memory.ts` — activity/memory read/write over SQLite
- `src-tauri/src/modules/web_search.rs` — `web_search` tool
- `src/modules/settings/AssistantSettings.svelte`

**Modified**
- `src-tauri/src/main.rs`, `src-tauri/tauri.conf.json`, `src-tauri/capabilities/` — global-shortcut/tray/autostart plugins ([53](53-system-tray-desktop-assistant.md) §3)
- onboarding wizard ([36](36-first-run-onboarding.md)) — new steps (§10)
- Welcome screen — "Open Assistant (Home)"; boot-into-Home path
- `src/lib/tools/toolDefinitions.ts`, `toolRunner.ts`, `src/lib/webAccess.ts` — register `web_search`; include in `isNetworkAgentTool()`
- settings store + schema — `settings.assistant`, `layout.chatSide`
- harness event subscriber ([55](55-pluggable-harness-adapters.md)) — memory capture (§9)
