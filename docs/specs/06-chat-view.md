# Phase 6 — Chat view (editor tab per session)

## Before you start

Read `docs/specs/00-overview.md` (§6.3, §3.3, §3.4, §3.5) and `docs/STATUS.md`. Read the ACP docs on
Content, Tool Calls, Slash Commands, Elicitation and the permission request schema.

## Goal

Double-click (or Open Chat) on any session or subagent opens a webview editor tab with its rendered
transcript; top-level sessions can be prompted; permissions and elicitations are answered inline;
transcript items link out to files, per-edit diffs and other sessions' chats.

## Requirements

### 1. ChatPanelManager

- `open(sessionId)`: create or reveal a `WebviewPanel` (viewType `sunbeam.chat`), one per id,
  in the active editor group (configurable later). `reveal(sessionId, {preserveFocus})` only if it
  exists (used by "follow selection" in both panels).
- Tab title = session title (updates live); `iconPath` = harness icon (fallback codicon).
- `WebviewPanelSerializer` restores tabs after reload (shows "disconnected" until phase 8 reconnects).
- `retainContextWhenHidden: false`; the webview gets a full state snapshot on (re)load and
  incremental patches after, so hidden tabs cost nothing.

### 2. Webview app

- Framework-light (plain TS + lit or Preact; bundle with esbuild). Strict CSP with nonce, no remote
  resources, `localResourceRoots` limited to the extension's media folder.
- Theme with VS Code CSS variables and codicons (`@vscode/codicons`). Use `@vscode-elements` or
  equivalent native-looking components if helpful.
- Render items in order:
  - User message. A generated prompt (#231) shows collapsed under its name, with a ▸/▾ toggle: the library prompt
    the slash-command fallback sent (#223), the review prompt of Sunbeam: Review, and a fix of review findings
    ("Fix review finding", "Fix N review findings"; #164). Its attachments and images stay visible. The name is kept
    in the transcript cache; a prompt the agent replays (`session/load`) shows expanded, as typed. Jumping to the
    message (search) opens it. Queued generated prompts handed back to the composer (cancel, disconnect) become
    plain draft text and lose their name: sent again, they show expanded.
  - Agent message (markdown → sanitized HTML, code blocks with copy button; #69: fenced code with a
    known language tag is syntax-highlighted, LaTeX renders as MathML, Mermaid fences render as diagrams, each
    with the source on copy);
    thought (collapsed block, like Claude.ai's; #293): while the agent thinks (the thought is the latest item of a
    running turn) its line shows the latest finished sentence so far (markdown dropped, one line; "Thinking…" before
    any text), and the lightbulb rotates around its vertical axis (not with reduced motion). Once done the line
    reads `Thought for 12s` (`1m 5s`; from its first to its latest chunk), or `Thought` when the timing is not known
    (replayed history). The bulb uses the theme's `editorLightBulb.foreground` (yellow). Click to expand the text.
  - Tool call card: kind icon, title, status (pending/in progress/completed/failed/cancelled),
    collapsible body, **collapsed by default** (#30), with content blocks: text/markdown, **diff**
    (compact inline unified diff + "Open diff" link), **terminal output** (monospace, ANSI colors,
    streamed, exit status), **file cards** (#187, see below). The user's open/closed choice survives updates. A
    collapsed card is one line: the title is cut off with an ellipsis, and its tooltip shows the full title. An
    open card shows the full title (#48).
    Tool call cards have the chat's background (`editor.background`) and a 1px outline in the theme's
    `panel.border` color, and so do answered permission cards (#162). Other cards (pending permission,
    elicitation, plan) keep the widget background (#57).
  - Shell tool calls (#112): an `execute` tool call with a command (`rawInput.command`, a string or a Codex argv) is
    titled with the agent's description (Claude Agent's `description` / `command_description`), else the command's
    first line (`…` when it has more). Its body starts with the command as highlighted bash with a Copy button; a
    heredoc body fed to a known program is highlighted in that language: Python (`python`, `python3`, `uv run
    python`), JavaScript/TypeScript (`node`, `deno`, `bun`, `npx tsx`), Ruby, Perl, SQL (`psql`, `sqlite3`), and
    `cat`/`tee` to a file by its extension. The description's echo as a text block is not repeated.
  - Changed files of a shell command (#112, setting `sunbeam.chat.trackShellChanges`, on by default): around each
    live `execute` tool call, a snapshot of each git repository in the session's roots (a tree written through a
    temporary copy of the index: the index, HEAD, refs and stash are untouched) before and after. The card lists
    the files that differ ("Changed N files", A/M/D) with "Open diff": exactly the command's change, the working
    file on the right while it still matches. Outside git (including a folder its repository ignores), a recursive
    file watcher lists the changed files (no diff; `.git/` and `node_modules/` ignored). Everything that changed in
    between is credited to the command; when another command ran in the same repository or folder at the same time,
    the card adds "may include changes from another command". The files join Modified Files (source `shell`) and the
    turn's walkthrough.
  - Tool call lines (#81, #118, #233): with `sunbeam.chat.showToolCalls` on (the default), each run of consecutive
    tool calls and permission requests (#162; any other item ends a run, except walkthroughs and plan cards hidden
    by their toggle, #122) is one line before the run instead of its cards. While a tool call runs, the line shows
    its title, cut to fit with an ellipsis, and the next one replaces it; a permission request waiting for an
    answer with no tool call under way shows its title instead, with a shield icon and no spinner. When none runs,
    the line shows the counts: "5 tool calls, 2 permissions, 1 failure" ("1 tool call", "1 permission",
    "2 failures"; parts that are zero are left out). Failed tool calls and answered permission requests fold into
    the line like the rest; pending permission requests keep their card.
  - Each line is a toggle with a chevron (▸ collapsed, ▾ expanded), focusable, Enter (keydown) and Space (keyup)
    toggle it once as on a native button, `aria-expanded` set. Expanded, the run's cards show under it in order,
    each collapsed and individually expandable. A running group can be expanded; new tool calls join it live.
    Groups start collapsed; their state is kept like a card's open state (across re-renders while the chat is
    open, reset when it is reopened). Revealing a folded tool card (walkthrough command, search) opens the group
    and scrolls to the card.
  - Hidden tool calls (#231): with the setting off, tool calls leave no trace, like hidden walkthroughs and plans:
    no line, failed and running ones included; answered permission requests hide with them, pending ones keep their
    card. Revealing a hidden tool card shows that card only, until the setting changes. The setting applies at once
    to the whole history of every open chat.
  - Plan snapshot cards when plans change (collapsed by default; latest expanded). Hidden with the plan toggle (#122).
  - `session_message` items: "↘ from \<sender title>" / "↗ to \<recipient title>" with a link to the
    other session's chat; subagent announcements: "Started subagent \<title>" with link. A message between a
    session and one of its subagents (#260) is collapsible like a tool call and collapsed by default: the
    "↘ from / ↗ to \<title>" line is its summary, the text its body; its open state is kept like a card's.
  - Notices and compaction status lines; errors and stop reasons (`max_tokens`, `refusal`, …).
  - Walkthrough card (#73) after the last item of each turn that changed files, ran commands or completed plan
    steps, built only from what the session recorded (nothing is asked of the agent). It also shows for cancelled or
    failed turns. Chat-only turns and replayed history (`session/load`) get none. The summary line reads
    `Walkthrough · 3 files changed · 2 commands (1 failed) · 1 step done · +$0.12`. Sections: Files changed (the
    turn's tool-call evidence, as for Modified Files; click → diff vs merge-base), Commands (`execute` tool calls
    with their exit status; click → reveal the tool card), Steps completed (checklist entries completed during the
    turn), Subagents (started during the turn; link to their chat), then `Cost +$0.12 · Context 53k / 200k (+12k)`.
    The cost difference shows `—` when either end is unknown (never `$0`). The context difference can be negative
    after compaction. Open by default, collapsed when it has more than 8 rows. A subagent's turns get their own
    walkthroughs in its chat. The summary is stored on the turn-end item, so the transcript cache keeps it.
- Virtualize or window the list for long transcripts (>2k items stays smooth).
- Follow new content (#30): while the list is scrolled to the bottom, anything that makes it taller
  keeps it at the bottom. Scrolling up stops following; scrolling back to the bottom resumes it.
- Header: title, state pill, harness · model, usage mini-bar; buttons: Cancel (when running and
  allowed), Show/Hide tool calls (#81), Show/Hide walkthroughs (#120), Show/Hide plans (#122), Open Info (selects
  session in panels), Open Protocol Log. The tool-call button toggles `sunbeam.chat.showToolCalls` (in the scope
  where it is set) and shows its state: `eye` with "Hide tool calls" while shown, `eye-closed` with "Show tool calls"
  while hidden, a highlight and `aria-pressed`. The walkthrough button does the same for
  `sunbeam.chat.showWalkthroughs` and the plan button for `sunbeam.chat.showPlans` (both default on): hidden cards
  leave no placeholder, in every open chat; Session Info keeps the plan. Turned back on, every walkthrough or plan
  card shows collapsed; cards that arrive later follow their usual rule. Their icons (#122) are inline 16×16 SVGs in
  `currentColor`, drawn like codicons: a walking man and a checklist, each crossed out with a slash while hidden.
- Tooltips (#108, #120, #125): every button has a tooltip. Native `title` tooltips never show in the webview, so the
  chat draws them (#125): a button's `title` moves to `data-tooltip` as soon as it is set (no native tooltip doubles
  it; an icon-only button without a label gets its `aria-label`), and hovering it shows the text like VS Code's hovers:
  theme hover colors and border, after 0.5 s (at once when moving from one button to the next), below the button or
  above it near the bottom edge, inside the window. It follows the button's text, and hides on leave, click, wheel,
  Escape, when the list scrolls its button, or when the button goes away. Buttons only, on mouse hover only; links
  keep their native `title`. The header and composer are built once and updated in place (a part is rebuilt only
  when what it shows changes), so a tooltip stays up while a turn streams (updates arrive every 30 ms).
- Header settings (#37): Model, Thought Level, Mode and Speed (#88), for the categories the node exposes, with the
  same values as the Sessions panel rows (Model shows the model in use). On a connected top-level
  session each is a button that opens the Sessions panel's QuickPick (`sunbeam.changeSetting`);
  subagents and disconnected sessions show them as text. When the node has a Model setting, the
  subtitle shows only the harness. They sit on the harness row (#40), compact and without a border, with
  short labels: `Claude Agent · Model: Opus 5.5 ▾ · Thought: High ▾ · Mode: Ask ▾`; the row wraps
  on narrow tabs. Tooltips and screen-reader labels use the full names. Both views read the store,
  so a change made in either, or reported by the agent (`config_option_update`,
  `current_mode_update`), shows in both. A boolean option (Claude Agent's `fast`) flips with one click instead of
  the On/Off QuickPick (#88).
- Prompt suggestions (#88, #291): grey text in the input (its placeholder, in place of the usual one), the caret at
  the start, while the input is empty and the session is idle and connected, as in other harnesses' chat inputs.
  Tab puts the text into the input with the caret at its end, for editing (not sent); any other input replaces the
  grey text, and Enter on the empty input sends nothing. The agent's first suggestion shows; Alt+] / Alt+[ (by key
  position, so Option works on macOS) show the next / previous of its first 6, wrapping around. Long ones wrap and
  the input grows to fit (capped like typed text). It shows again when the input is emptied; hidden after Send
  until the agent's next list (which starts at its first), for subagents, temporary and delegate sessions, and when
  `sunbeam.chat.promptSuggestions` is off.

### 3. Links out (webview → `postMessage` → extension → `LinkService`)

- Tool-call `locations` (`path`, `line`) → open file at line (`selection` range).
- Diff content → `openEditDiff`: `vscode.diff` of two read-only virtual docs (`sunbeam-edit:` URIs
  holding `oldText` / `newText`), titled `<file> (edit by <session title>)`; new file → empty left.
- File paths in tool titles that resolve to files → open file.
- Subagent / session links → `ChatPanelManager.open(otherId)`.
- Walkthrough files (#73) → `openFileDiff` (diff vs merge-base, as in Modified Files); the webview sends the item id
  and index, and the host resolves the path.
- File card actions (#187) → `fileAction` with the item id, card index and action; the host resolves the block
  from the transcript and checks the path against the roots again.
- Never let the webview open arbitrary URIs; validate every message (type + session ownership).

### 4. Prompting (top-level sessions only)

- Multi-line input; Enter sends, Shift+Enter newline; disabled with a reason when disconnected.
- Slash-command completion from `available_commands_update` (name, description, input hint) (#80):
  - Typing `/` lists the commands whose name contains what was typed after it, anywhere in the name: exact match,
    then prefix, then a match at a word start (after `-`, `_`, `:`), then any other; alphabetical within each
    group. A description matches too (at a word start, two or more characters), ranked last. Matched characters
    are highlighted.
  - The popup shows a scrollable list of names on the left and a details pane on the right with the selected
    command's full description, its input hint and, for settings commands, the current value. The pane follows the
    keyboard selection (Arrow Up/Down) and the mouse. Below about 420 px the pane moves below the list. The list is
    a `listbox`; the selected option is described by the pane (`aria-describedby`).
  - After `/<name>` and a space: a settings command (below) lists the values of its config option (on/off for a boolean
    one), the current one marked. Enter or a click applies the value at once as a config change, idle or not, with
    an info notice; no prompt is sent. Tab only inserts it. Any other command shows its input hint greyed out in
    the input until something is typed. ACP gives commands only an unstructured hint (v1 `input.hint`, v2
    `{type: "text", hint}`), so there is no list for their arguments.
- Button row (#91): one row under the input. Tool buttons sit on the left: Attach a file (paper clip, codicon
  `attach`) and Slash commands (a "/" drawn as text, since codicons have no slash glyph); later buttons join them.
  Send (paper plane) is at the right end. There is no button beside the input. The slash button replaces the input
  with `/` and opens the full command list; it is disabled while the agent has no commands. While a turn runs and
  nothing is typed or attached, Send becomes Stop (`debug-stop`, "Stop the turn"), which cancels the turn; once
  something is typed it is Send again and queues the prompt.
- `@file` mention: typing `@` (or the paper-clip button) opens a QuickPick of workspace files → attached as ACP
  resource link content blocks
  (only if the agent's prompt capabilities allow embedded context/resource links; otherwise plain
  path text).
- `@browser` (#71): when the browser tools work (overview §8), the `@` QuickPick starts with **Browser page…**: a
  QuickPick of the pages VS Code's integrated browser shares with agents, then the page's screenshot (an image chip)
  and a text attachment with its title, URL and console errors (newest 20, from Playwright's
  `page.consoleMessages()`), plus its page id when the page belongs to this session.
- Images (#59): a pasted image (`Cmd/Ctrl+V`) or an image dropped onto the composer becomes a removable chip with a
  thumbnail and is sent as an ACP `image` block. Only when the agent advertises `image` (v1
  `promptCapabilities.image`, v2 `session.prompt.image`); otherwise the image is refused with a notice under the
  composer. Accepted: PNG, JPEG, GIF, WebP (no SVG). Images wider or taller than 2000 px are resized in the webview;
  anything whose base64 is still over 5 MB (about 3.75 MB of image data) is re-encoded as JPEG, else refused; at
  most 10 images per prompt. A clipboard that also holds text (a table from Excel, a file copied in Finder) pastes
  the text only; `Shift+Cmd+V` (macOS) / `Shift+Ctrl+V` attaches its images instead (#145). A prompt with no text
  whose images the agent no longer accepts is not sent; a notice says so (#145). Files dragged from the Explorer
  or an editor tab: image files become image attachments (with their `file:` URI), other files become file
  references like `@`. Files dropped from outside VS Code: only images.
- Image blocks in the user's own prompts render inline as `data:` images (CSP `img-src data:`, accepted types
  only); clicking one opens it in VS Code's image preview (a temp file in the private folder of file cards, #145). The
  transcript cache keeps no image data: after a reload an image shows as a placeholder with its type and size.
- File cards (#187): `image`, `resource_link` and embedded `resource` blocks in tool calls, agent and thought
  messages are cards, not text. In a message each card sits where its block came in the stream, at the end of the
  paragraph, list or code block it falls in, so it never splits one (the adapter records the block's offset in the
  message text; attachments cached before #187 have none and keep the old rendering). A card shows a type icon, the
  name, size and MIME type when known, the path (relative to the session folder inside it) or URI, an image
  thumbnail, and small embedded text in a collapsed "Content" section. Actions, by source:
  - local file (`file:` URI): Preview (images in VS Code's image preview, Markdown in the Markdown preview, other
    files in a preview tab), Open in Editor, Open to the Side, Save As…, Reveal in Explorer (outside the workspace
    folders it offers the file manager instead), Reveal in File Manager, Copy Path. The name and the thumbnail run
    Preview. A file that is gone is flagged Missing and only offers Copy Path.
  - embedded content (text, blob or image data): Preview, Open, Open to the Side (written to
    `<hash>/<name>` in a private, owner-only `mkdtemp` folder `<tmpdir>/sunbeam-files-XXXXXX`, created exclusively and
    removed on shutdown) and Save As. After a reload the data is not kept: the card says so and
    has no actions.
  - video (#189): `.mp4`, `.webm`, `.mov`, `.m4v` or a `video/*` MIME type (animated GIF and WebP stay images), as a
    local file or embedded: a card only (video icon, its type also when only the extension tells it), no player in
    the chat. Preview and Open play it in VS Code's built-in video preview (embedded video through the temporary copy,
    named with its type's extension when it has none). `.mov` and `.m4v`, which that preview does not play, also offer
    Open in Default App (the system's player): only when both the path and its resolved target have one of those
    extensions, handing the system the resolved path, and never in remote windows. A local video only its MIME type
    tells opens in the video preview by its editor id (`vscode.openWith`).
  - audio (#188): an ACP `audio` block (embedded, named `audio.<ext>` by its type), or `.mp3`, `.wav`, `.ogg`, `.oga`,
    `.opus`, `.m4a`, `.aac`, `.flac` or an `audio/*` MIME type as a local file or embedded resource: a card with the
    `music` icon and a compact native player (`<audio controls>`, never played automatically, `preload="none"`) for embedded
    audio and local files inside the session's folders within `sunbeam.chat.inlineContentLimit`. Its data reaches the
    webview by key like an image's, as a `data:` URI of an accepted audio type (CSP `media-src data:`). Larger audio
    is flagged "Too large to show"; audio outside the folders, remote links and types the chat does not play get no
    player. Preview and Open use VS Code's built-in audio preview (`*.mp3`, `*.wav`, `*.ogg`, `*.oga`; by editor id
    when only the MIME type tells); `.opus`, `.m4a`, `.aac` and `.flac` also offer Open in Default App under the same
    rules as video. Save As as for other files. Audio is never read from files that usually hold secrets (also through
    a symlink). Audio data, and the blobs of embedded image, audio and video resources, are not cached: after a reload
    the card says "Not kept". Text-only consumers and user message chips read `[audio]`.
  - http(s) link: Open in Browser (`vscode.env.openExternal`, only on click; never fetched) and Copy Link. Any other
    URI: Copy URI. So are network locations (#209): a `file:` URI naming a host other than `localhost`, and UNC or
    `//`-prefixed paths (also once converted); they are never stat-ed or read.
  - Cards point to the file and keep no copy. Files outside the session's roots (cwd + additional directories)
    are flagged "Outside session folders", get no thumbnail, and Preview, Open and Reveal ask first (a modal, once
    per item and path, #210: a card whose content is replaced asks again; Save As and Copy Path do not ask). An action
    carries what the card showed (kind plus path, URI, or content hash and name); if the card now resolves to
    something else or is gone, it is refused with a status bar note. Nothing outside the roots is looked at
    automatically (#209): such a card shows only the size the agent reported and no Missing flag until the user acts
    on it (confirms opening it, or Save As); from then on (per path, for the window) it is checked like a file
    inside. Opening asks before the file system is touched; a path inside the roots is re-checked with symlinks
    resolved before opening.
  - Inline limit: `sunbeam.chat.inlineContentLimit` (MB, default 5, the #59 image limit, measured as base64). Larger
    images get no thumbnail and larger embedded text is not shown inline; the card is flagged "Too large to show" and
    keeps its actions. Only such cards are flagged: an image inside the session's folders, embedded image data or
    embedded text. Other files (a PDF, an archive, a non-image blob) are never shown inline and get no flag (#211).
  - `send_file` (Sunbeam MCP server, `uiControl` group): an agent shows existing files (absolute or relative to the
    session folder, at most 20, files outside the folders allowed) with an optional caption. Sunbeam inserts a
    transcript item right after the `send_file` tool call (a call of the current turn named `send_file` or
    `…__send_file`, or titled "Send file to the user", still pending or in progress, without files yet; else at the
    end), drawn like an
    agent message with the caption and the cards. Sunbeam keeps these items itself: they are in the transcript
    cache, and a history replay puts each back after its tool call (or at the end).
  - `send_file` previews (#241): `send_file` cards show their content inline without a click, stacked in the order
    sent; other file cards keep the thumbnail and "Content" section above. Images: a large preview as wide as the
    chat column allows (not scaled up), up to 400 px high, that runs Preview on click. Markdown: rendered, cut off at
    400 px once it is longer than 20 lines or 2,000 characters, with "Show more" / "Show less". Text and code (by
    extension or a `text/*` or JSON MIME type): the first 20 lines (at most 4,000 characters) highlighted by
    extension, with "Show more" / "Show less". Expanded or not survives re-renders, not a reload. The host reads at
    most the first 256 KB of a text file (binary content, a NUL byte, is not shown); a longer file (or one that grew
    since its size was read) says that only its start is shown, and its copy button says it copies only that. One
    `send_file` item carries at most 512 KB of preview text and one chat at most 1 MB, newest items first, decided
    by file size before anything is read: cards past that show "Not previewed" and keep their actions. Files that
    usually hold secrets (`.env`, `*.env`, `.envrc`, `.npmrc`, `.pypirc`, `.netrc`, `.pgpass`, `credentials*`,
    `id_rsa`-style keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`) keep only the card, by their
    name and by the name of the file a symlink resolves to. The
    #187/#209/#211 rules hold: only files inside the session's roots (symlinks resolved), within
    `sunbeam.chat.inlineContentLimit` (a larger text file is flagged "Too large to show"), never http(s). SVG, PDF
    and other types keep only the card (PDF #242).
  - HTML previews (#243, `.html`/`.htm` or `text/html`): a static, sanitized render, never a live page. Read and
    budgeted like a text file, capped like Markdown. DOMPurify drops scripts and event handlers; forms, frames,
    embeds, media, `<base>`, `<link>` and `<meta>` go too; every URL attribute is removed, so links keep their text
    but go nowhere. The page's `<style>` elements (CSS ones whose `media` matches the screen) and `style` attributes
    apply through the CSSOM inside a shadow root (never the chat). Only style, grouping (not `@scope`), `@layer`,
    keyframes and nested-declaration rules stay, so `@import`, `@font-face`, `@property` and the like go; so do rules
    aimed at the shadow host and any URL or image function but a single `data:` URL, also in a `var()` shorthand.
    `html`, `:root` and `body` selectors match the preview, which is painted like a page (light by default).
    The chat's CSS clips the preview's host, so nothing the page draws (fixed positioning included) can
    cover the chat.
    A shown `<img>` (not in a comment, `<template>`, `<script>` or `<noscript>`) with a relative `src` shows the
    image next to the HTML file when it is inside the session's roots, an
    inline image type and within the limit, its data taken from the same preview budget (at most 16 per preview,
    at most 64 paths looked at); one that does not fit the budget is left out alone, so other previews keep theirs.
    Other images (remote, outside, too large) show an empty frame. The chat's CSP is unchanged and stays the
    backstop.
- "Add Selection to Chat" (editor context menu, `Alt+K` with a selection, #62, #314): sends the current selection
  as an embedded resource to a connected session's chat:
  1. A local file goes to a session whose working folder or additional directories contain it. When one matching
     folder contains another (a worktree inside the main checkout), only the sessions with the deepest one count.
     Temporary and delegate sessions, which have no composer, do not count.
     Among several: the last active chat tab's session (its parent for a subagent tab), else the session selected in
     the Sessions panel, else a QuickPick of the matching sessions.
  2. When no session's folders contain the file, and for untitled and virtual documents: the last active chat tab's
     session, else the selected one, whichever is connected first; else the only connected session, else a QuickPick
     of all of them.
- Keyboard (#62):
  - `Cmd+Esc` / `Ctrl+Esc` ("Toggle Focus Between Editor and Chat") goes from anywhere to the last active chat tab
    (else the selected session's chat), opening it if it is closed. From a chat tab it goes back to the last text
    editor.
  - `ArrowUp` with the caret on the input's first line recalls the previous prompt of the session. `ArrowDown` on
    the last line goes forward, and past the newest prompt restores the draft that was being typed. The prompts
    come from the session's transcript (user messages, blank ones and repeats in a row dropped, at most 100), so
    the history survives reloads through replay or the cache. Settings commands are notices, not prompts, and are
    not in it. While the completion list is open, the arrow keys move in the list.
  - The history button (codicon `history`, "Previous prompts") in the button row, after Attach and `/`, opens the
    same prompts as a scrollable list in the completion popup, without the details pane: newest first, up to three
    lines per prompt (full text in the tooltip). The text in the input filters it (substring, any case, matches
    highlighted) and typing keeps it open; "No matching prompts" when nothing matches. Arrow keys move, Enter, Tab
    or a click replace the input with the prompt without sending it; Escape or the button again closes it. It is
    disabled while the session has no prompts or the composer is disabled.
- Prompt editor (#94, #97): the Edit button (codicon `edit`, "Edit the prompt in an editor"), last in the button
  row after History, opens the composer's text in the prompt editor: a webview tab of its own (viewType
  `sunbeam.promptEditor`, title "Prompt: \<session title>") in the chat's editor group, just right of the chat tab.
  One per session: Edit again reveals it and keeps its text. The button is disabled while the composer is disabled.
  - Editor: CodeMirror 6 with line wrapping, undo history and the theme's colors and editor font. VS Code's find
    widget searches it.
  - Toolbar: a format list, **Plain text** or **Markdown**. The choice is saved in `sunbeam.chat.promptFormat` and
    the next editor starts with it; switching never changes the text. Markdown adds highlighting, list and quote
    continuation on Enter, and buttons for Bold (`Cmd/Ctrl+B`), Italic (`Cmd/Ctrl+I`), Heading, Bulleted list,
    Numbered list, Code (backticks, or a fence for several lines), Link and Quote; each toggles off again. A Preview
    toggle renders the text with the chat's Markdown renderer. Plain text hides the buttons and Preview.
  - Bottom bar: **Send** (`Cmd/Ctrl+Enter`) sends the text like the composer's Send (with the composer's attachments;
    queued while a turn runs; settings commands apply at once), empties the composer, closes the editor and shows
    the chat. While the session is disconnected or gone, Send is disabled and the reason is shown. **Cancel**, or
    closing the tab, discards the editor's text without a question; the composer keeps the text it had when Edit was
    clicked (put back if the hidden chat dropped it).
  - The text and the format survive hiding the tab and a window reload (webview state and serializer).
  - VS Code also receives every key pressed in a webview: keybindings scoped to the editor
    (`activeWebviewPanelId == 'sunbeam.promptEditor'`) swallow `Cmd/Ctrl+B`, `+I`, `+Enter`, `+Z`, `+Shift+Z` and
    `Ctrl+Y` there, so the side bar does not toggle and the workbench's undo does not run too.
  - `Shift+Tab` in the input switches to the next mode (the `mode` config option, else legacy modes, wrapping
    around) when connected and the mode has two or more choices. Otherwise it moves the focus back as usual.
  - `Escape` anywhere in the chat closes the completion list if it is open. Otherwise it cancels the running turn,
    like Stop, so queued prompts go back into the input.
- Dictation (#89, #128): a mic button (codicon `mic`) after Edit in the composer's button row and in the prompt
  editor's toolbar (also in plain-text mode). It uses the operating system's dictation, which types into the focused
  text field: the button focuses the draft's input (the cursor where it was) and asks the host to start it. No editor
  or window opens, and Sunbeam never handles audio (webviews get no microphone; VS Code's speech engine is not
  exposed to extensions). The text lands in the draft as the user speaks and is never sent by the mic.
  - macOS: the host clicks the frontmost app's **Start Dictation** menu item (AppKit adds it to the Edit menu) via
    System Events (`osascript`), whatever dictation shortcut is set. This needs VS Code to be allowed under Privacy &
    Security → Accessibility (macOS asks for Automation of System Events the first time). Only the English item name
    is matched.
  - Windows: the host presses Win+H (voice typing) through a windowless PowerShell call.
  - Linux and others: no built-in dictation.
  - When the start fails, a notice says how to start dictation by hand (shortcut, Edit → Start Dictation, Win+H):
    without permission it offers "Open Accessibility Settings", without the menu item "Open Keyboard Settings"
    (Dictation off). Nothing else changes.
  - The composer's mic is disabled with the composer (e.g. disconnected): with the input disabled the dictation
    would have nowhere to type.
  - The composer's draft and cursor survive hiding the chat tab (webview state).
- Reset session (#180): a button (codicon `refresh`, "Reset session: a new session takes this one's place") right of
  the mic in the composer's button row, for any agent. It replaces the session as `/clear` does for agents that
  refuse it (#178, overview §6.3): same harness, folder, preset, title, group and settings; the old one is closed and
  archived; the tab, list place and selection follow the new one. No confirmation; no prompt and no startup
  command is sent. A running turn is stopped once the new session is up (a failed launch changes nothing); queued
  prompts, and anything submitted to the old session while it closes, move to the new session, and the composer's
  draft (text and attachments) goes to the new session's composer. Disabled with the composer, and while the new
  session starts (reason "Starting a new session in place of this one…"; the queue cannot be edited meanwhile);
  temporary and delegate sessions have no composer.
- IDE actions (#61): entry points elsewhere in VS Code that attach context to a session's composer and draft a
  prompt there; nothing is sent (`src/chat/ideActions.ts`, formatting in `ideContext.ts`). The draft is set only
  when the composer is empty, so text being written is kept; the chips are added either way.
  - **Fix with Sunbeam**: a quick fix (lightbulb and Problems view) on each error and warning (not info or hints),
    titled `Fix with Sunbeam: <message>` when several problems share the range. It attaches `<path>:<line> (error)`:
    severity, source and code, message, `at <path>:<line>:<col>-<line>:<col>` and the code three lines around the
    range with line numbers. Draft: "Fix this problem."
  - **Add to Chat** in the Source Control context menu (git, any group but Merge Changes; several selected files →
    one chip each): `<path> (diff)` with `git diff HEAD -- <file>` (staged and unstaged), or `<path> (new file)` with
    the content of an untracked file (or any file before the first commit). A file without changes gets a notice.
    No draft.
  - **Resolve Merge Conflicts with Sunbeam**: on the Merge Changes group header (inline and menu: all its files), on
    each file in it, and in the editor title while the active file has a complete conflict block (context key
    `sunbeam.editorHasConflicts`, re-checked 300 ms after typing). Attaches `<path> (conflicts)` with the content
    and drafts "Resolve the merge conflicts in these files, keeping both sides' intent. Explain any choice that
    isn't obvious."
  - **Fix Test with Sunbeam** in the Test Explorer context menu of a failed or errored test (`testResultState`):
    attaches `<path>:<line> (test)` with the test's name and source; drafts `Fix the failing test "<label>".` The
    failure message is not included: other extensions' test results are proposed API only.
  - Target session: the chat in use (or its parent session) if it is connected and its folders contain the file;
    else the only such session; else a QuickPick of them. With none, a notice `No connected session works in
    <folder>.` offers **New Session…**, which opens the New Session form on that workspace folder.
  - Embedded text is cut at 100,000 characters.
- Code review (#82, #131, #248): a **Review** button (badged icon `sunbeam-prompt-code-review`, "Review branch") after
  Reset session sends the Review branch prompt at once (#248; it used to open the QuickPick below). The palette's
  **Review Changes…** (`sunbeam.review`) opens a QuickPick: **Review Uncommitted Changes**, **Review Branch Changes vs
  Base** (description `vs <base>`), **Review Commit…** and **Review File…**. The same four are commands
  (`sunbeam.review.uncommitted`, `.branch`, `.commit`, `.file`; palette and Session Info; Review File also in the
  Explorer and editor tab context menus, with the clicked file) that act on the chat in use, else the selected session.
  The button is disabled with the composer; the commands refuse a disconnected session with a notice.
  - **Review Branch Committee** (#248): a button after Review (badged `sunbeam-prompt-organization`, tooltip "Review
    branch with committee (N reviewers)"), the command `sunbeam.review.branchCommittee` (palette; Session Info's
    branch row, inline and in its context menu) and the `//` list send the required **Review branch committee**
    prompt. The session orchestrates: it starts one delegate (#29) per available review preset (`sunbeam.reviewPresets`,
    `{{reviewPresets}}`) with `delegate` and `wait: false`, waits for all with one `get_delegate_result` call
    (`delegateIds`), merges their findings without duplicates (re-reading the code for doubtful or disputed ones; the
    highest severity wins), marks each `Found by: <reviewers>`, lists failed reviewers before the verdict and ends
    the delegates (`end_delegate`; their chats stay). The review prompt every delegate gets is part of the committee
    prompt's body, so it is edited there. The answer uses `{{findings}}`, so it renders as finding cards.
    The button is disabled, with the reason as tooltip, for delegate and temporary sessions, in untrusted workspaces,
    with `sunbeam.mcp.delegation` off, without an available review preset, while disconnected, and when the agent did
    not get the built-in Sunbeam MCP server at its last setup; the command and `//` say the same (with **Manage
    Presets** when no review preset is available; the `//` row is dimmed and Enter or Tab only shows the reason), and
    the button's right-click menu opens Manage Presets (the button is off by `aria-disabled`, so the menu still
    opens). Its turn may start one delegate per review preset (each harness/preset pair once) beyond
    `sunbeam.delegation.maxRunning`; the allowance ends with the turn. Every prompt sent (not steered) whose text
    still contains the current `{{reviewPresets}}` list gets it: the button and command, `//` with Enter, a `//`
    prompt inserted with Tab and sent by hand, and the slash-command fallback. Run With… refuses a prompt that uses
    `{{reviewPresets}}` (a temporary session cannot orchestrate). In the multi-id `get_delegate_result`, replies share
    60,000 characters; a longer one is cut and marked `replyTruncated`, and the prompt tells the orchestrator to fetch
    it alone.
  - What is sent (#131): the action's required Prompt Library prompt (Review uncommitted changes, Review branch,
    Review commit, Review file), with the session's harness override and its variables filled (§4a). The agent's
    own review commands are no longer picked automatically; a harness override such as Codex's
    `/review-branch {{base}}` sends one. It is submitted like Send (queued while a turn runs) and the chat is shown.
  - `{{commit}}` lists the branch's commits since the merge-base (newest first, up to 100) plus
    "Enter a SHA…" (4–40 hex digits). `{{file}}` is the clicked file, else the active (or last used) editor's,
    else a file dialog in the session's folder.
  - Finding cards: the agent's answer after a review prompt (one that used `{{findings}}`, recognized by the block's
    first line, or one starting with `/review…`, `/code-review` or `/security-review`) is split into Markdown and one
    card per finding: Codex's `- [P0–P3] <title> — <path>:<line>[-<end>]` with an indented body, and Claude's
    `<path>:<line> — important|pre_existing|nit — <text>` (first sentence as the title). A card has a severity badge and
    left edge (P0/P1/Important: error color; P2/Pre-existing: warning; P3/Nit: muted), the location (a link when it is
    an existing file in the session's roots; opens at the line) and the body. In top-level sessions (#164) a
    `lightbulb-sparkle` icon button ends the title row (tooltip "Ask agent to fix this finding") and submits "Fix this
    review finding:" with the finding. From two findings, each card also starts its title row with a checkbox (a
    ticked card is highlighted) and a button with the same icon follows the cards: **Fix All** with nothing ticked,
    **Fix Selected (N)** otherwise. It submits the chosen findings in one prompt (one finding: the single-finding
    prompt; several: "Fix these N review findings:" and a numbered list). Until the host answers, the button and
    checkboxes are disabled (a double click sends once); the selection clears when the findings were sent and stays
    when the host refused (stale index, disconnected session). The selection follows each finding's content, so it
    is kept while the transcript re-renders (also while the answer streams), not across a reload. Subagent,
    temporary and delegate chats show no fix actions. Fenced code is never parsed; answers without a recognized
    finding stay plain Markdown. The host resolves clicks from the item id and finding indices (each once, in card
    order) and re-checks the path. Each card carries a fingerprint of its finding's content, sent back with fix
    requests: an unknown index, or a finding that changed since it was rendered (the answer still streaming; for
    Fix All, also a finding added since), refuses the whole request.
- Prompt Library (#131, §4a): `//` as the first non-space characters of the input, or the **Prompt library** button
  (codicon `book`, after the slash button), opens the library in the completion popup: names on the left, the
  description (or the start of the body) and its source on the right, matched like slash commands. Enter sends the
  prompt with the composer's attachments like Send; Tab puts its text into the input. The typed text stays until
  the host has the prompt's text (it may ask for a commit or a file first); a cancelled question leaves it and opens
  the list again, so the next Enter picks the prompt instead of sending `//…`.
- While a turn runs (or waits for the user), the input stays enabled and Send becomes Stop while the input is
  empty (#91). Enter queues the
  prompt with its attachments (only one turn runs at a time). Queued prompts show above the input, oldest first,
  and can be edited (moved back into the input) or removed. When the session is idle again, the oldest is sent, one
  per turn. For v2, the turn ends with the idle `state_update` (the prompt response only acknowledges insertion).
  Cancel and a disconnect put the queued prompts back into the input instead of sending them (#47).
- Settings commands are not queued (#56). `/model <value>`, `/effort <value>`, `/mode <value>` and `/fast on|off`
  typed during a turn are applied at once as a config change, and an info notice says so. This applies only when the
  agent advertises the command, has a config option of that category (model, thought_level, mode, speed), and the
  value names one of its choices. The running turn goes on. Every other slash command queues like a prompt. Over ACP,
  Claude Agent runs other commands only after the turn, or (via `_session/steering`) at once by ending the turn.
- Steering (#84): while a turn runs and the agent can take input into it, a **Steer** button sits directly left of
  Send / Stop, and `Cmd/Ctrl+Enter` in the input steers too; Enter still queues. The prompt editor shows a Steer
  button left of its Send. Both are icon-only, a steering wheel (#101). Steered input goes into the running turn
  without cancelling it and shows as a user message tagged "Steered"; queued prompts stay queued.
  - Capability: v1 needs `_meta.steering.supported` in the initialize response (top level, beside
    `agentCapabilities`), and Steer sends `_session/steering` with `_meta.steering.idleBehavior: "promptRequired"`. v2
    has no such capability: a client may send `session/prompt` in any state, so Steer sends one at once and the
    agent's `user_message` shows it.
  - If the turn ended before the steer arrived (`promptRequired`), the prompt is sent as a normal prompt (queued if
    another turn started). If the agent rejects the steer, the prompt is queued with a warning notice. Without
    steering support, `Cmd/Ctrl+Enter` sends or queues like Enter.
  - A settings command steered during a turn is applied at once, as with Enter (#56).

### 4a. Prompt Library (#131)

- **Prompt:** a name (required, unique per library ignoring case), a description (optional), a default body
  (Markdown) and optional overrides per harness id; a session uses its harness's override when it has text.
- **Sources:**
  - Built-ins: Review uncommitted changes, Review branch, Review commit, Review file and Review branch committee
    (#248) (required: the Review actions send them; editable, not deletable), Review project and Improve prompt
    (#134; optional), and optional prompts for slash commands not every harness runs (#223): Code review, Ultra
    review, Security review, Simplify, Verify, Debug, Init, Recap, Deep research, Grill me and Learn. Built-in ids
    are the slash command names (`review`, `review-branch`, `review-commit`, `review-file`,
    `review-branch-committee`, `review-project`, `code-review`,
    `ultrareview`, `security-review`, `simplify`, `verify`, `debug`, `init`, `recap`, `deep-research`, `grill-me`,
    `learn`, `improve-prompt`); edits stored under a renamed id (`review-uncommitted`) carry over.
  - The user library, in extension state (`sunbeam.promptLibrary`), synced with Settings Sync (`setKeysForSync`).
    An edited built-in is stored whole and keeps the user's text when Sunbeam's default changes; a renamed built-in
    stays stored under its old id (#223). The user's own prompt with an optional built-in's name replaces that
    built-in (#223). **Reset to
    Default** in the editor (with confirmation) discards the edit.
  - Repository prompts: `.sunbeam/prompts/*.md` in each workspace folder, one file per prompt: front matter
    (`name`, `description`) and the default body, then each override after a
    `<!-- sunbeam:override <harness id> -->` line. Watched for changes, including the removal or creation of the
    whole `.sunbeam/prompts` or `.sunbeam` folder (#133). A repository prompt wins a name clash with
    a user-level prompt; replacing a required one works only in a trusted workspace. Unreadable files and
    duplicate names are listed as not used, with the reason. Saving a user-level prompt under the name of an
    active repository prompt (new, or renamed to it) asks first, since the repository prompt hides it in this
    workspace (user decision, #133).
- **Variables:** `{{branch}}`, `{{base}}` (the base branch, else the merge-base SHA), `{{mergeBase}}`,
  `{{commit}}`, `{{file}}` (relative to the session's folder), `{{selection}}` (the editor's selected text),
  `{{findings}}` (the findings-format block; a prompt using it is a review turn), `{{input}}` (#134: the prompt
  editor's text; a prompt using it in its default body or an override is a **transform**, listed in the editor's
  Improve menu and left out of the composer's `//` list), `{{reviewPresets}}` (#248: the available review presets,
  one Markdown list item each with the `delegate` arguments, e.g. ``- Codex · Fast — agent: `codex`, preset:
  `fast` ``; a prompt using it runs only where the session can delegate), `{{parameters}}` (#223: the text after a
  slash command the prompt answers for; empty otherwise; marks nothing) and `{{transcript}}` (#134: the session's
  user and agent messages since the last `/clear`, no tool output or thoughts, the newest 100,000 characters, secrets redacted).
  Missing values are asked for (a commit QuickPick, a file dialog); git variables outside a repository and an empty
  selection stop with a notice. Unknown `{{…}}` are sent as typed.
- **Slash-command fallback (#223, `sunbeam.prompts.slashCommandFallback`, default on):** a `/command` sent from
  the composer or the prompt editor that the session's agent does not advertise (`available_commands_update`,
  compared ignoring case) is answered by the library prompt of that name: a built-in (or the repository prompt
  replacing it) by id, else a prompt whose name becomes the same slug (`Grill me` → `grill-me`; repository before
  user before built-in). Case-insensitive; a `namespace:` prefix is dropped. Transforms never answer. The text
  after the command fills `{{parameters}}`, or is appended as a paragraph when the body does not use it. No match:
  the text is sent as typed. A cancelled question (commit, file) sends nothing and puts the command and its
  attachments back above any draft typed meanwhile; a session's sends start in the order they were made, with or
  without a chat tab. The prompt editor's Send uses it with or without a chat tab; a prompt picked with `//` is sent
  as resolved, without it. `/clear`, `/reset` and `/new` are never replaced (#178). `{{transcript}}` is quoted
  without the findings format, so a prompt quoting a review is no review itself.
- **Temporary sessions (#134):**
  - **Run With…:** right-click on the composer's Review button (`webview/context`, section `review`; also the
    command Run Review With…) or on the prompt editor's Improve button (section `improve`) opens a QuickPick of the
    configured harnesses (the session's first) and their start presets. The Review actions and `//` keep using the
    session itself. #237: for a review, the review presets (`sunbeam.reviewPresets`, Manage Presets) come first, marked
    "review preset"; with exactly one usable review preset Run With… runs on it without asking.
  - The run: the target harness's body (`bodyFor(prompt, target)`), the variables from the original session, in a
    new session in the original's `cwd` and additional directories (base ref and start commit copied), titled
    `<prompt> · <harness>`, with the preset's start options and startup commands. Not forced read-only and never
    in plan mode on purpose; permission requests reach the user. One turn: when it ends, `session/delete` where
    the agent supports it (so it is not in the agent's history or Import Sessions), else `session/close`, and the
    process stops. The chat stays readable (stored transcript, read-only banner "Temporary session for \<original>",
    no composer). It is never reconnected.
  - **Card** in the original chat (chat-only, never sent to the agent), updated in place: "\<harness> is reviewing…"
    (Open · Cancel); "\<harness> is waiting for you" with Answer when the temporary session has a pending request;
    errors (harness not installed, login needed, untrusted workspace, agent stopped, missing marker, …) with the
    message and Open when the session exists; cancelled; interrupted (window reload). A finished review shows
    "Review from \<harness>" with the finding cards of §4 (plain Markdown when the answer has none); their fix
    buttons and Fix All / Fix Selected submit to the original agent. A transform shows its outcome ("Prompt replaced").
    Sunbeam keeps the cards itself: a history replay puts each back at the end of its turn, between the same two
    prompts as before (#136).
  - **Transform (Improve):** Sunbeam appends an instruction to answer inside `<result>…</result>` and takes the text
    from the first line that is just `<result>` to the last line that is just `</result>` (else the first
    `<result>` to the last `</result>`; #139); without one the run fails and the text is left. From
    the click on Improve (before its QuickPicks, #139) until the run ends the editor is read-only with a progress
    label and Cancel; on success the text is replaced as one undoable change. Several transform prompts:
    a QuickPick asks which. Default target: the session's own harness with its defaults.
  - Its cost shows on its own row, never added to the original; it raises no notifications. Closing or deleting
    the original cancels its runs ("Cancelled").

- **Badged prompt icons (#140):** every button that runs a Prompt Library prompt shows its codicon with a small
  4-point sparkle at the top right, cut free of the glyph by a gap; monochrome, so it follows the theme like any
  codicon. They come from Sunbeam's own icon font (`sunbeam-icons.woff`), contributed as `sunbeam-prompt-*` icons
  (`contributes.icons`) and used by the same file in the webviews: the composer's Review button
  (`code-review`), the Review Branch Committee button and command (`organization`, #248), the prompt editor's
  Improve button (`wand`), the Review commands (Review Changes, Review
  Uncommitted Changes, Review Branch Changes vs Base, Review File, Run Review With…: `code-review`; Review Commit:
  `git-commit`), Improve With… (`wand`) and the Review QuickPick choices (`diff`, `git-compare`, `git-commit`,
  `file-code`). Prompt Library management (Add, Edit, Delete, Open Prompt File, the `//` picker, the library
  editor), the finding fix buttons and the IDE actions keep plain codicons. Tooltips are unchanged. VS Code draws command
  icons only in toolbars and inline actions, so natively the badge shows on Session Info's inline review buttons;
  context menus and the Command Palette show text.
- **Prompt Library view** (`sunbeam.prompts`, under AI Sessions): every prompt with its source (lock icon for
  required ones; replaced built-ins crossed out) and the files not used. Click or Edit opens the editor; Add Prompt
  in the title; Delete (not for required prompts) asks first, and a repository prompt's file goes to the trash;
  Open Prompt File for repository prompts. Grouped by source by default (#146): Built-in, User, Repository, then
  Not used (empty groups hidden; the row tags then leave out the plain source). A title-bar button switches between
  the groups and a flat list; the choice is kept per workspace.
- **Editor** (webview `sunbeam.promptLibraryEditor`, user decision #131): name, description, "Save to" User or
  Repository for a new prompt, tabs for Default and each override (Add override for… lists the configured
  harnesses), a CodeMirror Markdown editor, the variables (click inserts), and Reset to Default (built-ins),
  Cancel, Save (`Cmd/Ctrl+S`). Save checks the name and that the default body is not empty.

### 5. Permissions & elicitation (replace the phase-1 QuickPick broker)

- Permission request → card in the requesting session's transcript showing tool call title/kind,
  rawInput summary, and one button per option (`allow_once`, `allow_always`, `reject_once`,
  `reject_always` with distinct styling). Card resolves to the chosen option label.
- Answered permission cards (#162) are treated like tool call cards: compact, collapsed by default to one line
  (shield, title cut to fit with the full title on hover, outcome), expanding to the tool title, description and
  input summary; a plain row without a chevron when there are no details. Their open state survives updates. With
  tool calls hidden they join the surrounding run (see Hidden tool calls).
- If the chat tab isn't open: the request still shows in the transcript, the session goes
  `requires_action`, and the attention system (phase 7) notifies; notification "Open" opens the tab
  scrolled to the card. Provide a fallback command "Respond to Pending Request…" (QuickPick) for
  keyboard users.
- Requests from subagents appear in the subagent's transcript (and are answerable there — responses
  to agent requests are allowed for children).
- Async questions (#84, Codex ACP): an elicitation marked `_meta.codex.delivery: "async"` does not block the
  turn, and the agent steers the answer into it itself. While the turn runs, the session stays `running`; if the
  question is still open when the turn ends, the session becomes `requires_action` and notifies as usual. Stop and
  the end of a turn leave the card open; only a disconnect or closing the session cancels it. Prompts are not held
  back by an open async question.
- Elicitation form mode → render the JSON-schema form (string/number/boolean/enum); URL mode →
  "Open link" button using `vscode.env.openExternal` after a confirm. Accept/Decline/Cancel.
- Answered elicitation cards (#95) collapse to the question and its outcome; expanding shows each question (field
  title and description) with the answer (option labels, Yes/No, selections comma-separated; `—` when empty). URL
  mode shows the requested URL. Declined or cancelled cards list the questions without answers; cards cached
  before answers were stored say "Answers not recorded." Accepted answers are kept on the interaction and in the
  transcript cache. The open/closed state survives transcript updates.
- Turn cancellation answers pending requests with `cancelled`.

### 6. Subagent tabs

Read-only banner: "Subagent of \<parent title> — read-only". No input box. Cancel button only if
`capabilities.cancel`. Link "Open parent chat".

## Out of scope

Diff-editor approvals for edits (deferred), forking.

## Acceptance criteria

- Integration tests (mock agent): double-click opens tab; second double-click reveals same tab;
  streaming chunks render in order; tool call status transitions; terminal output streams; location
  link opens file at line (assert active editor + selection); edit-diff link opens a diff tab with
  virtual docs; subagent link opens the child tab; permission card answers the request with the
  correct optionId; elicitation round-trip; subagent tab has no input; serializer restores tabs.
- Manual check documented in `docs/STATUS.md` with all three real harnesses.
