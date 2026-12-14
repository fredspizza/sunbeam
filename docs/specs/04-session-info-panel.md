# Phase 4 — Session Info Panel (branch, plan, modified files, subagents, drill-in)

## Before you start

Read `docs/specs/00-overview.md` (§6.2, §3.5, §3.6) and `docs/STATUS.md`.

## Goal

A Session Info Panel in the secondary side bar that shows the selected session's branch, plans,
modified files and subagents, with drill-in to subagents that have their own worktree and a Back
action. Link targets are wired to `LinkService` stubs; phase 5 implements the real Git/diff actions.

## Requirements

### 1. Placement

- TreeView `sunbeam.info` ("Session Info"). Contribute it to the **secondary side bar** if the
  targeted `engines.vscode` supports a secondary-side-bar view container contribution; otherwise
  contribute a second container and on first activation offer (once) to move it with the built-in
  "Move View" command, plus a command `sunbeam.moveInfoToSecondarySideBar`. Verify which works
  on the chosen engine version and record it in `docs/STATUS.md`.
- Welcome content when nothing is selected: "Select a session".

### 2. Root sections for the focused node (session or drilled subagent)

1. **Environment** (#203; was **Branch**) — shown whenever the focused node has a working directory (a subagent's
   is inherited). Rows, ids `<nodeId>/environment/<key>`:
   - Branch row `⎇ <branch>` with description `base: <baseRef>`; `contextValue` `sunbeam.info.branch`. If detached
     HEAD: show short SHA. Omitted when the folder is missing or not in a git repository.
     (Branch/base come from `GitService` — stub returns values from the record in this phase.)
   - Working Directory row: `folder` codicon + path; `contextValue` `sunbeam.info.directory.cwd` (Reveal in
     Explorer, Open in New Window, Copy Path: the `sunbeam.*WorkingDirectory` commands).
   - One row per additional directory: `folder` + path, description `additional`; `contextValue`
     `sunbeam.info.directory.additional` (`sunbeam.info.revealDirectory`, `openDirectoryInNewWindow`,
     `copyDirectoryPath`).
   - A missing folder: `warning` icon, description `not found` on its own row (replaces the "Working directory not
     found" row that used to sit above the sections).
   Section `contextValue` `sunbeam.info.section.environment`, or `sunbeam.info.section.environment branch` when it
   has a branch row (the branch review actions need one).
1a. **Settings** (#203; was the Sessions panel's Config node, spec 03 §2/§4) — Model, Mode, one row per further option
   (Model Config, Speed, `other`), then Agent Instructions (#218: no Other Settings row), built by `fieldRows` without
   the working directory and Context (which is under Environment, #216); ids `<nodeId>/settings/<key>`,
   `<nodeId>/settings/other/<optionId>` and `<nodeId>/settings/instructions`. Starts expanded; omitted when the agent
   reports no settings. Read-only (description `read-only`, `sunbeam.readOnlyField.*` context values, no click) for
   subagents (#103), delegate (#29) and temporary (#134) sessions. Change… and Change Effort… menus target
   `view == sunbeam.info`.
2. **Plan** — the current plans (#43, #49): the plan document (Markdown) and the checklist (`items`, from
   TodoWrite / the Task tools) the agent sent or changed last, live. A new plan replaces only the plan of its
   kind, so both show together. A `/clear` prompt and any reconnect empty the section; replayed or cached
   history never sets it (the chat still shows those plans). A checklist whose entries were all completed and that
   then gets new entries in the same plan shows only the new entries (#58: Claude Agent keeps finished tasks in its
   one checklist). One plan: its rows directly under "Plan";
   several (proposed plan, plan document, checklist, in that order): one child each, labeled "Proposed plan",
   the Markdown first line, or "Checklist" (with "n/m done" in the description). Steps come only from ACP: the
   checklist lists its entries, one row each: icon by status, `priority` in description, full content in the
   tooltip. Steps are never parsed from a Markdown plan (they would not update). A Markdown plan has the single row
   "Plan document" → `LinkService.openPlan`. Hide empty plans; show "No plan" placeholder only when the agent
   has sent a plan in this conversation.
   **Proposed plan** (#31): while the turn is active and a `switch_mode` tool call whose `rawInput.plan` is
   non-empty text has not finished (Claude Agent's ExitPlanMode "Approve Plan"), show its plan first as a
   markdown plan row "Proposed plan" (`question` icon, "awaiting approval"). It opens like a markdown plan.
   It goes away when the tool call finishes: approved, the agent publishes the plan itself; rejected, it
   fails.
3. **Subagents** — direct children of the focused node as a nested tree (grandchildren under their
   parent row). Row: state icon per overview §6.4 (no state → `ellipsis` + description "—"), label = title or
   short id, description = role (truncated `description`), tooltip with id/cwd/state/stopReason/error.
   Rows with `isWorktree` show a `$(git-branch)` badge in the description and `contextValue`
   `sunbeam.info.subagent.worktree`; others `sunbeam.info.subagent`.
4. **Modified Files** — the agent's changes in the current session run (emptied by a `/clear` prompt and
   by any reconnect; replayed or cached history adds nothing). Rows with `resourceUri` (theme file icons),
   label = relative path to the focused node's cwd (absolute if outside), description = edit count, status
   letter as Source Control shows it (none when clean), `contextValue`
   `sunbeam.info.file`. Click → `LinkService.openFileDiff(node, path)`. Section title row has an
   inline toggle "Agent changes ⇄ All branch changes" (git list provided in phase 5).
5. **Review actions** (#82): the Environment section title (when it has a branch row, #203) has an inline **Review
   Branch Changes vs Base** (`sunbeam.review.branch`, `$(code-review)`); the Environment section and branch row menus
   offer it and **Review Commit…**
   (`sunbeam.review.commit`). The Modified Files title has an inline **Review Uncommitted Changes**
   (`sunbeam.review.uncommitted`) and both in its menu. They review the root session (a drilled subagent's
   session). Behavior: spec 06 → Code review.

### 3. Click behavior in this panel (reuse `ClickRouter`)

- Subagent with own worktree: single click → **drill in**; double click → open its chat.
- Subagent without worktree: single click → select/highlight only; double click → open chat.
- Context menu on subagents: Open Chat, Cancel (only if `canCancel`; sends `session/cancel` with
  the child id), Copy Session ID, and for worktree subagents "Focus Info" (same as drill-in).

### 4. Drill-in navigation

- A drill stack in `SelectionService`: `[rootSessionId, childId, grandchildId…]`.
- Drill-in pushes; view `description` shows breadcrumb `Parent › Child` (titles, truncated);
  view `title` stays "Session Info".
- View title action **Back** (`$(arrow-left)`) visible when context key `sunbeam.info.drilled`
  is true; pops one level. Also "Back to Session" (`$(home)`) to pop all.
- Selecting another session in the Sessions Panel resets the stack. If a drilled subagent disappears
  or the session closes, pop to the nearest existing ancestor.
- Drilled-in view uses the subagent's own cwd/branch/plans/files/children.
- Chat tab of a drilled subagent is revealed (not created) when drilling in, mirroring the Sessions
  Panel "follow selection" rule.

### 5. Live updates

- Subscribe to store events for the focused node and its descendants only; debounce; keep expansion
  state via stable ids (`<nodeId>/<section>/<key>`).
- Running plan entry uses `loading~spin`.

## Out of scope

Real git data and diff/graph opening (phase 5), chat (phase 6).

## Acceptance criteria

- Integration tests with mock scenario: two plans (items + markdown) render and update; removal
  hides one; modified files appear from diff content and from `edit` tool call locations; nested
  subagents render with states, including "no state"; drilling into a worktree subagent re-roots the
  panel and shows Back; Back restores parent; selecting a different session resets; subagent removal
  while drilled pops correctly; Cancel only offered when allowed and sends the child id.
