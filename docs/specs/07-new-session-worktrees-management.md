# Phase 7 — New Session flow, worktrees, session management, attention signals

## Before you start

Read `docs/specs/00-overview.md` (§2 D9, §6.1, §7, §8) and `docs/STATUS.md`.

## Goal

A complete New Session flow with an optional new git worktree, worktree cleanup, archive/group/
filter in the Sessions Panel (Pin removed, #102), and attention signals (badge, status bar, notifications).

## Requirements

### 1. New Session flow (`sunbeam.newSession`)

A **form in an editor-area webview tab** (#32), with all options on one page and Save as Start Option… / Cancel /
Create. It
replaced the original multi-step QuickPick, by user decision (2026-12-08): more options will be added,
and a form shows them all at once. This is the one exception to "webviews only for the chat view". Fields:

1. Harness (last used first; shows launch problems). #237: the form opens with the default preset's harness
   (`sunbeam.defaultPreset`, Manage Presets) when it is offered, ahead of the last used one; a prefill still wins.
2. Start options (#28), only for harnesses with presets: Defaults or a preset, with its summary. #237: the default
   preset's preset when the form opens with it, else (and whenever a harness is chosen) the harness's default preset
   (`sunbeam.harnessDefaultPresets`); a designated preset that is gone falls back to the harness defaults.
2a. Settings (#212): **Model**, **Effort** (`thought_level`), **Mode**, then speed, model config and other
   options (select and boolean), from the harness probe (overview §8). Effort and Mode follow the chosen model.
   Choosing a preset fills them in from it (else the harness defaults, else the agent's own value); the user can
   change any of them. Values that differ from the agent's own, or that the defaults or preset set, start the
   session (model first); this list replaces the defaults' and preset's config options (their `_meta` and startup
   commands stay): values the chosen model does not offer (an effort for a model without one) are left out, and
   options the probe never saw are passed on as configured. A legacy mode is set after creation, never as the
   presets' `mode`. Without probe data the fields are hidden and a note says the settings are loading, or
   unavailable with **Retry**; cached data shows with a note when the latest check failed. "New session from this
   one" starts with the replaced session's settings (the ones it started with, overlaid with its live values).
2b. Remote Control (#222), only for harnesses with a `remoteControlCommand` (built in: Claude Agent,
   `/remote-control`; settings can add or clear one): a checkbox, ticked when the defaults or the chosen preset run
   the command, else clear; choosing a harness or preset sets it again. Ticked where the defaults and preset do
   not run it, the command is added after their commands and runs again after every reconnect; where they do, their
   command stays as it is (place, argument, reconnect behavior). Cleared, every form of the command is left out. The
   choice is kept on the record (`startRemoteControl`). It replaced the built-in "Remote Control" preset; sessions
   started with that preset keep Remote Control unless a preset of that id exists now (Claude Agent sessions only; no
   other harness had it). A saved start option cannot
   turn off a command the harness defaults run: the hint says so, saving with the box cleared warns (also when the
   start option was already saved), and the form keeps the box cleared for the session it is creating.
3. Folder: workspace folders, recent session cwds, a typed path, or "Browse…".
4. Isolation (only if the folder is in a git repo):
   - **Current branch** — work in the folder as is.
   - **New worktree** — inputs: branch name (default `agent/<harness>-<yyyyMMdd-HHmm>`), source branch
     (default current branch), location (setting `sunbeam.worktrees.location`). Create with
     `git worktree add -b <branch> <path> <source>` (via the Git API if it supports worktrees, else
     the git CLI found by the Git extension). Open the worktree repo in SCM.
5. Title (#34): prefilled with the last part of the session's working directory (the new worktree's
   folder, else the chosen folder), following it until the user edits the field; cleared = the default
   again. Stored as `titleOverride` with `fixedTitle`: the agent's `session_info_update.title` never
   replaces it, and a later rename to empty falls back to the folder name, not the agent's title.
6. Optional initial prompt (multi-line; empty = just create).

**Save as Start Option…** (#222, bottom left; disabled with the reason as tooltip while the harness has no probe
data): saves the settings as a start preset of the harness in user settings (`sunbeam.harnesses[].presets`, as the
MCP `set_start_preset` does; refused when the workspace sets its own harness list or defines the harness). It saves
every shown setting pinned (model first, also values equal to the agent's own), the Remote Control checkbox as the
command re-run on reconnect, and the base preset's `_meta` and other startup commands. When the form started from
one of the user's own presets, a QuickPick offers **Update "*label*"** or **Save as New…**; a new one is named in an
input box (id derived from the name); an existing name asks before replacing. The form then chooses the saved preset.
The confirmation offers **Manage Presets** (#237), where presets are edited, deleted and designated.

Fields validate live (branch name syntax, branch already exists, location already exists, folder is a
directory); the host validates again on Create and shows errors at the field. Escape or Cancel closes
the tab without creating anything. Only one New Session form is open at a time (a second command
reveals it).

Then: launch harness with cwd = folder or worktree, `session/new`, record `baseRef` (= source branch
for new worktrees), `startCommit`, `createdWorktree`, select the session, open its chat, send the
initial prompt if given.

### 1a. New session from a closed one (#33)

Context menu on a top-level session that is not connected (closed, disconnected, crashed or archived):
**New Session from This One…**. It opens the form prefilled with the old session's harness, start
preset and Remote Control checkbox, folder (its cwd) and isolation "current checkout", and says that
the old session will be archived. On Create:

- The new session starts first. If that fails, the old session is left as it was.
- The old session is archived (transcript kept, reachable through Show Archived). Worktree cleanup is
  not offered for it.
- The new session inherits the old one's custom group. Its title comes from the form, which is
  prefilled with the old session's current title (#34).
- If the folder is unchanged and no new worktree is created, it also inherits `baseRef` and
  `startCommit`, and takes over the worktree the extension created: `createdWorktree`, `createdBranch`
  and `worktreeRepo` move from the old record to the new one.

### 2. Worktree cleanup (`sunbeam.cleanupWorktrees`)

- Lists worktrees **created by this extension** (from records), with: branch, path, owning session
  state (closed/archived/active), uncommitted change count, ahead/behind vs base.
- Multi-select QuickPick; default selection = worktrees whose session is closed or archived AND
  that have no uncommitted changes.
- Confirm dialog listing what will be removed (irreversible): `git worktree remove` (no `--force`
  unless the user ticks "Include worktrees with uncommitted changes" in a second explicit confirm),
  optional "Also delete branch" (only if merged into base, else skip with a note). Never touch
  worktrees not created by us.
- Offer cleanup when archiving a session that owns a clean worktree ("Remove its worktree too?"), and when deleting
  one: asked first, but the agent deletes the session before the worktree is removed (its `session/delete` needs the
  live connection; #236).

### 3. Session management in the Sessions Panel

- ~~**Pin/Unpin**~~: removed (#102); the Sessions panel order is manual since #98.
- **Archive/Unarchive**: archive closes the session's connection (after confirm if running) and
  hides it unless "Show Archived" is on; archived rows are dimmed (description "archived").
- **Group By** (view title submenu, persisted): None (default), Workspace Folder, Harness, State,
  Custom Group. Group nodes are collapsible with counts; custom groups set via "Move to Group…"
  (QuickPick with create-new).
- **Filter** (view title submenu, persisted, shown in view `description` when active): State
  (multi), Harness (multi), "Needs attention only". Plus a text filter command (`sunbeam.filter.text`,
  matches title/cwd/branch) using an InputBox; clear via title action.
- Bulk: "Archive All Idle", "Close All" (confirm).

### 4. Attention signals

- **Badge** on `sunbeam.sessions` view: number of sessions/subagents in `requires_action`
  (tooltip lists them). Cleared to undefined at 0.
- **Status bar item** (left): `$(hubot) 3 running · 1 needs you`; hidden when no sessions; click →
  if any `requires_action`, open that session's chat scrolled to the pending card; else focus the
  Sessions view. Background color `statusBarItem.warningBackground` while anything needs action.
- **Notifications** on transition into `requires_action` (session or subagent) and on turn
  completion of a session whose chat isn't visible (completion notices off by default:
  `sunbeam.notifications.onTurnEnd`). Policy `sunbeam.notifications`:
  `always | whenUnfocused | never` (default `whenUnfocused` = window not focused OR the session's chat
  not visible). Message: "\<title> needs your input: \<tool title>" with buttons Open / Dismiss.
  Coalesce bursts (max one per session per 10 s).
- **Window title / tab**: when a chat tab's session needs action, prefix its tab title with "● ".

## Out of scope

Reconnect (phase 8).

## Acceptance criteria

- Integration tests on a temp repo: New Session with "New worktree" creates the worktree and branch,
  records baseRef = source branch, session cwd = worktree, merge-base equals source tip; cleanup
  defaults/selection rules; refusal to remove dirty worktrees without the second confirm; never lists
  foreign worktrees.
- Grouping/filter/archive persist across reload and render correctly.
- Badge count, status bar text and notification policy covered with fake window focus state.
