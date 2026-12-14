# Phase 3 — Sessions Panel

## Before you start

Read `docs/specs/00-overview.md` (§2, §6.1, §8) and `docs/STATUS.md`.

## Goal

The primary-side-bar Sessions Panel showing every top-level session with collapsed and expanded
information, selection that other views can follow, reliable single vs double click, and the
per-session commands.

## Requirements

### 1. Contribution

- View container `sunbeam` in the activity bar (icon: codicon-based SVG) containing TreeView
  `sunbeam.sessions` ("Sessions").
- Welcome view (`viewsWelcome`) when empty: "No sessions yet" + [New Session] button.
- Remove/hide the phase-1 dev commands from the palette.

### 2. Tree content (`SessionsTreeProvider`)

- Roots: top-level sessions (not archived unless "Show Archived" is on). Order: manual since #98 (overview §6.1;
  was pinned first, then `requires_action`, `running`, then by last activity). (Grouping/filtering arrive in phase 7 — design
  the provider so a group layer can be inserted above sessions.)
- **Collapsed row** per overview §6.1: state icon from the §6.4 table, incl. "unseen result" and stop-reason
  variants (use `aggregateState` so a parent shows a child's
  `requires_action`), label = title fallback chain, description = `<harness> · <Model> (<Effort>)` (#98; omit parts
  that are unknown), tooltip = `MarkdownString` with all collapsed + expanded fields.
- **Expanded children** (superseded by #203: the field rows moved to the Session Info Panel's Environment and
  Settings sections, spec 04 §2, and the Sessions panel no longer has a Config node) in this order (#36):
  Working Directory, Model, Mode, Context,
  Other Settings (only if any). #98: no Thought Level row (the effort is part of the Model row), and the first
  four rows show an icon and their value instead of their name. Rows for categories the agent doesn't expose
  are omitted. There is no Session ID row (Copy Session ID stays in the session context menu and the ID in the
  tooltip). Model Config and Speed have no row of their own for now; they are listed under Other Settings. Each
  child has a distinct `contextValue` (e.g. `sunbeam.field.model`).
- Context (was "Usage") formatting: `used/size` in k/M with percentage; cost formatted with `Intl.NumberFormat`
  using the reported currency (non-ISO units like `credits` shown as `<amount> credits`).
- `resourceUri` on the Working Directory row so it gets a folder icon (replaced by a `folder` codicon, #100).
- Use stable `TreeItem.id`s so expansion state survives refreshes; refresh only changed elements.

### 3. Click routing (`ClickRouter`)

- Every session row's `TreeItem.command` = `sunbeam.internal.click(sessionId)`.
- Selection (`onDidChangeSelection`) sets the "current session" in a shared `SelectionService`
  (used by the info panel in phase 4) and, if that session's chat tab already exists, reveals it with
  `preserveFocus: true`. Never create a tab on selection.
- Double click = two clicks on the same id within `sunbeam.doubleClickMs` (default 400 ms) →
  `sunbeam.openChat(sessionId)` (phase 6 implements; for now a placeholder that logs).
- #98: every click opens or reveals the chat with `preserveFocus: true`; a double click opens it focused.
- Keyboard: Enter on a focused session = open chat (keybinding with `when: focusedView == sunbeam.sessions`).

### 4. Field interactions

Since #203 these rows live in Session Info (Environment: Working Directory and additional directories; Settings:
the rest); the interactions below are unchanged, and their menus target `view == sunbeam.info`.

- Working Directory row: context menu Reveal in Explorer (`revealInExplorer`), Open in New Window
  (`vscode.openFolder` with `forceNewWindow`), Copy Path.
- Model/Mode rows: click → QuickPick of options (grouped selects
  shown with separators; booleans as On/Off) → `setConfig`. Show progress; on error, toast + log.
- Model row (#36): when the current value is a `default` choice whose description is a short name (Claude
  Agent puts the resolved model there, e.g. "Opus 5.5"), the row and the collapsed description show that
  name; the tooltip adds the choice's own label. Otherwise the choice's label.
- Other Settings: children per option (Model Config, Speed, then `other` options) with the same QuickPick
  behavior.

### 5. Session context menu & commands

Register commands (with icons, `when` clauses by `viewItem` context values):
Open Chat, Rename (client-side `titleOverride`; empty restores agent title),
Archive/Unarchive, Cancel Turn (`session/cancel`, only when running/requires_action), Close Session
(`session/close`, then process kill; confirm if running), Delete Session (only if agent supports
delete; confirm, irreversible), Copy Session ID, Reveal Working Directory, Open Protocol Log.
Archive just sets a record flag in this phase (full management in phase 7). Pin/Unpin was removed (#102).

### 6. View title actions

New Session (phase 7 implements full flow — for now: pick harness → pick workspace folder → create),
Refresh, Show/Hide Archived toggle (two commands swapped by context key), Collapse All.

## Out of scope

Info panel, git, chat UI, grouping/filtering, badges, notifications.

## Acceptance criteria

- Integration tests (mock agent): rows reflect title/harness/model updates live; expanded rows
  appear only for exposed categories; changing Model via the QuickPick sends
  `session/set_config_option` with the right id/value and the row updates from the response;
  usage formatting incl. unknown cost; aggregate state shows a child's `requires_action` on the parent.
- Unit test for `ClickRouter` single vs double click timing (fake timers).
- Selecting a session with an open (placeholder) chat reveals it; selecting one without does nothing.
