# Sunbeam (VS Code extension) — Product & Technical Specification

> Name: **Sunbeam** — repo and extension package name `sunbeam`, display name
> "Sunbeam", command/setting/view ID prefix `sunbeam`.
> This file is the single source of truth. Every phase prompt (`01-…` to `08-…`) assumes the
> coding agent has read this file first. If a phase prompt and this file disagree, this file wins
> unless the phase prompt says it is deliberately overriding it.

---

## 1. Purpose

A VS Code extension for running and supervising **several AI coding sessions at once**, across
different harnesses (Claude Agent, Codex, Antigravity first), using the
**Agent Client Protocol (ACP)** as the only integration surface with the agents.

Its differentiator is not the chat. Existing ACP extensions are chat-first. This extension is
**supervision-first**: a sessions dashboard plus a per-session info panel, and **every item links
into VS Code's own views** (Git graph, diff editor, multi-diff editor, Explorer, Source Control)
instead of re-implementing them. Reuse built-in VS Code functionality wherever it exists.

## 2. Key decisions (already made — do not revisit without asking)

| # | Decision |
| --- | ---------- |
| D1 | The extension **launches agents itself** as an ACP client (agents are subprocesses over stdio) and provides a chat view per session. It cannot observe sessions started elsewhere (e.g. in a terminal) except by resuming them over ACP. |
| D2 | **ACP v1** is the shipping baseline. **ACP v2** is used behind the setting `sunbeam.experimental.protocolV2` (default `false`) when the agent negotiates it. All protocol handling goes through an adapter so both versions map to one internal model. |
| D3 | Initial harnesses: **Claude Agent, Codex, Antigravity** (Google Antigravity replaced Gemini CLI on 2026-12-08, by user decision). Harness definitions are data, not code, so that the next wave (**Harbor, MLX, Ollama** — i.e. local-model backends reached through an ACP agent such as goose, or a thin adapter) can be added by configuration. A "Custom command" harness exists from day one. Launch precedence for a built-in: a `sunbeam.harnesses` `command`, then its local CLI when installed (Antigravity: `agy acp`, found on PATH or in `~/.local/bin`, used when `agy acp --help` exits 0; #150), then the ACP Registry distribution. Any other ACP Registry agent is added by configuration, a `sunbeam.harnesses` entry with its `registryId`, usually from **Manage Harnesses**; the built-ins stay these three, and the registry browser pins OpenCode, goose, GitHub Copilot and Gemini CLI as Popular (user decision, #160). |
| D4 | Panels are **native VS Code TreeViews**, not webviews (exception: the Quota view, user decision #183). Double-click is detected by click timing. |
| D5 | Sessions Panel lives in the **primary side bar**; Session Info Panel in the **secondary side bar** (to the right). |
| D6 | Chat view = **one editor-area webview tab per session** showing a **rendered transcript**. |
| D7 | Modified-file diffs compare against the **merge-base** of the session branch and a **base branch recorded at session start**. Working directly on the base branch, they compare against its upstream (unpushed + uncommitted changes, #107). |
| D8 | Branch link opens **GitLens Commit Graph** when GitLens is installed, otherwise the **built-in Source Control Graph**. |
| D9 | Included extras: attention signals (badge/status bar/notifications), reconnect after window reload, "new worktree" on session start + worktree cleanup, archive/group/filter (Pin removed, #102), ACP protocol traffic log. |
| D10 | Deferred (not in these phases): permission approvals inside the diff editor, aggregate cost header, fork session, out-of-process agent host that survives VS Code exit. |

## 3. ACP facts this design depends on

Verify against <https://agentclientprotocol.com> (index: `/llms.txt`, schema: `/protocol/v1/schema.md`,
`/protocol/v2/schema.md`) before implementing each phase — the protocol evolves.

### 3.1 Connection & capabilities

- Client sends `initialize` with `protocolVersion`, `clientCapabilities`, `clientInfo`. Response has
  `protocolVersion`, `agentCapabilities`, **`agentInfo`** (harness name/title/version), `authMethods`.
- Client capabilities we advertise (v1): `fs` (read/write text file), `terminal`, **`subagents: {}`**,
  **`plan: {}`** (enables `plan_update` / `plan_removed`), elicitation (if the SDK exposes it).
  `session.promptSuggestions: {}` (draft, v1 and v2; #88) unless `sunbeam.chat.promptSuggestions` is off when the
  agent starts; harness probes never advertise it.
- Session capabilities to check on the agent: `loadSession`, `sessionCapabilities.list`, `.resume`,
  `.close`, `.delete`, (unstable) `.status`.

### 3.2 Session lifecycle methods

`session/new` (`cwd`, `mcpServers`, `additionalDirectories`) → `sessionId`, `configOptions`, `modes`;
`systemPrompt` (`append` mode only, never `override`) on `session/new`, `session/load` and `session/resume`
when the agent advertises `sessionCapabilities.systemPrompt` (v2 `session.systemPrompt`), carrying the agent
instructions (#55);
`mcpServers` on `session/new`, `session/load` and `session/resume` carry the configured MCP servers (#66), filtered
to the transports the agent advertises (v1: stdio baseline, `mcpCapabilities.http`/`.sse`; v2:
`session.mcp.stdio`/`.http`, no SSE; v2 leaves the field out when empty);
`session/load`, `session/resume`, `session/list` (returns `SessionInfo`: `sessionId`, `cwd`, `title`,
`updatedAt`, `additionalDirectories`), `session/close`, `session/delete`, `session/prompt` →
`stopReason`, `session/cancel`, `session/set_mode`, `session/set_config_option`.

### 3.3 `session/update` variants we consume

| Variant | Used for |
| --- | --- |
| `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk` (`messageId`) | Chat transcript |
| `tool_call`, `tool_call_update` (`toolCallId`, `title`, `kind`, `status`, `content`, `locations`, `rawInput`, `rawOutput`) | Transcript, modified files, links |
| `plan` (legacy, flat `entries`) and `plan_update` / `plan_removed` (`planId`; `type: "items"` with `entries`, or `type: "markdown"` with `content`, optional `path`) | Plan section |
| `current_mode_update`, `config_option_update` | Mode/model/etc. |
| `session_info_update` (`title`, `updatedAt`) | Title |
| `usage_update` (`used`, `size`, `cost {amount, currency}`) | Usage |
| `available_commands_update` | Slash commands in chat |
| `subagent_update` (`sessionId`, `title`, `description`, `cwd`, `additionalDirectories`, `state`, `capabilities.cancel`) | Subagents |
| `session_message`, `session_message_chunk` | Parent↔child messages in transcript |
| `compaction_update`, `notice` | Transcript notices |
| `prompt_suggestions_update` (draft; `suggestions[].prompt` content blocks; replaces the list, `[]` withdraws) | Grey text in the empty composer; Tab takes it (#88, #291) |
| v2 only: `state_update` (`running` / `idle` / `requires_action`, stop reason, error) | Running state |

PlanEntry: `content`, `priority` (`high|medium|low`), `status` (`pending|in_progress|completed`).
Config option categories: **`mode`, `model`, `model_config`, `speed`, `thought_level`, `other`**.
Each option: `id` (v2: `configId`), `name`, `category`, `description`, `type` (`select` with
`currentValue` + flat or grouped `options`, or `boolean`).

### 3.4 Agent → client requests we must serve

`session/request_permission` (options with `kind`: `allow_once|allow_always|reject_once|reject_always`),
`elicitation/create`, `fs/read_text_file`, `fs/write_text_file`, `terminal/*` (v1), `mcp/message` (v1,
unstable MCP over ACP: the built-in Sunbeam MCP server, #66).

### 3.5 Subagent rules (important)

- A child is announced via `subagent_update` on the **parent's** session; later updates patch it
  (omit = unchanged, `null` = clear/inherit). Nesting to any depth; exactly one parent.
- Child `state.state` ∈ `running | requires_action | idle | unknown` (+ `stopReason`, `error`).
  No state reported ⇒ no confirmed state (do **not** assume running).
- Client must **not** send `session/prompt`, `load`, `resume`, `close`, `delete`, `set_mode`,
  `set_config_option` for a child. Only `session/cancel`, and only if `capabilities.cancel` present.
- A child in its own worktree reports the worktree path as `cwd`.
- `session/list` never returns children.
- `usage_update` is per-session context; **cost of a session already includes its descendants** —
  never add child cost to a parent.
- After connection loss, stop presenting `running`/`requires_action` as confirmed.

### 3.6 What ACP does NOT give us (derived by the extension)

| Need | Source |
| --- | --- |
| Top-level running state in v1 | Derived: `requires_action` if a `request_permission` / `elicitation` for that session is pending; else `running` if a `session/prompt` is in flight; else `idle`. `unknown` when disconnected. (v2: `state_update`.) |
| Branch | `git` in the session's `cwd` via the built-in Git extension API. |
| Base branch & start commit | Recorded by the extension at session creation. |
| Modified files | Union of ACP tool-call evidence (diff content paths; `locations` of `edit`/`delete`/`move` tool calls; `fs/write_text_file` requests) from the current session run — shown by default; emptied by a `/clear` prompt and by any reconnect; replayed or cached history adds nothing — plus an optional "all branch changes" view from `git diff --name-status <mergeBase>` + untracked. |
| Worktree detection for subagents | Child `cwd` differs from parent effective `cwd` **and** is the root of a git worktree. |
| Harness display name | `agentInfo.title ?? agentInfo.name` from `initialize`, falling back to harness definition name. |
| Model display | Config option with `category: "model"` (current value's display name); fall back to legacy model fields / `_meta` only if present. |

## 4. Architecture

```text
extension.ts
 ├─ harness/       HarnessRegistry (ACP Registry JSON + settings), launch specs, Custom command
 ├─ acp/           AcpConnection (one per agent process), ProtocolAdapterV1, ProtocolAdapterV2,
 │                 ClientHandlers (fs, terminal, permission, elicitation), TrafficLog
 ├─ model/         SessionStore (event-emitting), Session, SubagentNode, Plan, ToolCall,
 │                 StateDeriver, ModifiedFilesTracker, persistence (Memento)
 ├─ git/           GitService (wraps vscode.git API v1), BaseRefRecorder, WorktreeService
 ├─ views/         SessionsTreeProvider, SessionInfoTreeProvider, ClickRouter (double-click),
 │                 decorations, context keys; newSession/: New Session form (webview tab, #32)
 ├─ chat/          ChatPanelManager (WebviewPanel per session), serializer, webview app; prompt editor tab (#97)
 ├─ prompts/       Prompt Library (#131): built-ins, user library (synced), repository prompts, variables
 ├─ mcp/           MCP servers passed on session setup (#66): settings, `.mcp.json`, resolution, filtering;
 │                 built-in Sunbeam MCP server (ide/, ui/, config/, delegation/ and browser/ tools, loopback
 │                 HTTP host, stdio bridge `dist/mcpBridge.js`)
 ├─ links/         LinkService: openBranchGraph, openFileDiff, openAllChanges, openFile, reveal…
 └─ attention/     badge, status bar item, notifications
```

Rules:

- **One agent process per top-level session** (crash isolation, simple cwd). Keep `AcpConnection`
  able to host multiple sessions so this can change later. A short-lived connection per harness is
  used for `session/list` discovery and for the harness probe (§8, #212).
- All UI reads from `SessionStore` only; no view talks to a connection directly.
- Protocol adapters translate v1/v2 messages into a **single internal event vocabulary**.
- Use the official ACP TypeScript SDK (npm package published by the ACP project; at time of writing
  `@agentclientprotocol/sdk` — verify the current name and version). Do not hand-roll JSON-RPC.
- TypeScript strict, esbuild bundle, `@vscode/test-electron` + a **mock ACP agent** (scriptable,
  built on the SDK's agent side) for integration tests.

## 5. Internal data model (minimum)

```ts
type RunState = 'running' | 'idle' | 'requires_action' | 'unknown';

interface SessionRecord {            // persisted
  id: string;                        // ACP sessionId
  harnessId: string;
  cwd: string; additionalDirectories: string[];
  titleOverride?: string;            // user rename, or the title set at creation / import (#34)
  fixedTitle?: boolean;              // #34: title set at creation / import; the agent's title is never used
  title?: string;                    // last agent-reported title (kept for disconnected sessions)
  baseRef?: string; startCommit?: string;
  createdWorktree?: string; createdBranch?: string; worktreeRepo?: string; // phase 7: only these are cleaned up
  startPresetId?: string;            // #28: start preset chosen in New Session (reconnect re-sends its _meta/commands)
  startRemoteControl?: boolean;      // #222: New Session Remote Control checkbox (over the preset's commands)
  startConfigOptions?: { configId: string; value: string | boolean }[]; // #212: settings chosen in New Session
  startMcpServers?: string[];        // #159: Custom list of MCP server names; absent = Default (default set at each setup)
  archived: boolean; group?: string; // #102: `pinned` removed; old records may still carry it (ignored)
  createdAt: string;
  lastSeenAt: string;                // last activity received from the session
  lastViewedTurnAt?: string;         // last time the user viewed a finished turn (§6.4 "unseen")
  temporary?: {                      // #134: a temporary session (one prompt run for another session)
    originId: string; promptName: string; purpose: 'review' | 'transform'; presetLabel?: string;
    state: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
    result?: string; finishedAt?: string; cost?: { amount: number; currency: string };
  };
  delegate?: {                       // #29: a delegate session (another harness runs a task for its caller)
    callerId: string;
    turn?: { state: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'; startedAt: string; finishedAt?: string };
  };
  neverPrompted?: true;              // #152: started by Sunbeam, no prompt sent yet (reconnect starts it fresh)
  reconnectFailed?: { at: string; message: string }; // #152: the agent refused the last resume/load
  launchVariant?: 'local' | 'registry'; // #150: implementation that created it (agy acp vs registry binary)
}
interface SessionLive {              // runtime
  record: SessionRecord;
  connection?: AcpConnection; protocolVersion: 1 | 2;
  agentInfo?: { name: string; title?: string; version?: string };
  title?: string; state: RunState; stopReason?: string; error?: unknown;
  lastTurnEndedAt?: string;          // unseen = idle, stopReason end_turn, lastTurnEndedAt > lastViewedTurnAt
  configOptions: ConfigOption[]; modes?: { current: string; available: Mode[] };
  usage?: { used: number; size: number; cost?: { amount: number; currency: string } };
  plans: Map<string, Plan>;          // legacy plan stored under planId "__legacy"
  toolCalls: Map<string, ToolCall>;
  modifiedFiles: Map<string /*abs path*/, ModifiedFile>;
  subagents: Map<string, SubagentNode>; // direct children; nodes nest
  pendingRequests: PendingRequest[];   // permission / elicitation
  transcript: TranscriptItem[];
  branch?: string;
}
interface SubagentNode { id; parentId; title?; description?; cwd?; additionalDirectories?;
  state?: { state: RunState | string; stopReason?: string; error?: unknown };
  canCancel: boolean; isWorktree: boolean; children: Map<string, SubagentNode>;
  /* plus the same per-session live fields as SessionLive for plans/files/usage/transcript */ }
```

## 6. UI specification

### 6.1 Sessions Panel (primary side bar, TreeView `sunbeam.sessions`)

The view and its activity-bar container are both titled "AI Sessions" (#54).
Top-level sessions at the root; their subagents below them (#103). Each session is a collapsible tree item.

**Collapsed row** (label + description + icon + tooltip):

- Icon = run state, per the **Status icon table** in §6.4. Archived rows show an `archived` prefix in the
  description (plain text: descriptions do not render codicons). There is no Pin (#102): the order is manual.
- Label = title (`titleOverride` → `session_info_update.title` → basename of `cwd`). Sessions created or
  imported since #34 have `fixedTitle`: the agent's title is skipped, so the label is `titleOverride`, else the
  basename of `cwd`. The chat tab uses the same title.
- Description = `<harness> · <Model> (<Effort>)` (#98), the effort being the `thought_level` value. With an
  effort, a grouped model's provider is left to the tooltip. A `speed` option faster than the default adds
  `· <value label>` (#88): `Fast` for a boolean that is on (ACP: `true` is faster); for a select, nothing for `off`,
  `default` or the first (slowest) choice.
- **Order is manual (#98):** rows never move while sessions run; a new session goes to the end; drag and drop
  moves rows (dragged down: after the target, up: before it; empty space or a group header: to the end). Pinning
  does not change the order. Grouped by custom group, a drop in another group moves the session into it; other
  groupings ignore drops across groups. The order is kept in `workspaceState` (`sunbeam.sessionOrder`).

**Temporary group** (#134): temporary sessions (a Prompt Library prompt run once for another session, §6.3) are
not session rows: they are listed, newest first, in a collapsible **Temporary** group after every other row and group,
whatever the grouping, filter or archive toggle. The group starts collapsed and never expands by itself; its label
counts the running ones ("Temporary (1 running)"). Row: title `<prompt> · <harness>`, the status icon of the run
(live while it runs; then done or cancelled `debug-disconnect` like any disconnected session, labelled
"Disconnected — done" / "Disconnected — cancelled" (#156); failed or interrupted `error`), description
`for <original> · <duration> · <cost>` (`—` when unknown; `running` instead of the duration while it runs, #139),
tooltip with the preset and the result ("2 findings", "Prompt replaced" or the error). Context menu: Open Chat,
Reveal Original Session, Cancel Temporary Session (inline too, while it runs), Delete Temporary Session… (Sunbeam
forgets it). No Archive, Group, Rename or drag and drop; from the Command Palette or a keybinding, Rename and
Archive refuse a temporary session with a message; Close cancels a running one and Delete is the row's own Delete
(#139). Only the newest `sunbeam.temporarySessions.keep` (default 10) closed ones are kept; older ones are forgotten
(Sunbeam created them) when a run ends, at startup and 2 s after the setting last changed (#139). Temporary sessions
are never reconnected and raise no attention signals (§8): the card in the original chat
covers them.

**Delegates** (#29): a delegate session (a task the caller handed to another harness, §6.3) is not a root row while
its caller exists: its row is a direct child of the caller's row, after the caller's subagent rows, oldest first
(#215). Row: the session row
with `· <last turn>` (starting, working, finished, failed, cancelled, interrupted by a reload) after harness and
model; its settings show read-only in Session Info (only the caller changes it; §6.2, #203). Context menu: Open
Chat, Cancel Turn (inline too, while active),
Close Session (while connected), Archive / Unarchive Session, Delete Session (connected and supported, like other
sessions; #236), Copy Session ID, Reveal Working Directory, Open Protocol Log. No Rename, Group, Reconnect or drag and
drop; Archive All Idle and Close All skip delegates. Archiving a caller archives its delegates, and unarchiving it
restores the ones archived with it (`delegate.archivedWithCaller`); a delegate archived on its own stays archived, and
one the user unarchives while its caller stays archived is left shown. An archived delegate shows under its caller
only with the archived toggle on. A delegate whose caller was removed, or whose caller's row is hidden (archived
toggle, filter), shows at the root like any session. Once a window has restored its sessions, a delegate whose caller
is archived is archived too, and one whose caller is missing is forgotten, or archived while it owns a worktree
Sunbeam created (its record is what Worktree Cleanup needs; #236); one the user unarchives then stays shown. Archiving
a delegate whose turn runs (also while it still reconnects) asks first and ends the turn as cancelled, and the
caller's `continue` refuses an archived delegate. A delegate whose launch finishes after its caller was archived is
archived with it, and one started fresh in place of a never-prompted delegate (#152) keeps the latest archive state.
Delegates raise the usual attention signals (§8); their cost is never added to the caller's.

**Expanded children** (#103, #203, #215): the session's subagent rows, then its delegate rows, directly under the
session row (no Subagents or Delegates category nodes). The settings and working directory are in the Session Info
Panel (Environment and Settings sections, §6.2; the Config node was removed in #203).

**Subagents** (#103): one row per direct child, built like a session row: status icon (§6.4), title (short id without
one), description `worktree · <role>` (plain words), tooltip with parent, id, working directory, state, stop reason,
error and role. When it has children, a subagent row has its own subagent rows under it, to any depth. Its settings (the
fields it reports) and working directory (inherited per §3.5 when not reported) show in Session Info when
drilled in; its settings are **read-only** (§3.5: no `set_config_option` for a child). Click on a subagent row:
open or reveal its read-only chat
tab and point the Session Info Panel at it (drill-in, §6.2); double click also focuses the chat. Context menu: Open
Chat, Show in Session Info (inline for worktree subagents), Cancel Subagent (inline too; only while it runs or waits
for input and `capabilities.cancel`), Remove Subagent (codicon `close`, inline too; only once finished), Copy Session
ID.

**Remove** (#106): a subagent is finished when neither it nor a nested subagent is running or waiting for input (idle,
also after cancel or error; an unknown or unreported state counts as finished). Remove hides the row and its nested
subagents from the panel only: the subagent stays in memory, so the parent chat's subagent card still opens its
transcript. A removed subagent
that runs again reappears. An Info Panel drilled into it pops back to the nearest visible ancestor. Subagents have no
Context row: Claude Agent sends `usage_update` only for the parent session.

**Settings rows** (Session Info's Settings section, §6.2, #203; the same info stays on the session row):

- In this order (#36, #218): `Model`, `Mode`, one row per further config option, then an `Agent Instructions`
  row (On / Not supported by agent / Off, the text in the tooltip, click opens the setting; #55). No Session ID row
  (Copy Session ID is in the context menu). The working directory and the `Context` row are in the Environment
  section (#216).
- #98: the first three show an icon and their value instead of their name: codicons `hubot` +
  `Model (Effort)` (the same robot for every agent, #99), `play` + mode, `pie-chart` + context. The option rows and
  Agent Instructions show `gear` + their name, the value as description: every row has a codicon so all rows line
  up (#100). The name stays in the tooltip and the accessibility label.
- `Model` and `Mode` — one row each, shown only if the agent exposes that category (or
  legacy modes for Mode). Model shows the model in use: a `default` choice whose description names a
  model (Claude Agent) shows that name. Click → QuickPick to change it
  (`session/set_config_option`, or `session/set_mode` for legacy modes). Read-only for subagents, delegate and
  temporary sessions (`sunbeam.readOnlyField.*` context values, no click; #103, #203).
  The effort has no row of its own (#98): the Model row's context menu has Change Effort….
- `Context` row: `53k / 200k (27%)` + cost `$0.045` if reported; tooltip shows raw numbers.
  Unknown cost shows `—`, never `$0`.
- `Model config` and `Speed` options, then `other`-category options, each have a row of their own after Mode
  (#218; there is no `Other settings` row any more). Click → the option's Change QuickPick.

**Interaction:** single click on a session = select (drives Session Info Panel) and open or reveal the chat with the
focus kept in the panel, without expanding the row (#98; VS Code expands only on the expand arrow for rows with a
command). Double click = open the chat and focus it.
Selecting a session whose chat tab is open reveals that tab (`preserveFocus: true`); never opens a
new tab. Context menu: Open Chat, Rename, Archive/Unarchive, Cancel Turn, Close Session,
Delete Session (if supported), Copy Session ID, Reveal Working Directory, Open Protocol Log.
Archiving or closing a working session (#303) first sends `session/cancel` and waits up to 1 s for the turn to end,
then `session/close` and the agent process stops. The turn ends as cancelled: tool calls still pending or in progress,
also in subagents, show as cancelled, and the interrupted prompt is not reported as an error. Delete and the removal
of temporary sessions stop the agent without an error too.
View title actions: New Session, Search Sessions, Group By ▸, Filter ▸, Show Archived toggle, Refresh.
**Search Sessions** (#77): a QuickPick that searches the titles and chats (messages, thoughts, tool-call titles and
paths, subagent messages, notices, compaction summaries) of every session, archived ones and subagents included, from
the last `/clear` on; picking a match opens its chat scrolled to it. Results list sessions with the latest activity
first; within a session, its title match, then its own transcript and then each subagent's, newest first. Each row
shows the kind of match as an icon, the snippet beside it, and `session › subagent · <kind> · <harness>` (and
`archived`) below. The label is only the icon so that VS Code keeps this order (#110).

### 6.2 Session Info Panel (secondary side bar, TreeView `sunbeam.info`)

Shows the selected session — or, after drill-in, a subagent. Subagents themselves are listed in the Sessions Panel
(§6.1, #103); selecting one there drills in. Sections (collapsible root nodes, expanded):

1. **Environment** (#203; was Branch) — shown whenever the node has a working directory (inherited for subagents),
   a Context row or a Last turn row:
   - Branch row `⎇ feature/x  (base: main)`, only when the folder exists and is in a git repository. The base is the
     ref the merge-base is computed against
     (§7: the recorded base, its upstream while on the base branch, or the default branch once the base is gone);
     `origin/HEAD` is shown as the
     branch it points to. Click → branch graph (D8). Context: Open All Changes
     (multi-diff vs merge-base), Open in Built-in Graph, Copy Branch Name.
   - Working Directory row (`folder` + path; no `resourceUri`, which would turn the folder into the file icon
     theme's, #100). Context: Reveal in Explorer, Open in New Window, Copy Path.
   - One row per additional directory (`folder` + path, description `additional`), with the same actions.
   - A missing folder shows on its own row: `warning` icon, description `not found` (this replaced the warning row
     above the sections).
   - Then the `Context` row of §6.1 (#216; was in Settings), once usage is reported.
   - Last, the `Last turn` row (#114, `checklist` icon): the walkthrough (§6.3, #73) of the node's latest finished
     turn since the last `/clear`. The description shows the walkthrough headline (files changed, commands with the
     failed count, steps done) and then the cost difference (`—` when unknown). The tooltip lists the files,
     commands and steps. Hidden when that turn did no work; a running turn keeps the previous row until it ends.
     Click → the chat, scrolled to that turn's walkthrough card.
2. **Settings** (#203; was the Sessions Panel's Config node) — the Settings rows of §6.1. Hidden when the agent
   reports none. Read-only (description `read-only`) for subagents, delegate and temporary sessions.
3. **Plan** — the current plans: the plan document and the checklist the agent sent or changed last, live
   (a new plan replaces only the plan of its kind, so both show together, #49; a `/clear` prompt and any
   reconnect empty the section; replayed or cached plans are not shown, the chat keeps them). `items` plans:
   one row per entry (entries added after every earlier one was completed start a new checklist, and the
   earlier ones are hidden, #58) with status icon (`circle-large-outline` / `loading~spin` / `pass-filled`) and priority
   in description; these ACP entries are the only source of steps. `markdown` plans: one document row (steps
   are not parsed from the content); click opens `path` if given, else opens content in a read-only virtual
   document (`sunbeam-plan:` URI). Empty plans hidden. `plan_removed` hides it. A plan-mode
   plan awaiting approval (an open `switch_mode` tool call with `rawInput.plan`) shows first as a
   "Proposed plan" (#31).
4. **Modified Files** — default: files the agent changed in the current session run (emptied by
   `/clear` and by any reconnect), relative to session `cwd`, with the Source Control status letter
   (staged and unstaged changes vs HEAD, untracked = U; none when clean) as decoration
   (`FileDecorationProvider`) and `resourceUri` so file icons/themes apply. Click → diff vs merge-base.
   Context: Open File, Open Changes vs HEAD, Reveal in Explorer, Reveal in Source Control, Copy Path, Copy Relative Path.
   Section title toggle: "Show all branch changes" (git-derived list).
5. **MCP Servers** (#159; collapsed, description "N sent") — for a top-level session, the MCP servers sent at its
   last `session/new`, `session/load` or `session/resume` in this window (name, transport and source: settings,
   managed, `.mcp.json`, harness or built-in) and the ones left out with the reason (`warning`, "not sent"). Kept in
   memory only; before the first setup in this window it shows the session's selection (Default set or the Custom
   names) instead.

**Drill-in:** selecting a subagent in the Sessions Panel re-roots the panel on it (same sections, using the
subagent's cwd/branch/settings/plans/files), with every ancestor on the drill stack. View `description` shows a breadcrumb
(`parent › child`). A view title **Back** action (`arrow-left`, only when context key `sunbeam.info.drilled` is true)
pops one level. Selecting a session in the Sessions Panel resets the drill stack.

### 6.2a Quota (webview view `sunbeam.quota` below Session Info; status bar; #183)

Account quota the agents report through ACP (`quota/status`, `quota/status_update`; unstable, #51). It is per agent
account, so per harness: the newest snapshot of any of the harness's sessions stands for it (snapshots without pools
are ignored). Fetched after setup, after **every turn**, on each push, and by the view's **Refresh Quota** title
action.

- **View** (user decision, #183: an allowed webview; in the Session Info container, below Session Info, movable like
  any view): per harness (its icon image, else its codicon, and name) its pools, and under each pool its meters:
  a bar of what is used, the **percent left**, and the time until the reset (`2d 4h`, `3h 12m`, `45m`; ticks while
  shown). Each meter takes two lines around its bar (user decision, #186): the pool name (repeated on every meter of
  the pool) left and the percent left right above the bar; the meter label left and the reset right below it. An
  exhausted pool shows its state and description. An unavailable pool, or one in a state not in the schema, is not
  shown in the view or the status bar; a harness left with no pools to show, at least one of them unavailable, is
  still listed, with "No quota data." (user decision, #278). Bars are green when normal (user decision,
  #191), yellow for warning and red for exceeded, on a neutral track; the state follows the meter's `status` (or
  ≥ 80% / ≥ 100% used without one) and the pool's `state`.
- **Percent:** the agent's `usedPercent`; else `used / limit` or `1 − remaining / limit` when `limit > 0`. Never
  invented: a meter without one (a balance, or an amount used without a limit) is not shown in the view or the
  status bar, nor is a pool left without meters by that (user decision, #186).
- **Status bar:** one item per meter of every **connected** harness: the harness's codicon (status bar items cannot
  show images), a short tag (the window: `5h`, `7d`; the pool's first word for every pool after the first: `Opus 7d`;
  the meter label when tags would repeat) and the percent left (or the amount). Hover: harness, pool, meter, values,
  reset. Click reveals the view. Warning / error backgrounds by severity.
- **Lifecycle:** nothing until a session of the harness has reported quota; when no session of it is connected, the
  view keeps the last snapshot greyed out and its status bar items go away; a disabled or removed harness is dropped.
  An empty snapshot after a non-empty one from the same connection (account change, windows reset) removes the
  harness's entry. A meter past its reset time shows as reset (neutral, no bar) until new data arrives; a connected
  harness is asked once for it.

### 6.3 Chat view (editor tab per session; WebviewPanel)

- Title = session title; icon = harness icon (dimmed and crossed out with a diagonal slash while the session is
  archived, including on its subagent tabs, #200); one panel per session id; reused if open.
- Renders: user messages, agent messages (markdown, sanitized), collapsible thoughts, tool calls
  (title, kind icon, status, collapsible content incl. diffs and terminal output), plan snapshots,
  `session_message` (parent↔child) as distinct "message from \<title>" items, notices/compaction.
- **Links out:** tool-call `locations` → open file at line; diff content → diff of that single edit
  (`oldText`/`newText` as virtual docs); subagent spawn/message → that subagent's chat tab.
  Links post a message to the extension, which calls `LinkService` (never open URIs from the webview).
- Header: Model, Thought Level, Mode and Speed (#88) as buttons that open the same QuickPick as the Sessions panel
  rows (#37); a boolean option (Claude Agent's Fast mode) flips with one click. Read-only for subagents and while
  disconnected.
- Prompt suggestions (#88, #291): the agent's `prompt_suggestions_update` list shows in the input of an idle,
  connected top-level session while the input is empty: the first one as grey text (the placeholder), the caret at the
  start. Tab takes it (the text fills the input, the caret at its end; not sent); any other input replaces it, and
  Enter on the empty input sends nothing. Alt+] / Alt+[ show the next / previous one. It shows again when the input
  is emptied, until a prompt is sent or the agent sends a new list. Long ones wrap; the input grows to fit. A new turn
  clears them; replayed ones are ignored. `sunbeam.chat.promptSuggestions` (default on) hides them.
- Top-level sessions: prompt box (multi-line, Enter to send, Shift+Enter newline), slash-command
  completion from `available_commands_update` (matches anywhere in the name, a details pane beside the list, and
  the values of settings commands; #80), Cancel button while running, inline permission
  request cards (buttons per option) and elicitation forms. While a turn runs, prompts are queued and sent in
  order when the session is idle; Cancel puts them back into the input (#47). Settings commands (`/model sonnet`)
  are applied at once as config changes instead (#56). Steer (button left of Send / Stop, `Cmd/Ctrl+Enter`, the
  prompt editor) sends a prompt into the running turn without cancelling it when the agent can take it: v1
  `_session/steering`, v2 any `session/prompt` (#84).
- Keyboard (#62): `Cmd/Ctrl+Esc` toggles focus between the editor and the last active chat; `Alt+K` adds the editor
  selection to a session whose folders contain the file, else to the last active chat or the selected session,
  whichever is connected first (#314, chat spec §4).
  In the composer `ArrowUp`/`ArrowDown` recall the session's earlier prompts, `Shift+Tab`
  switches the mode, and `Escape` cancels the running turn once no popup is open. A history button lists the earlier
  prompts (filtered by the input) to put one back into the input.
- Prompt Library (#131; chat spec §4a): `//` as the first non-space characters (or the composer's Prompt library
  button) lists named prompts; Enter sends one, Tab inserts it. Prompts have a default body and per-harness
  overrides, and variables (`{{branch}}`, `{{base}}`, `{{commit}}`, `{{file}}`, `{{findings}}` …). Sunbeam ships
  required Review prompts that the Review actions send; users edit them and add their own (synced with Settings
  Sync) or share them in the repository (`.sunbeam/prompts/`). A Prompt Library view under AI Sessions and a form
  editor (webview) manage them.
- Temporary sessions (#134; chat spec §4a): right-click on Review (chat) or Improve (prompt editor) shows **Run
  With…**, a QuickPick of harness + start preset. The prompt (the target harness's body, the variables from the
  original session) runs in a **temporary session** in the original's working directory and additional directories,
  in the harness's normal mode or the preset's (never auto-approved), for **one turn**: then Sunbeam deletes the
  agent's copy (`session/delete` where supported, else `session/close`) and keeps the transcript. The original chat
  gets one card per run (chat-only): progress with Open and Cancel, a link to a pending permission request, errors,
  and for a review "Review from \<harness>" with finding cards whose fix buttons (one finding, Fix All, Fix
  Selected; #164) go to the original agent. Closing or deleting the original cancels its runs; a window reload marks
  running ones interrupted.
- Delegate sessions (#29): a session hands a task to another configured harness through the built-in MCP server's
  delegation tools. The delegate runs in the caller's folders (or a worktree created for it), one turn per caller
  prompt; each turn's answer, stop reason, changed files, cost and duration go back to the caller. Its chat shows
  "Delegate of \<caller> — \<last turn>, read-only · Open caller chat" and no composer: the user watches, answers its
  permission requests and can cancel, but only the caller prompts it (no finding fix actions, header settings read-only;
  the host refuses such webview messages). Cancel Turn or Close Session from anywhere ends the turn as cancelled,
  also while the preset's startup commands run. Between turns the agent process ends (the
  next turn resumes the session) unless the harness cannot resume. Closing or archiving the caller cancels a running
  turn and ends its delegates; deleting the caller forgets them (a delegate that owns a worktree Sunbeam created is
  archived instead, #236). A window reload marks a running turn interrupted;
  delegates are never reconnected by a window load, and a caller replaced on reconnect (#152) keeps its delegates.
  Tools (group `mcp.delegation`): `list_agents` (harnesses with presets and whether their delegates stay alive
  between turns, plus the caller's delegates), `delegate` (agent, prompt, optional preset, title and `worktree`:
  a new worktree and `agent/<harness>-<time>` branch off the caller's branch, same subfolder, kept for Clean Up
  Session Worktrees; if the delegate fails to start, the user is asked whether to remove it, as after a failed New
  Session), `continue`, `get_delegate_result` and `end_delegate`. `delegate`, `continue` and
  `get_delegate_result` wait up to `delegation.waitSeconds` in all, the delegate's launch included, and then answer
  `running` (call `get_delegate_result` again); a delegate still starting is named by a `launch-N` id the tools
  accept until it has its own. `delegate` with `wait: false` answers at once with that id, and `get_delegate_result`
  with `delegateIds` waits for all of them and answers per id, long replies cut to share 60,000 characters and marked
  `replyTruncated` (#248). A caller sees only its own delegates; delegates get no delegation tools (depth 1); over
  `delegation.maxRunning` running turns the call is a tool error, except for a turn Sunbeam sent with a cap allowance
  (the Review Branch Committee, #248: one delegate per review preset).
- Review Branch Committee (#248; chat spec §4): the composer's committee button, a command and the `//` list send a
  prompt with which the session delegates a branch review to every review preset (§6.6), waits for all and answers
  with their merged findings.
- Prompt editor (#97): the composer's Edit button opens its text in a CodeMirror editor tab right of the chat tab
  (webview `sunbeam.promptEditor`, one per session), in Plain text or Markdown (toolbar list, remembered), with
  Markdown buttons and a preview. Send sends it like the composer and closes the tab; Cancel or closing discards it.
  **Improve** (#134) runs a transform prompt (one using `{{input}}`, e.g. the built-in Improve prompt) on a temporary
  session of the session's own harness (right-click: Run With…), with the editor locked, and replaces the text with
  the answer's `<result>` in one undoable step; a missing marker is an error card and leaves the text.
- Walkthrough (#73): each turn that changed files, ran commands or completed plan steps ends with a card listing them
  (files link to their diff vs merge-base), the subagents it started and its cost difference (`—` when unknown)
  and context change. Derived from the session's own records; chat-only and replayed turns get none. A header
  toggle hides them (`sunbeam.chat.showWalkthroughs`, #120), like tool calls (#81).
- A `/clear` prompt clears the chat: the view starts at the last `/clear` prompt (#38). The stored transcript keeps
  the full history.
- Agents that refuse `/clear` (Claude Agent ACP 0.117+ refuses `/clear`, `/reset` and `/new`: the ACP session could
  not follow the new conversation) never get it: a new session with the same harness, folder, preset, title and
  settings replaces the old one, as "New session from this one" does, and the text after the command is its first
  prompt (#178). Another agent's refusal offers **Start New Session** instead of an error. The composer's **Reset
  session** button does the same for any agent, at once (chat spec §2, #180).
- Subagent tabs: read-only banner "Subagent of \<parent> — read-only", only Cancel if allowed.
- Theming via VS Code CSS variables; Content-Security-Policy with nonce; restore across reload with
  `WebviewPanelSerializer`.

### 6.4 Status icon table (used by both panels, chat header and status bar)

All icons are built-in codicons, set as `new vscode.ThemeIcon(id, new vscode.ThemeColor(color))`, so
they adapt to every theme. Exception (#54): the Sessions Panel's session rows use colored SVGs of the same
codicons (`media/status/<codicon>.<color>.<light|dark>.svg`, from `scripts/gen-status-icons.mjs`, in VS Code's
default light/dark value of the color). VS Code ≥ 1.149 draws a selected row's codicon in the text color, and the
current session is always selected. Each state has a distinct **shape** (not only a color), and the state is
always repeated in text in the tooltip for screen readers. Only active states animate.

| State | Codicon | Theme color | Notes |
| --- | --- | --- | --- |
| Running | `loading~spin` | `charts.blue` | Foreground work in progress |
| Requires action (needs you) | `question` | `charts.yellow` | Pending permission/elicitation; also shown on a parent when any descendant needs action (aggregate state) |
| Idle, new result unseen | `pass-filled` | `charts.green` | Turn ended (`end_turn`) and the user hasn't opened the chat tab since |
| Idle, seen | `circle-outline` | `descriptionForeground` | Ready for the next prompt |
| Idle after error / refusal / max_tokens / max_turn_requests | `error` | `errorForeground` | Chosen from the last `stopReason` / error |
| Idle after cancel | `circle-slash` | `descriptionForeground` | Last `stopReason` = `cancelled` |
| Reconnecting | `sync~spin` | `charts.blue` | Phase 8 resume/load in progress |
| Disconnected / unknown | `debug-disconnect` | `disabledForeground` | Connection lost or ACP state `unknown`; never show an earlier running state as confirmed |
| Subagent, no state reported yet | `ellipsis` | `disabledForeground` | Announced via `subagent_update` without `state`; the tooltip says "No state reported" |
| Archived | `archive` | `disabledForeground` | Only visible with "Show Archived" on |

Plan entries (Session Info Panel): `pending` → `circle-large-outline`, `in_progress` →
`loading~spin`, `completed` → `pass-filled` (`charts.green`).

"Seen" tracking: a session becomes "seen" when its chat tab is visible after the turn ended;
store the timestamp of the last viewed turn per session (persisted with the session record).

### 6.5 Manage Harnesses (editor tab; WebviewPanel `sunbeam.harnessManager`, #160)

Opened by **Manage Harnesses** (Command Palette, the AI Sessions `…` menu, and a gear next to the Harness selector in
New Session). One tab, two sections; every change is validated by the extension and written to `sunbeam.harnesses`
in user settings (never workspace settings). When the workspace sets its own list, a banner says changes apply in
other workspaces.

- **Configured Harnesses:** every harness with its source (Built-in, ACP Registry or Custom, plus "local CLI" or
  "overridden"), version, the agent name and version its last probe reported (§8, #212) and launch line (env values
  never shown), or its launch error. Actions: **Edit** (form: name,
  command, arguments (one field each, kept exactly; a built-in or registry harness replaces its default agent arguments
  only when asked, and its package runner's stay), environment with values masked until revealed, working folder, agent
  instructions as global/own text/none, presets and MCP servers as validated JSON; emptied fields fall back to the
  default), **Disable**/**Enable**, **Reset** (a built-in's entry) or **Remove** (an added harness), both after a modal
  confirmation, and **Add Custom Harness…** (id and command required). A link opens `settings.json`.
- **ACP Registry:** search, refresh, and the registry's agents: **Popular** (OpenCode, goose, GitHub Copilot,
  Gemini CLI), then the others by name, then legacy agents and those without a distribution for this platform,
  greyed with the reason. **Add** writes `{ id, registryId }` (the agent id, or the next free `-2`, `-3` …); an agent
  that is configured already shows "Added as …" or "Built-in: …". Add is disabled where the agent cannot run.
- An open New Session form follows the harness list at once (an added harness appears, a disabled one goes).

### 6.6 Manage Presets (editor tab; WebviewPanel `sunbeam.presetManager`, #237; layout #240)

Opened by **Manage Presets** (Command Palette; the AI Sessions `…` menu, right below Manage Harnesses, and from Save
as Start Option's confirmation). User decision (#237): an allowed webview, like Manage Harnesses. Master-detail
layout (#240):

- **Top:** title, a **Filter presets** box (name, subtitle, description, harness), **New Preset** (for the selected
  preset's harness, else the first writable one) and "Open settings.json". Below it a banner when the workspace list
  replaces the user list here, and a warning for each designation whose harness or preset is gone (skipped, never an
  error), with a button that clears it.
- **Designations strip:** **Default preset** — a dropdown of every enabled harness's presets plus "Harness defaults"
  (`sunbeam.defaultPreset`; "None" clears it). New Session opens with it filled in; Sunbeam will also use it when it
  starts a session by itself (future work). **Code reviews run on** — chips with a remove button and an **Add…**
  dropdown (`sunbeam.reviewPresets`, in the order set).
- **List (left):** one group per harness (disabled ones dimmed, with a note to turn them on in Manage Harnesses): a
  header with the preset count and **+** (new preset), a "When picked in New Session" dropdown (the harness's default
  preset, `sunbeam.harnessDefaultPresets`; "Harness defaults" clears it), then its presets in the order New Session
  lists them (built-in ones first, then the user's own). Each row: name, a subtitle in the agent's words where the
  probe knows them (`Opus 5.5 · Effort: High · Remote Control · 1 command`; "Agent defaults" when the preset sets
  nothing), icons for default, harness default, review and Remote Control, and a dot for unsaved changes. User
  presets that are not copies of built-in ones can be **dragged** to another place among the user's own presets of
  that harness; the order is written to the user list (not while a filter is active). The model groups of #237 were
  dropped for this: they could not show the order.
- **Editor (right):** header with the name, harness, badges, **Start Session** (opens New Session filled in with the
  harness and preset as saved, never starts one by itself; checked against the harness list New Session uses, so a
  workspace list without the preset is refused with the reason and a workspace version that differs is confirmed first;
  an open New Session form is replaced only after a confirmation; off for a disabled harness) and **Delete** (user
  presets only). Sections: **General** (name, description); **Settings** (the probed settings as in New Session; values
  the preset sets are marked "Set by this preset"; without a probe result — not loaded, failed, harness disabled — they
  are read-only and kept, and a note offers **Check Again**); **When a session starts** (the Remote Control checkbox
  where the harness has a command, the preset's own Remote Control command locked in its place; startup commands as
  multi-line fields with "Again on reconnect"); **MCP servers** (#159: **Default**, the default set as it is when each
  session starts, or **Custom**, a list of user, workspace and managed servers by name that starts as a copy of the
  default set; **Reset** checks the default set as it is now; saved as the preset's `mcpServers`); **Advanced: \_meta**
  (read-only, kept, as are keys Sunbeam does not know); **Use this preset** (checkboxes for the default, the harness
  default and code reviews; they apply at once, not on Save; a new preset has to be saved first; for a disabled harness
  they can only be cleared, and the extension refuses designating it). A sticky footer shows "Unsaved changes",
  **Revert** and **Save** (enabled only with changes, disabled until the extension answers; while a save is in flight
  the editor is locked, so no edit is made that the save would drop). A harness without a user entry is read-only, with
  the reason.
- **Unsaved changes:** selecting another preset (or New Preset) asks **Save / Discard / Cancel** in a modal; Save
  switches only when it succeeds. A state update rebuilds the editor only when it has no unsaved changes. Closing
  the panel cannot ask, so the extension keeps the unsaved changes (in memory, for this window) and reopening the
  panel restores them in the editor (drafts are sent at once, not debounced). A preset deleted elsewhere while it
  has unsaved changes stays in the editor as a new preset (Save keeps it, **Discard** drops it); a harness removed
  elsewhere keeps the editor open to discard. Banners and designations above the list scroll on their own (at most
  40% of the height).
- **Saving:** Save refuses when the preset changed elsewhere since the editor loaded it (Revert loads the new
  version). Saved config options: the values that differ from the agent's own, plus every one the preset set before,
  minus values equal to the harness defaults it did not set itself (unlike Save as Start Option, nothing else is
  pinned). A new preset's id comes from its name, unique per harness, and it stays selected after saving. A built-in
  preset saves a user preset with its id. Presets are written only to the user `sunbeam.harnesses` entry (built-ins
  get one), through the shared settings write queue; duplicate entries or ids are refused with the reason, and so
  are secret-looking values or `${env:…}` (as for `set_start_preset`).
- **Delete** after a modal confirmation that names the designations it clears; deleting clears them (unless a
  built-in preset of that id takes its place) and says so.
- **Narrow panels** (under 700 px): the list or the editor, not both; selecting a preset shows the editor, whose
  header has a back arrow.
- **Run With…** for a review (§6.3, chat spec §4a) lists the review presets first; with exactly one, it runs on it
  without asking. The composer's Review button and `sunbeam.review.*` keep reviewing in the session itself. The
  Review Branch Committee (#248, §6.3) delegates to every review preset at once.

### 6.7 Manage MCP Servers (editor tab; WebviewPanel `sunbeam.mcpManager`, #159)

Opened by **Manage MCP Servers** (`sunbeam.manageMcpServers`: Command Palette; the AI Sessions `…` menu, after Manage
Presets; "Manage MCP Servers…" in the MCP servers section of New Session and Manage Presets). User decision (#159): an
allowed webview, like Manage Harnesses.

- **Configured Servers:** every user, workspace and managed server (managed first, then workspace, then user), with
  scope, transport and "Default set" / "Opt-in" badges, a summary with secret values hidden, problems, a note when a
  server of another scope replaces it or a workspace `null` entry removes a user server, and a note when an enabled
  harness's probe says it cannot take the transport (not passed to it). Actions: **Edit**, **Add to Default** /
  **Leave Out of Default**, **Remove** (modal confirmation that says which server of that name sessions get
  afterwards, if any; removed only when the entry is unchanged meanwhile) and open the scope's settings.json. In an
  untrusted workspace, workspace rows are read-only.
- **Add Custom Server…** opens the form: scope (**Managed**, the default; **User**; **Workspace** only in a trusted
  workspace with a folder open; fixed once created), name, transport (stdio: command, arguments, environment with
  masked values; http/sse: URL, headers) and the default-set checkbox. Save validates (name not empty, not `sunbeam`,
  unique in the scope; command or http(s) URL, `${…}` templates allowed; no user name or password in the URL;
  variable and header names; secret-looking literals refused unless carried over unchanged, as `${env:NAME}`
  templates are the rule) and writes at once; only Remove asks. A form opened before the entry changed (here or
  elsewhere) cannot save. Writes share the settings write queue of Manage Presets, New Session and the config tools.
  Editing keeps the server's place; a **rename** also renames it in the presets' Custom lists when the renamed entry
  is the one sessions get: user and workspace `sunbeam.harnesses`, only the workspace ones for a workspace server
  (if a preset list cannot be written, the rename is undone). A rename to a name a higher scope uses is refused.
  Session records keep the old name, which is skipped with a warning.
- **Read-only:** each workspace folder's `.mcp.json` (its servers and whether it is allowed) and the enabled harnesses'
  own `mcpServers` (including `null` removals). Plugin-provided servers wait for #90. `.mcp.json` files are read again
  when the panel becomes visible and on Refresh.
- **Discover** (#159 PR C; collapsed; the first search runs when it is opened, so opening the tab calls no
  marketplace): a search box (debounced) over every enabled marketplace through the MCP Registry API (`GET
  /v0.1/servers` with `search`, `limit` 20, `version=latest`, `cursor` for **Load More**), from the extension host
  (15 s limit, 5 MB limit, answers cached for 5 minutes; refresh skips the cache). Results are grouped by marketplace;
  a failing one shows its error without hiding the others. **Details:** title, registry name, version, publisher,
  status, license, Website and Repository links (http(s) only, opened only when shown), the README as plain text,
  and the install options: remotes first (`streamable-http` → http, `sse`), then packages pinned to the entry's
  version (npm → `npx -y pkg@v`, PyPI → `uvx pkg==v`, OCI → `docker run -i --rm -e NAME… image:v`); other kinds, and
  packages from a non-default package registry, are listed with the reason they cannot be installed. **Install…**
  opens the Add form filled in (named after the last part of the registry name, unique among managed servers): secret
  and required variables and header `{VAR}`s become `${env:VAR}` templates, defaults are used, optional ones are
  left out; a note lists the variables to set. Nothing is saved until Save (the explicit confirmation), with the scope
  chosen there (Managed by default). User decisions (#159): secrets as `${env:NAME}`, pinned versions.
- **Marketplaces** (#159 PR C; collapsed; **Manage MCP Marketplaces**, `sunbeam.manageMcpMarketplaces`, opens the tab
  there): the built-in GitHub MCP Registry (`sunbeam.mcp.marketplaces.github`, on by default) and Official MCP Registry
  (`sunbeam.mcp.marketplaces.official`, off) with a checkbox each (never removed), and custom MCP Registry URLs
  (`sunbeam.mcp.customMarketplaces`, URL → enabled; https, http only for localhost; added to the user settings,
  removed after a confirmation). The settings are restricted: workspace values count only in a trusted workspace and
  are labelled "From this workspace". Registries that need a token are #285.

## 7. Git & link behavior

All Git access goes through the built-in Git extension API (`vscode.extensions.getExtension('vscode.git').exports.getAPI(1)`).

- **Base ref recording (at session creation):** `baseRef` = current branch of `cwd`; if a new
  worktree/branch is created for the session, `baseRef` = the branch it was created from. For a
  subagent worktree, `baseRef` = parent's branch. Also record `startCommit` = HEAD.
- **Merge-base:** `git merge-base <baseRef> HEAD` in the session cwd. If branch == baseRef (working
  directly on the base branch): `git merge-base <upstream> HEAD`, so the changes are the unpushed commits plus the
  working tree and the list empties once pushed; without an upstream, `HEAD` (uncommitted changes only). It used
  to be `startCommit`, which kept every commit made or merged since the session started (#107). If `baseRef` is
  missing/deleted: repo default branch (`origin/HEAD`), then `startCommit`, then `HEAD`.
- **File diff:** `vscode.diff(toGitUri(file, mergeBase), file, "<name> (merge-base ↔ working tree)")`.
  Deleted file: left = git URI, right = empty virtual doc. Added: left = empty.
- **Open All Changes:** `vscode.changes` multi-diff command with `[resource, original, modified]` tuples.
- **Branch graph:** if extension `eamodio.gitlens` is installed and active, invoke its Commit Graph
  command targeting the branch (find exact command IDs and arguments in GitLens's `package.json`
  at implementation time); else focus the built-in Source Control Graph with the session's repo
  selected (open the repo via the Git API first if it is a worktree not yet open). Verify command
  IDs with `vscode.commands.getCommands(true)` at runtime and degrade gracefully (show a message +
  "Copy branch name").
- **GitHub Pull Requests extension (#154):** right-click entries (no inline buttons) on the rows of
  `GitHub.vscode-pull-request-github`'s views, contributed to `view/item/context` only, so nothing shows without that
  extension. Issue rows (`issues:github`): **Start Sunbeam Session for Issue…** opens New Session on a new worktree
  of the issue's clone, branch `issue-<N>-<slug>`, with the issue title and the "Work on issue" prompt;
  **Add Issue to Sunbeam Chat** attaches the issue to the chat in use. Pull request rows (`pr:github`):
  **Review Pull Request with Sunbeam…** and **Start Sunbeam Session for Pull Request…** open New Session on a new
  worktree whose Source is the pull request, fetched on Create, with the "Review pull request" or "Work on pull
  request" prompt. The head branch is checked out tracking its remote when a local remote is its repository
  (`pr-<N>-<slug>` when that local branch name is taken); otherwise (a fork, or a deleted head) `pull/<N>/head` of the
  base repository is fetched into `refs/sunbeam/pr/<N>` (deleted once used) and goes into `pr-<N>-<slug>` with no
  upstream. Fetches go through the Git extension (its sign-in), the git CLI only when the repository is not open in
  Source Control. The session's `baseRef` is the pull request's base branch on its remote, as a full ref
  (`refs/remotes/<remote>/<base>`), shown short. The clone is the first workspace folder, then session folder, with a
  remote for the repository on the same host (or an SSH alias), as its main worktree; a pull request without one gets
  a message.
  Rows are the extension's internal objects, read defensively: a shape that no longer fits gives a message, never an
  error.

## 8. Cross-cutting

- **Attention:** TreeView `badge` on Sessions view = count of sessions (incl. subagents) in
  `requires_action`; status bar item `$(hubot) 2 running · 1 needs you` → click focuses the first
  needing action; OS-visible notification (`showInformationMessage` with "Open") when a session
  enters `requires_action` and the window is not focused or the session's chat is not visible.
  Setting `sunbeam.notifications`: `always | whenUnfocused | never` (default `whenUnfocused`).
- **Harness probe** (#212): when Sunbeam starts (in a trusted workspace; after trust is granted) and when a harness's
  launch changes (command, arguments, env, binary, variant, registry version), Sunbeam starts every enabled harness
  with a short-lived **probe session** in the first workspace folder (else the home folder): `initialize`,
  `session/new` without MCP servers or agent instructions, then `session/set_config_option` to each model of the
  agent's `model` option to record the options per model, then `session/close` (else `session/delete`) and the process
  ends. Every model is switched to from the default session: when an earlier switch left another option off its
  default (e.g. the mode), the probe switches back to the default model and sets those options back first (#213). Once
  the agent process has exited (3 s limit), files it keeps for the probe session that no ACP request removes are
  deleted, only those named by the probe's session id (Antigravity `agy`:
  `~/.gemini/antigravity-cli/conversations/<id>.db` and its `-wal` / `-shm` files, #213). A probe session never enters
  the `SessionStore` (no row, chat, attention or quota). Probes sign in only with the harness's remembered method
  (#13), never asking the user; their permission and elicitation requests are declined without asking. They may
  download a registry binary, run 3 at a time with a 2-minute limit (on timeout the agent is ended, also while it
  initializes), and log to one `ACP: <harness> (probe)` protocol log channel. A harness disabled or removed meanwhile
  is not launched by a queued probe, and a running one records nothing. Results (options, legacy modes, `agentInfo`,
  the agent's MCP capabilities for Manage MCP Servers' transport notes, #159) are cached in `globalState` and used
  until a new probe succeeds; failures are only logged. The New Session form's settings and Manage Harnesses' agent
  version come from them.
- **Persistence:** `SessionRecord`s in `workspaceState` (global option later). On activation sessions
  appear as `unknown` ("disconnected"); reconnect with `session/resume` (or `session/load` when only
  that is supported) — automatically for non-archived sessions if `sunbeam.reconnectOnStartup`
  (default `true`), otherwise on first open. Chat transcript is rebuilt from load replay when
  available; otherwise a cached transcript (bounded) from storage is shown with a "history from
  cache" marker. #152: a session that never ran a prompt is not resumed (agents may keep nothing for it, e.g.
  codex-acp writes its rollout at the first turn): its reconnect runs `session/new` with the same folders, preset,
  settings (#212), title, group and origin, and the new session takes its place (panel position, selection, chat
  tab). When the agent refuses a resume/load (a JSON-RPC error), the failure is kept on the record: window loads and
  first open no longer reconnect it, and the chat banner offers Reconnect, Start new session here and Archive; a successful
  reconnect clears it. Error messages and the protocol log include the reason from the error's `data`
  (`details` / `message`, redacted).
- **Settings** (namespace `sunbeam`): `harnesses` (array of harness overrides, registry agents and custom commands;
  `registryId` launches that ACP Registry agent with its name and icon, `command`/`args`/`env`/`cwdPolicy` overriding
  the launch as for a built-in; `enabled: false` leaves a harness out of New Session, Run With…, Import Sessions and
  delegation while its sessions still reconnect, #160; each with optional `startOptions` and `presets` for session start
  options, #28, and `remoteControlCommand` for the New Session Remote Control checkbox, #222; `env` merges over a
  built-in's default env, e.g. Claude Agent's `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, #53;
  `agentInstructions` overrides the global one, `""` turns it off; `mcpServers` adds to or overrides the global servers,
  `null` removes one; `readMcpJson` decides whether the session folder's `.mcp.json` is passed, default every harness
  but Claude Agent, #66; a preset's `mcpServers`, `"default"` or an array of server names, is its MCP selection,
  #159), `agentInstructions` (text appended to every session's system prompt, default: keep a checklist for tasks
  of 3 or more steps; empty = off; #55), `mcpServers` (MCP servers by name, `.mcp.json` shape: stdio
  `command`/`args`/`env` or http/sse `url`/`headers`; `${env:NAME}` templates; a workspace entry replaces the user entry
  of the same name as a whole, never merged with it; `default: false` takes a server out of the default set (#159);
  passed on new, load and resume to sessions whose selection includes them; a session folder's `.mcp.json`
  servers only after the user approves that file's content, asked again when it changes; a server the agent has no
  transport for, or whose command is not on PATH, is skipped with one warning per harness and server; #66),
  `mcp.marketplaces.github` (default `true`), `mcp.marketplaces.official` (default `false`) and
  `mcp.customMarketplaces` (MCP Registry URL → enabled): the marketplaces Manage MCP Servers' Discover searches (§6.7,
  #159; restricted settings), `mcp.ideContext` (default `true`: the built-in `sunbeam` MCP server with read-only IDE
  context tools; #66),
  `mcp.uiControl` (default `true`: tools on the same server to drive Sunbeam from the chat: Prompt Library, sessions,
  navigation, and `send_file` to show files to the user as chat file cards; #158, #187), `mcp.configuration`
  (default `true`: tools on the same server to list and change `mcpServers` in user or workspace settings, and
  harnesses and their start presets in user settings; #158), `mcp.delegation` (default
  `true`: delegation tools on the same server; delegates never get them; #29), `mcp.browser` (default `true`: browser
  tools on the same server, through VS Code's integrated browser, only when VS Code offers every one of its browser
  tools: VS Code 1.110 or later with `chat.agent.enabled` on, `chat.disableAIFeatures` off and
  `workbench.browser.enableChatTools` on; #71, #268), `browser.allowedHosts` (application scope, default `[]`: hosts
  agents may open without asking; an entry without a port matches any port; Always Allow adds the host with its port,
  `example.com:443` for https, #265; `*` allows every navigation, #269)
  and `browser.allowJavaScript` (application scope, default `false`: Playwright code runs without asking; #71),
  `delegation.waitSeconds` (default 45),
  `delegation.lifetime` (`turn` (default) | `caller`), `delegation.maxRunning` (default 0: no limit),
  `delegation.turnTimeoutMinutes` (default 0: none), `registryUrl`, `experimental.protocolV2`, `reconnectOnStartup`,
  `reconnectConcurrency` (default 3), `transcript.cacheItems` (default 500), `transcript.maxTerminalOutput` (default 1
  MiB), `temporarySessions.keep` (default 10, #134), `notifications`, `notifyOnTurnEnd` (default `false`),
  `doubleClickMs` (default 400), `worktrees.location` (default `${repoParent}/${repoName}.worktrees`),
  `modifiedFiles.defaultView` (`agent | branch`), `log.level` (`off|info|trace`).
- **Preset designations** (#237, application scope: user settings only; set in Manage Presets, §6.6):
  `defaultPreset` (`{ harness, preset? }` or `null`), `harnessDefaultPresets` (harness id → preset id) and
  `reviewPresets` (array of `{ harness, preset? }`); no `preset` means the harness defaults only, and a `preset` that
  is given but is no id makes the entry invalid (reported, skipped).
- **MCP server scopes and selection** (#159): **user** and **workspace** servers (`sunbeam.mcpServers`) and
  **managed** servers (kept in `globalState` on this machine, never in a settings file; secrets only as `${env:NAME}`
  templates). On a name clash managed replaces workspace and workspace replaces user, each as a whole entry. Servers
  of any scope are in the default set unless taken out (`default: false`). A session gets **Default** (the default set
  as it is at each setup) or a **Custom** list of names: from New Session (MCP servers section, starting with the
  preset's value; a change overrides the preset for that session only; another preset or harness drops the change;
  **Reset** returns to the preset's value), else from its preset (§6.6), else Default. The choice is kept on the record
  (`startMcpServers`) and used on reconnect, fresh start, reset and New Session from This One; a Custom name no server
  has is skipped with one warning. `.mcp.json` servers and a harness's own `mcpServers` are applied around the
  selection exactly as before, under Default and Custom alike.
- **Security:** never auto-approve permissions; workspace trust required to launch agents; restrict
  `fs/*` requests to the session's effective roots (cwd + additionalDirectories); redact env/secret-
  looking values in the traffic log. The built-in Sunbeam MCP server (#66) is never attached in untrusted
  workspaces, its IDE tools only read inside the session's roots, terminal output is redacted, and its loopback HTTP
  endpoint binds 127.0.0.1 with a per-session bearer token (Host and Origin checked). Its UI control tools (#158)
  never write a prompt themselves (a proposal opens the Prompt Library editor prefilled; the user saves), ask before
  deleting or resetting a prompt or archiving a working session, never let a session archive itself, start sessions
  only through the prefilled New Session form, and open files and diffs only inside the calling session's roots.
  Its configuration tools (#158) change settings only after a confirmation that shows everything the change sets
  (command line or URL, env and header values, preset `_meta`; secrets the user typed earlier masked), refuse
  secret-looking literals (in MCP servers and harness launches they must be `${env:NAME}` templates; presets are sent
  as stored, so they take neither secrets nor templates), write harnesses and presets to user settings only (VS Code
  does not merge the list across scopes), and write nothing when the entry changed while the user was asked.
  Its browser tools (#71) pass calls to VS Code's integrated-browser agent tools (`vscode.lm.invokeTool`; VS Code
  asks nothing when an extension calls them), so Sunbeam supplies the checks: a session acts only on pages it opened
  or the user shared with it (Share Browser Page with Session); every `open_browser_page` and every `navigate_page`
  to a URL, back or forward asks first (Allow Once / Allow for This Session / Always Allow `<host>` / Allow All Sites
  for This Session / Always Allow All Sites / Deny; back, forward and `file:` URLs have no host options), unless the
  host is allowed for the session or in `browser.allowedHosts`, or all sites are (the session's all-sites grant or `*`
  in `browser.allowedHosts`, which also cover `file:` URLs and back and forward; #269) (navigation a
  click, form or redirect causes is not checked); `run_playwright_code` shows all of the code (at most 3,000
  characters; code naming `context`, `browser`, `goto`, `newPage` and the like, or building property names from
  strings, is refused) with a warning that page code may still reach the browser's other pages, and asks (Run Once /
  Allow for This Session / Always Allow / Deny) unless allowed; a `deferredResultId` is accepted only from the session
  and page that started the run. Only http, https and `file:` URLs inside the session's roots open, and dialog file
  uploads come only from the roots; in a remote window neither `file:` URLs nor uploads are allowed (the browser runs
  locally, the roots on the remote machine). The grant settings are read from user settings only. Each agent-opened
  page is pinned (VS Code opens it as a preview tab another page would replace) and closes when its session's agent
  process ends or the window closes; a page that finishes opening after its session ended is closed, and grants
  answered after the end are dropped; shared pages stay open. Screenshots also show in the chat as inline image cards.
  Tool groups are read at every MCP request, so turning one off takes effect at the agent's next call.

## 9. Phase plan

| Phase | File | Outcome |
| --- | --- | --- |
| 1 | `01-scaffold-acp-connection.md` | Extension skeleton, harness registry, ACP connection, client handlers, protocol traffic log, mock agent |
| 2 | `02-session-model.md` | SessionStore, v1/v2 adapters, state derivation, subagents, plans, usage, config, modified-file tracking, persistence of records |
| 3 | `03-sessions-panel.md` | Sessions TreeView, collapsed/expanded rows, config QuickPicks, click routing, session commands |
| 4 | `04-session-info-panel.md` | Info TreeView (branch, plans, files, subagents), drill-in & back |
| 5 | `05-git-and-diff-links.md` | GitService, base-ref recording, merge-base, all link actions & context menus, GitLens/built-in graph |
| 6 | `06-chat-view.md` | Chat webview per session, transcript rendering, prompt input, permissions/elicitation, links out |
| 7 | `07-new-session-worktrees-management.md` | New Session flow incl. new worktree, worktree cleanup, archive/group/filter (Pin removed, #102), attention signals |
| 8 | `08-reconnect-and-hardening.md` | Reconnect after reload, transcript cache, error handling, packaging, docs |

Each phase must leave the extension buildable, lint-clean, with passing tests, and must update
`docs/STATUS.md` with what was built, what deviated from this spec, and open questions.

## 10. Glossary

- **Harness** — the agent program speaking ACP (Claude Agent adapter, codex-acp, Antigravity ACP server …).
- **Session** — an ACP session (top-level) owned by this extension.
- **Subagent** — an ACP child session announced via `subagent_update`.
- **Merge-base** — common ancestor of the session branch and its recorded base branch.
