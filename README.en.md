<p align="center">
  <img src="assets/branding/dsh-banner-en.webp" alt="DSH Archive Manager" width="100%">
</p>

<div align="center">

  # DSH Archive Manager

  **Safely manage archived sessions in DeepSeek Harness**

  [简体中文](README.zh-CN.md) · [English](README.en.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md) · [Русский](README.ru.md) · [Português](README.pt.md)

  [Changelog](CHANGELOG.md) · [Apache-2.0](LICENSE)

  [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
  [![npm package](https://img.shields.io/npm/v/%40michengai%2Fdsh-archive-manager.svg?label=npm%20package)](https://www.npmjs.com/package/@michengai/dsh-archive-manager)
  [![npm downloads](https://img.shields.io/npm/dt/%40michengai%2Fdsh-archive-manager.svg?label=npm%20downloads)](https://www.npmjs.com/package/@michengai/dsh-archive-manager)
  [![DSH Web Plugin](https://img.shields.io/badge/DSH%20Web-Plugin-0f766e.svg)](https://github.com/MichengAI/dsh-archive-manager)
  [![DSH supported through 0.4.0-rc.2](https://img.shields.io/badge/DSH-up%20to%200.4.0--rc.2-2563eb.svg)](#installation)
</div>

> DSH Archive Manager is a community-maintained DeepSeek Harness (DSH) plugin, not an official DeepSeek AI product.

This document describes **1.12.5**. See [Changelog](CHANGELOG.md) for published releases.

## Overview

Put inactive conversations away and find them again when needed, keeping everyday task lists tidy.

- **Dual entry points & wide workspace view**: Manage sessions from **Settings → Archived sessions**, or enable the primary sidebar icon to open a full centered panel in the main workspace.
- **Archive & restore**: Archive individual chats, all chats in a workspace, or cross-project batches, and restore or restore-and-open sessions seamlessly.
- **Full-text search & quick preview**: Search across conversation titles and message history together, combine project, favorites, and date-range filters with flexible sorting, and preview context in Markdown or highlighted source text without restoring.
- **Favorites & idle cleanup**: Star important conversations and filter with **Favorites only**; preview and archive idle chats by day threshold while automatically protecting running tasks, pending interactions, and starred chats, with instant batch undo.
- **Natural language & scheduled archiving**: Provides 4 built-in agent tools for normal chats and scheduled tasks with per-workspace idle thresholds, batch history, a 24-hour restore cooldown, and native DSH permission checks (without modifying the automation plugin).
- **Sidebar actions & cross-workspace move**: Right-click workspace or session rows in the sidebar to favorite, archive, move standard sessions between workspaces, or copy/open workspace folders.
- **Orphan session cleanup & permanent deletion**: Delete associated subagents and side chats along with their parent session, detect and clean up leftover subagents or side chats whose parent sessions were deleted externally, and permanently purge unwanted sessions and logs after confirmation.
- **Multilingual & reverse proxy ready**: Supports all 8 built-in DeepSeek Harness languages, follows light/dark themes, and works behind path-prefixed reverse proxies.

## Screenshots

### 1. Archive Management Panel

Search, favorite, preview, restore, and clean up in **Settings → Archived sessions → Archived**:

![Archived: shared search filters, favorites, and compact rows](assets/screenshots/archived-sessions.webp)

Switch to **Unarchived** for idle cleanup previews and project-level batch archiving:

![Unarchived: smart idle cleanup and project archiving](assets/screenshots/unarchived-sessions.webp)

### 2. Main Workspace Panel (Direct Sidebar Entry)

With the sidebar entry enabled, click the icon in the left navigation bar to open the full workspace view:

![Main Workspace Panel: dedicated sidebar entry centered view](assets/screenshots/main-view-panel.webp)

### 3. Sidebar Context & Move Menus

Right-click any workspace or session row in the sidebar for quick actions and cross-workspace session moving:

| Workspace Actions (Copy/Open Folder) | Move Session Across Workspaces |
| :---: | :---: |
| <img src="assets/screenshots/workspace-context-menu.webp" alt="Workspace Actions Menu" width="100%"> | <img src="assets/screenshots/session-move-menu.webp" alt="Move Session Menu" width="100%"> |

## Installation

A working DeepSeek Harness environment is required. Examples below use the `web` profile; adjust to your environment.

- **Host compatibility**: DeepSeek Harness `0.2.x`–`0.4.x` series (`>=0.2.2-rc.1 <0.5.0-0`), verified across milestone versions `0.2.2-rc.1`, `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-rc.1`, `0.4.0-rc.2`, `0.4.1-alpha.1`, and `0.4.1-alpha.2`.
- Hosts prior to `0.2.2-rc.1` are no longer supported, and `0.5.0` breaking releases are blocked by the version gate. Users on hosts `0.2.0-rc.1` through `0.2.1-rc.5` should stay on `1.3.7`; users on `0.1.x` hosts should install `1.0.20`.
- **Reverse proxy support**: Works behind path-prefixed reverse proxies (e.g. `/app/dsh/`).

### Ask an agent to install it (recommended)

Send this prompt to an agent with terminal access:

```text
Please install the latest @michengai/dsh-archive-manager into my DSH web profile using the official npm registry, verify activation, and explain how to reload.
```

### Install manually & update

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

dsh plugin --profile web add @michengai/dsh-archive-manager@latest --registry=https://registry.npmjs.org/
```

Restart DSH Web and hard-refresh your browser (`Ctrl+Shift+R`), then open **Settings → Archived sessions**. Re-run the install command to update.

## Plugin Configuration

Open **Sidebar → Plugins → `Archive Manager`** to configure:

- **Entry placement (`entryLocation`)**
  - **Both (`both`)**: Show the navigation icon in the left sidebar and keep **Settings → Archived sessions**.
  - **Sidebar only (`sidebar`)**: Show the icon in the left sidebar and hide the entry in Settings.
  - **Settings only (`settings`)** (Default): Keep the entry only under **Settings → Archived sessions**.
- **Sidebar favorite star (`sidebarFavoriteStar`)**
  - **Show all (`all`)** (Default): Show stars on sidebar session rows on hover and when favorited.
  - **Favorites only (`favorites`)**: Always show stars only on favorited sessions; hide hover stars on unstarred rows.
  - **Hide all (`none`)**: Hide favorite stars on sidebar rows (you can still favorite via the context menu and filter with **Favorites only**).
- **Enable archive chat tools (`archiveToolsEnabled`)** (Default: enabled): Controls whether `archive_list`, `archive_sessions`, `archive_history`, and `archive_restore` are mounted in chats. Turn off to unload them immediately and save context without affecting manual panel actions.

## Usage Guide

| Action | How to do it |
| --- | --- |
| **Archive sessions** | Choose **Archive session** from a sidebar session menu, or select sessions on **Unarchived** for batch archiving |
| **Archive all project chats** | Choose **Archive all conversations** in the sidebar workspace menu, or use the **…** menu on a project group in **Unarchived** (ignores search filters) |
| **Archive workspace** | Choose **Archive workspace** in the sidebar workspace menu to hide it from the sidebar without deleting host records or altering session ownership/archive states; re-adding the folder or opening an unarchived session restores it automatically |
| **Workspaces tab & history recovery** | Under **Settings → Archived sessions → Workspaces**, restore archived workspaces, reattach unlinked historical sessions to existing workspaces, or recreate workspaces and recover history from directories that still exist on disk |
| **Search & filter** | Search matches both titles and message bodies; combine **Favorites only**, sort order, project filter, and date range (calendar popover supports presets and keyboard navigation) |
| **Quick preview** | Click a match snippet or **More → Quick preview** to inspect context with highlights without restoring |
| **View or restore chats** | Click a title to read and continue chatting while keeping it archived; click restore or **More → Restore and open** to unarchive |
| **Favorite chats** | Click the star on any row or use the sidebar context menu, then filter with **Favorites only** in the view menu |
| **Clean up idle chats** | On **Unarchived**, set idle days (1–36,500), preview candidates, and confirm; use **Undo this archive** before closing or refreshing the page |
| **Chat & scheduled archiving** | Use `archive_list`, `archive_sessions`, `archive_history`, and `archive_restore` from chat or scheduled tasks for per-workspace preview, archiving, and recovery |
| **Move across workspaces** | Right-click a standard session in the sidebar and choose **Move to workspace** |
| **Clean up orphan sessions** | When leftover subagents or side chats from externally deleted parent sessions are detected, click clean up in the organizer area to reclaim disk space |
| **Rebuild missing list cache** | When sessions lack official list cache entries, click **Rebuild list cache** in the organizer area to read logs read-only and restore titles |
| **Permanent delete** | Select sessions and click **Delete** (or use the sidebar context menu) to permanently purge logs and caches after confirmation |
| **Copy session ID** | Choose **Copy session ID** from the **More** menu |

### Natural language & scheduled archiving

The plugin provides 4 built-in tools for standard chats and scheduled task main sessions (no built-in silent scheduler, and no changes required in the automation plugin):

- **`archive_list`**: Read-only query for visible workspaces (`state: "workspaces"`), session lists (`unarchived` / `archived`), or idle candidates (`idle`, returning a temporary `planId` valid for 5 minutes with no writes).
- **`archive_sessions`**: Safely archives sessions from a preview `planId`. If stopped early due to a protection read failure (`partial`/`notStarted`), replaying the same `planId` only returns the original batch result; call `archive_list(state="idle")` again to get a new `planId`.
- **`archive_history`**: Inspects archive/restore batches created by chat or scheduled tasks, including source and restorable session IDs.
- **`archive_restore`**: Previews (`mode: "preview"`) and executes (`mode: "execute"`) recovery by batch or session. Restored sessions enter a **24-hour cooldown** so they are not immediately re-archived.

**Permissions & safety guards**:

- `read-only`: Query and preview only; writes are denied.
- `workspace-write`: Restricted to the caller session's own workspace and requires native approval before writing (unattended denials make no changes).
- `Full access` (`danger-full-access`): Allows explicitly targeting any visible workspace and executes directly for scheduled tasks granted `Full access`.
- **Protected automatically**: Favorited, pinned, open, running, awaiting-interaction, active-subagent, cooling-down, external IM, and automation sessions are skipped. Active work is never force-stopped, conversations are never permanently deleted, and sessions whose recent activity cannot be confirmed are conservatively skipped.

**Scheduled task example** (create a task in the automation plugin with `Full access`; disable the task to pause it):

```text
First call archive_list(state="workspaces") to confirm workspace IDs, then preview and archive idle sessions with days=7 for workspace A and days=30 for workspace B, skip all other workspaces, and summarize the results and batch IDs.
```

### Notes

- **Favorites & idle protection**: Favorites are stored by the host and persist across archiving and restoring. Idle cleanup automatically excludes favorites, the open session, running sessions, and pending interactions; starred chats can still be archived manually. There is no built-in silent background scheduler; for scheduled archiving, call the tools above via natural language in the DSH automation plugin.
- **Search scope**: Full-text search covers user and assistant messages and excludes tool outputs, attachments, reasoning, and system messages. There is no persistent full-text index, so narrowing by project, date, or favorites helps on large histories.
- **Content fallback for the host sidebar search**: The built-in sidebar search uses whole-token phrase matching without CJK segmentation or infix matching, so queries such as `侧边栏` or `side` can miss `自带的侧边栏` or `sidebar`. While enabled, this plugin supplements incomplete or disabled official sidebar search results with literal substring matches across up to the 200 most recently active unarchived standard sessions (excluding blank, subagent, and side sessions) within a short response time limit—older histories beyond that window or time limit are not scanned; it preserves the narrow-your-search indicator when results exceed the page limit and falls back silently to official results on failure.
- **Batch actions & undo**: Batch archive, restore, and delete continue past individual failures and let you retry failed items only. **Undo this archive** is available only while the current management page remains open. Permanent deletion cannot be undone.

## FAQ

### Why is the entry missing after installation?

Restart DSH Web and hard-refresh the browser (`Ctrl+Shift+R`), and confirm you installed into the active profile. If it still does not appear, run the command below to verify `ui-workspace-archive-manager` is present and that your profile's `cordis.patch.yml` is not disabling `workspace`, `session-projection-cache`, or `ui-workspace`:

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

dsh --profile web --dump-config
```

### How is archiving different from permanent deletion?

Archiving tucks a conversation away so you can restore it anytime. **Permanent deletion cannot be undone** and erases the session's logs, cache entries, and attachments (your project working directory is never deleted). Confirmation is always required.

### Can I use it with Codex UI or other archive plugins?

Yes. It works alongside [Codex UI](https://github.com/MichengAI/dsh-codex-ui), and if other archive plugins are installed, each registers its own Settings entry independently.

For other issues, please open an [issue](https://github.com/MichengAI/dsh-archive-manager/issues) with your DSH and plugin versions, reproduction steps, and error details.

## Install from source

<details>
<summary>Expand for development or testing unreleased changes</summary>

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

git clone https://github.com/MichengAI/dsh-archive-manager.git
Set-Location .\dsh-archive-manager
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile web add .
```

Restart DSH Web and hard-refresh the browser afterward. After editing [src](src), run `pnpm build` before committing (checks: `pnpm typecheck`, `pnpm test`, `pnpm verify`).

</details>

## DSH product ecosystem

For a desktop workbench, download [DSH Codex Desktop](https://github.com/MichengAI/dsh-codex-desktop/releases). Existing [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) installations can add plugins as needed by following each project's README. Below are 11 first-party plugins; consult the corresponding desktop release notes and bundled catalog for what that version includes.

| Plugin | What you can do |
| --- | --- |
| [Codex UI](https://github.com/MichengAI/dsh-codex-ui) | Organize projects and conversations, search tasks, and navigate chat turns |
| [Agency Agents](https://github.com/MichengAI/dsh-agency-agents) | Choose and summon specialists for your task |
| [Skills Manager](https://github.com/MichengAI/dsh-skills-manager) | Find, enable, create, and import local skills |
| [Archive Manager](https://github.com/MichengAI/dsh-archive-manager) | Search, restore, or clean up archived conversations |
| [IM Connect](https://github.com/MichengAI/dsh-im-connect) | Send tasks and receive replies through messaging platforms |
| [Automation](https://github.com/MichengAI/dsh-automation) | Schedule tasks and review each run |
| [BTW](https://github.com/MichengAI/dsh-btw) | Ask side questions without interrupting the main task |
| [Simplify](https://github.com/MichengAI/dsh-simplify) | Use `/simplify` to improve code within your Git changes |
| [PUA](https://github.com/MichengAI/dsh-pua) | Guide the Agent to try new approaches after failures, investigate causes, and verify results before completion |
| [Code Review](https://github.com/MichengAI/dsh-code-review) | Use `/review` to request an independent Agent code review and receive the report in the current conversation |
| [Codex Pet](https://github.com/MichengAI/dsh-codex-pet) | View conversation notifications and respond to tool approvals and questions through a desktop pet |


## License

Licensed under [Apache License 2.0](LICENSE).
