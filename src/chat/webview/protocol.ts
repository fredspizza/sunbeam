/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * Messages between the chat webview and the extension host (types only, shared by both sides). The host
 * sends a full snapshot when the webview (re)loads and incremental updates after; the webview sends user
 * intents, which the host validates before acting (overview §6.3: the webview never opens URIs itself).
 */

// ---------------- view model (host → webview) ----------------

interface ChatHeader {
  title: string;
  /** Codicon id (may end in `~spin`) and the state in words (overview §6.4). */
  statusIcon: string;
  statusColor: string;
  statusLabel: string;
  /** `Claude Agent · claude-sonnet` */
  subtitle: string;
  usage?: { used: number; size: number; text: string } | undefined;
  /** Model, Thought Level and Mode the agent exposes (#37); clicking one changes it when `editable`. */
  settings: HeaderSetting[];
  canCancel: boolean;
  /** Subagent tabs: "Subagent of <parent> — read-only". */
  subagentOf?: { parentId: string; parentTitle: string } | undefined;
  /** Temporary sessions (#134): "Temporary session for <original> — read-only", and how its run stands. */
  temporaryOf?: { originId: string; originTitle: string; state: string } | undefined;
  /** Delegate sessions (#29): "Delegate of <caller> — <turn state>, read-only". */
  delegateOf?: { callerId: string; callerTitle: string; state: string } | undefined;
  /** Top-level sessions that are not connected: why, and whether "Reconnect" is offered (phase 8). */
  connection?: ConnectionBanner | undefined;
}

export interface HeaderSetting {
  /** The config option id (or the legacy-mode id) the host changes. */
  optionId: string;
  /** Full name (tooltip, screen readers). */
  label: string;
  /** Shown in the header row (#40), e.g. "Thought". */
  short: string;
  value: string;
  /** False for subagents and while disconnected. */
  editable: boolean;
}

export interface ConnectionBanner {
  message: string;
  canReconnect: boolean;
  /** A reconnect is in progress (spinner, no button). */
  busy: boolean;
  /** #152: a failed reconnect offers "Start new session here" (New Session from this one) and Archive. */
  canStartNew?: boolean | undefined;
  canArchive?: boolean | undefined;
}

export interface ComposerCommand {
  name: string;
  description: string;
  /** The agent's hint for the command's input, shown after `/<name> ` until something is typed. */
  hint?: string | undefined;
  /** Settings commands (#56, #80): the values to complete; picking one applies it as a config change. */
  setting?:
    | {
        optionName: string;
        currentLabel: string;
        choices: {
          value: string;
          name: string;
          description?: string | undefined;
          current: boolean;
        }[];
      }
    | undefined;
}

/** A Prompt Library prompt the composer offers after `//` (#131). */
export interface ComposerPrompt {
  id: string;
  name: string;
  /** The description, or the start of the body when there is none. */
  description: string;
  /** Where it comes from, for the details pane: Built-in, User or Repository. */
  source: string;
  /** #248: why it cannot run in this session now (a `{{reviewPresets}}` prompt without delegation). */
  unavailable?: string | undefined;
}

/** #248: the composer's Review Branch Committee button. */
export interface CommitteeButton {
  enabled: boolean;
  /** The tooltip: the reviewer count, or why it is disabled. */
  title: string;
}

interface ChatComposer {
  /** False for subagents (no input box at all). */
  visible: boolean;
  enabled: boolean;
  /** Why input is disabled (disconnected, read-only). */
  disabledReason?: string | undefined;
  running: boolean;
  commands: ComposerCommand[];
  /** The Prompt Library (#131), offered after `//`. */
  prompts: ComposerPrompt[];
  /** Prompts typed while the agent was busy, sent in order when the turn ends. */
  queued: QueuedPromptView[];
  /** Prompts sent in this session, oldest first, for ArrowUp / ArrowDown (#62). */
  history: string[];
  /** Shift+Tab can switch to the next mode (#62): connected, and a mode with two or more choices. */
  canCycleMode: boolean;
  /** Steer is offered (#84): a turn runs and the agent can take input into it. */
  canSteer: boolean;
  /** The agent accepts images (#59): pasted and dropped images become attachments. */
  acceptsImages: boolean;
  /** #248: the Review Branch Committee button. */
  committee: CommitteeButton;
  /**
   * #88: follow-up prompts the agent suggests, most likely first: only while idle and connected, and when
   * `sunbeam.chat.promptSuggestions` is on. The empty input shows one as grey text; Tab takes it (#291).
   */
  promptSuggestions: string[];
  /** #88: changes with every suggestion update the agent sends (also a list identical to the last). */
  promptSuggestionsSeq: number;
}

export interface QueuedPromptView {
  id: string;
  text: string;
  /** Attachment labels. */
  attachments: string[];
}

/** A piece of highlighted code: `lang` is a highlighter language id (#69); unknown ids stay plain. */
export interface CodeSegment {
  lang: string;
  text: string;
}

/** One block inside a tool call card. */
export type ToolBlock =
  | { type: 'markdown'; text: string }
  /** A shell command (#112): highlighted bash, heredoc bodies in their interpreter's language. */
  | { type: 'command'; segments: CodeSegment[] }
  /**
   * Files the shell command changed (#112). `diff`: snapshots exist, so "Open diff" shows exactly the command's
   * change; else only the file opens. `overlap`: another command ran at the same time in the same place.
   */
  | {
      type: 'changes';
      files: { label: string; kind: string; diff: boolean }[];
      overlap: boolean;
    }
  | ({ type: 'image' } & ImageView)
  /** A file the agent returned (#187): a link, an embedded resource or an image, as a card with actions. */
  | { type: 'file'; card: FileCardView }
  /** `lines`: compact unified diff, each prefixed with ' ', '+', '-' or '@' (hunk header). */
  | {
      type: 'diff';
      path: string;
      label: string;
      lines: string[];
      /** Content index inside the tool call, for "Open diff". */
      index: number;
      added: number;
      removed: number;
    }
  | {
      type: 'terminal';
      terminalId: string;
      command?: string | undefined;
      output: string;
      running: boolean;
      exitCode?: number | null | undefined;
      signal?: string | null | undefined;
      /** The start of the output was dropped (output cap). */
      truncated?: boolean | undefined;
      /** The connection ended before the command reported an exit status. */
      detached?: boolean | undefined;
    }
  | { type: 'session'; sessionId: string; title: string }
  | { type: 'other'; text: string };

/** A piece of a tool-call title; `link` marks a path that resolves to a file in the session's roots. */
export interface TitlePart {
  text: string;
  /** `index` is what the webview sends back (`openTitlePath`); `path` is only shown as a tooltip. */
  link?: { index: number; path: string; line?: number | undefined } | undefined;
}

export interface ChatLocation {
  path: string;
  label: string;
  line?: number | undefined;
}

interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: string;
}

export type ElicitationFieldView = {
  name: string;
  title: string;
  description?: string | undefined;
  required: boolean;
} & (
  | { type: 'string'; format?: string | undefined; default?: string | undefined }
  | { type: 'number' | 'integer'; default?: number | undefined }
  | { type: 'boolean'; default?: boolean | undefined }
  | { type: 'enum'; options: { value: string; label: string }[]; default?: string | undefined }
  | { type: 'multi'; options: { value: string; label: string }[]; default?: string[] | undefined }
);

/** How a temporary session's run stands on its card (#134). */
export type DelegationState =
  'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'interrupted';

/** A piece of a review answer (#82): Markdown, or one finding card. */
export type ReviewPart =
  | { kind: 'text'; text: string }
  | {
      kind: 'finding';
      /** Index among the item's findings; the host resolves it again for links and fixes. */
      index: number;
      /** The finding's content fingerprint (#164), sent back with fix requests so a changed finding is refused. */
      key: string;
      /** Badge text: `P1`, `Important`, `Nit`. */
      severity: string;
      level: 'high' | 'medium' | 'low';
      title: string;
      body: string;
      /** `path:line` relative to the working directory when inside it. */
      location: string;
      /** Whether the location is an existing file inside the session's roots (else plain text). */
      link: boolean;
      /** Whether the fix button, selection and Fix All apply: top-level sessions only (subagents take no prompts). */
      fixable: boolean;
    };

/**
 * An image in the chat (#59). `key` names its data, sent once per webview (`images` message); without a key (no
 * data, e.g. after a reload, or not an accepted type) a placeholder is shown. `bytes`: its size, when known.
 */
export interface ImageView {
  mimeType: string;
  key?: string | undefined;
  bytes?: number | undefined;
}

/**
 * Where a file card's content lives (#187). `file`: a local path; `remote`: an http(s) link, opened in the browser
 * only on click; `link`: any other URI, which can only be copied; `embedded`: content carried in the message
 * (an embedded resource or image data), `available: false` when it was not kept (after a reload).
 */
type FileCardSource = 'file' | 'remote' | 'link' | 'embedded';

/** What a file card shows (#187). Actions name the card by its item id and `index`. */
export interface FileCardView {
  /** The card's position among its item's file cards. */
  index: number;
  /** What the card shows of its source (`fileSourceRef`, #210), sent back with its actions. */
  ref: string;
  name: string;
  source: FileCardSource;
  /** Codicon by type. */
  icon: string;
  /** The path (relative to the session's folder when inside it) or the URI; shown under the name. */
  detail?: string | undefined;
  mimeType?: string | undefined;
  bytes?: number | undefined;
  /** Markdown: Preview opens the Markdown preview. */
  markdown?: boolean | undefined;
  /**
   * Media VS Code's previews cannot play (`.mov`, `.m4v` #189; `.opus`, `.m4a`, `.aac`, `.flac` #188): the card also
   * offers Open in Default App.
   */
  defaultApp?: boolean | undefined;
  /** A local file outside the session's folders: opening it asks first, and no thumbnail is read. */
  outside?: boolean | undefined;
  /** A local file that is gone (moved or deleted). */
  missing?: boolean | undefined;
  /** Embedded content that was not kept (after a reload): nothing to open or save. */
  unavailable?: boolean | undefined;
  /** Larger than the inline limit (`sunbeam.chat.inlineContentLimit`): no thumbnail or inline text. */
  tooLarge?: boolean | undefined;
  /** An image's thumbnail. */
  image?: ImageView | undefined;
  /**
   * Audio the chat plays inline (#188): embedded audio, or a local file inside the session's folders, within the
   * limit. Its data comes by key like an image's.
   */
  audio?: ImageView | undefined;
  /** Embedded text shown inline (within the limit); on a `send_file` card also a local text file's start (#241). */
  text?: string | undefined;
  /** A `send_file` card (#241): how it shows its content inline, large, instead of a thumbnail or "Content". */
  preview?: FilePreviewKind | undefined;
  /** `text` is the start of a larger file (`PREVIEW_TEXT_MAX_BYTES`, #241). */
  truncated?: boolean | undefined;
  /**
   * An HTML preview's local images (#243): `<img src>` as written → image key. Images not listed are not shown
   * (remote, outside the session's folders, over the limit or budget).
   */
  htmlImages?: Record<string, string> | undefined;
  /**
   * A preview whose text was left out (#241 review): its item or chat already carries as much preview text as it
   * may (`PREVIEW_ITEM_MAX_CHARS`, `PREVIEW_CHAT_MAX_CHARS`).
   */
  previewOmitted?: boolean | undefined;
}

/** How a `send_file` card shows its content (#241). */
export type FilePreviewKind = 'image' | 'markdown' | 'text' | 'html';

/** A file in an agent message (#187), shown at character `at` of its text. */
export interface MessageFile {
  at: number;
  card: FileCardView;
}

export type FileCardAction =
  | 'preview'
  | 'open'
  | 'openSide'
  | 'openDefault'
  | 'saveAs'
  | 'revealExplorer'
  | 'revealOs'
  | 'copyPath';

export type ChatItem = { id: string } &
  /** `steered`: sent into the running turn (#84). */
  (
    | {
        kind: 'user';
        text: string;
        attachments: string[];
        /** Attached images (#59). */
        images?: ImageView[] | undefined;
        steered?: boolean | undefined;
        /** A generated prompt's name (#231): the message shows collapsed under it; a click toggles the text. */
        title?: string | undefined;
      }
    /** `review`: the answer to a review prompt, split into Markdown and finding cards (#82). */
    | {
        kind: 'agent';
        text: string;
        review?: ReviewPart[] | undefined;
        images?: ImageView[] | undefined;
        /** Files at their place in the text (#187). */
        files?: MessageFile[] | undefined;
      }
    | {
        kind: 'thought';
        text: string;
        /** #293: the collapsed line: the latest sentence while thinking, then `Thought for 12s` (or `Thought`). */
        label: string;
        /** #293: the turn's latest item while the turn runs: the lightbulb rotates. */
        streaming: boolean;
        images?: ImageView[] | undefined;
        files?: MessageFile[] | undefined;
      }
    /** Files an agent sent with the `send_file` tool (#187), with its caption. */
    | { kind: 'files'; caption?: string | undefined; files: FileCardView[] }
    | {
        kind: 'tool';
        toolCallId: string;
        title: string;
        /** The title with file links; absent when it has none. */
        titleParts?: TitlePart[] | undefined;
        toolKind: string;
        status: string;
        blocks: ToolBlock[];
        locations: ChatLocation[];
        canCancel: boolean;
      }
    | {
        kind: 'plan';
        planId: string;
        title: string;
        latest: boolean;
        removed: boolean;
        entries?: { content: string; status: string; priority?: string | undefined }[] | undefined;
        markdown?: string | undefined;
      }
    | {
        kind: 'sessionMessage';
        direction: 'from' | 'to';
        otherId?: string | undefined;
        otherTitle: string;
        text: string;
        /** Between a session and one of its subagents (#260): the card shows collapsed by default. */
        subagent: boolean;
      }
    | { kind: 'subagent'; childId: string; title: string }
    | { kind: 'notice'; severity: string; title: string; description?: string | undefined }
    | {
        kind: 'compaction';
        status: string;
        error?: string | undefined;
        summary?: string | undefined;
      }
    | { kind: 'turnEnd'; stopReason: string; error: boolean }
    /** What a turn did (#73): after its last item, for turns that changed files, ran commands or did steps. */
    | {
        kind: 'walkthrough';
        /** `3 files changed · 2 commands (1 failed) · 1 step done`. */
        headline: string;
        /** Relative to the working directory when inside it; `change`: added / modified / deleted. */
        files: { label: string; path: string; change?: string | undefined }[];
        /**
         * `command`: its first line, cut; `full`: the whole command (tooltip); `status`: `exit 0`, `exit 2`,
         * `killed (SIGTERM)`, `failed`, `cancelled`, `no exit status`; `toolItemId`: the tool card to reveal.
         */
        commands: {
          command: string;
          full: string;
          ok: boolean;
          status: string;
          toolItemId?: string | undefined;
        }[];
        steps: string[];
        subagents: { childId: string; title: string }[];
        /** Cost difference (`+$0.12`), `—` when unknown (never `$0`). */
        cost: string;
        /** `53k / 200k (+12k)`; absent when the agent reported no usage. */
        context?: string | undefined;
        /** Open by default; long walkthroughs start collapsed. */
        open: boolean;
      }
    | { kind: 'divider'; label: string }
    /**
     * A prompt run on a temporary session (#134): `waiting` = the temporary session waits for the user. A finished
     * review carries the answer (`review` with finding cards, else `text`).
     */
    | {
        kind: 'delegation';
        title: string;
        state: DelegationState;
        /** The error, the outcome ("Prompt replaced") or what the temporary session waits for. */
        detail?: string | undefined;
        review?: ReviewPart[] | undefined;
        text?: string | undefined;
        /** The temporary session exists: Open shows its chat. */
        canOpen: boolean;
        canCancel: boolean;
      }
    | {
        kind: 'permission';
        key: string;
        title: string;
        description?: string | undefined;
        toolTitle?: string | undefined;
        inputSummary?: string | undefined;
        options: PermissionOptionView[];
        outcome?: string | undefined;
      }
    | {
        kind: 'elicitation';
        key: string;
        message: string;
        mode: string;
        fields: ElicitationFieldView[];
        url?: string | undefined;
        outcome?: string | undefined;
        completed: boolean;
        /**
         * Accepted form: each field's answer as display text by field name (enum labels, Yes/No), absent
         * for fields left empty. Undefined when no answers were recorded (#95).
         */
        answers?: Record<string, string> | undefined;
      }
    | { kind: 'unknown'; variant: string }
  );

export interface ChatView {
  sessionId: string;
  header: ChatHeader;
  composer: ChatComposer;
  /** Pending request cards to answer, oldest first (for "scroll to the card"). */
  pendingKeys: string[];
  /**
   * `sunbeam.chat.showToolCalls` (#81, #231, #233): true folds each run of tool calls into one line that expands to
   * its cards; false hides them, without a placeholder. Permission requests waiting for an answer stay.
   */
  showToolCalls: boolean;
  /** `sunbeam.chat.showWalkthroughs` (#120): false hides the walkthrough cards, without a placeholder. */
  showWalkthroughs: boolean;
  /** `sunbeam.chat.showPlans` (#122): false hides the plan cards, without a placeholder (Session Info keeps them). */
  showPlans: boolean;
  /** Integration tests only: report what was rendered and accept `test*` messages. */
  testMode?: boolean | undefined;
}

/** What the webview shows for one item (integration tests). */
export interface RenderedItem {
  id: string;
  kind: string;
  status?: string | undefined;
  text: string;
  /**
   * Tool calls, walkthroughs (#73) and plans (#122): whether the card body is open. Answered elicitations: whether the Q&A is
   * open (#95). Generated prompts (#231): whether the text is shown.
   */
  expanded?: boolean | undefined;
  /** Tool calls: whether the summary row takes a single line. */
  oneLine?: boolean | undefined;
  /**
   * Answered permission requests (#162): how the one-line summary fits. `titleWidth` in px; `outcomeInside`: the
   * outcome ends within the card; `outcomeTruncated`: it is cut with an ellipsis; `outcomeTooltip`: its hover text.
   */
  permissionFit?:
    | {
        titleWidth: number;
        titleInside: boolean;
        outcomeInside: boolean;
        outcomeTruncated: boolean;
        outcomeTooltip: string;
      }
    | undefined;
  /** Items drawn as a card: its computed background and border color (#57). */
  cardStyle?: { background: string; borderColor: string } | undefined;
  /**
   * Tool calls and answered permission requests: folded into their group's line (#81, #233) or hidden by their
   * setting (#231). Walkthroughs and plans: hidden by their setting (#120, #122).
   */
  hidden?: boolean | undefined;
  /**
   * Thoughts (#293): the collapsed line, whether the bulb is set to rotate (reduced motion may still stop it), and
   * the computed colors of the bulb and the line.
   */
  thought?: { label: string; spinning: boolean; bulbColor: string; labelColor: string } | undefined;
  /**
   * Review answers (#164): fix buttons on the cards, selection checkboxes, the selected finding indices, the
   * Fix All / Fix Selected label (absent without one), whether it waits for the host (absent when not) and how many
   * host answers (`findingsSent`) the item got (absent before the first).
   */
  findings?:
    | {
        fixButtons: number;
        checkboxes: number;
        selected: number[];
        batch?: string | undefined;
        pending?: true | undefined;
        answers?: number | undefined;
      }
    | undefined;
}

/** Rich Markdown in the transcript (#69, integration tests). */
export interface RenderedMarkdown {
  /** Highlighted code blocks, and whether a keyword is colored unlike the plain code around it. */
  highlightedBlocks: number;
  keywordColored: boolean;
  /** Rendered formulas (MathML), and how many of them the browser laid out with a size. */
  formulas: number;
  formulasLaidOut: number;
  /** Mermaid diagrams drawn (SVG with a size), those whose CSS applied, and fences still shown as code. */
  diagrams: number;
  diagramsStyled: number;
  mermaidSources: number;
  /** What copying a selection of the whole first message with math would put on the clipboard. */
  selectionCopy: string;
  /** CSP violations the page reported, as `directive blocked-uri`. */
  cspViolations: string[];
}

/** A run of tool calls' line (#81, #233, integration tests). */
export interface RenderedToolGroup {
  /** The tool running now, or "N tool calls, M failures". */
  text: string;
  running: boolean;
  /** Whether the line is an interactive toggle (`role="button"`); false when the run has no foldable cards. */
  interactive: boolean;
  /** Expanded (#118): its run's cards are shown. */
  expanded: boolean;
  /** The chevron's direction (#118), or `none` on a non-interactive status line. */
  chevron: 'down' | 'right' | 'none';
  /** The line's tooltip text. */
  tooltip: string;
  /** How often the line's content was rebuilt; a toggle must not rebuild it (the spinner would restart). */
  builds: number;
  /** Takes a single line. */
  oneLine: boolean;
  /** The text is cut (with an ellipsis) to fit. */
  truncated: boolean;
  /** The id of the item right after the line: the run's first tool call. */
  before: string;
}

/** One composer button (#91, integration tests), in row order. */
export interface RenderedComposerButton {
  /** `data-action`: `attach`, `slash-commands`, `send` / `stop`. */
  action: string;
  /** The codicon id, or the drawn text (`/`). */
  icon: string;
  title: string;
  disabled: boolean;
}

/** Images in the chat (#59, integration tests). */
/** A rendered file card (#187), for tests. */
export interface RenderedFileCard {
  name: string;
  source: string;
  /** What a `fileAction` message for the card carries (#189 review: tests send forged ones). */
  itemId: string;
  index: number;
  ref: string;
  /** The flags shown (Missing, Outside session folders, …). */
  flags: string[];
  /** The `data-action` of each action button, e.g. `file-preview`. */
  actions: string[];
  thumbnail: boolean;
  /** An inline audio player with its data (#188). */
  audio: boolean;
  /** A `send_file` preview (#241): `image`, `markdown`, `text` or `html` (#243); absent without one. */
  preview?: string | undefined;
  /** The preview's text as shown (Markdown rendered, text cut to its first lines while collapsed). */
  previewText?: string | undefined;
  /** Whether the preview offers Show more / Show less. */
  previewMore?: boolean | undefined;
  /** An HTML preview's rendered markup (#243): its root element in the shadow root. */
  previewHtml?: string | undefined;
  /** An HTML preview root's computed text color (#243): whether the page's styles applied. */
  previewColor?: string | undefined;
  /** An HTML preview's host keeps the chat's clipping whatever the page's CSS says (#243). */
  previewContained?: boolean | undefined;
}

export interface RenderedImages {
  /** `<img>` elements with a `data:` source, in the transcript (not the composer). */
  inline: number;
  /** Placeholders for images without data (e.g. after a reload). */
  placeholders: number;
  /** Thumbnails in the composer's attachment chips. */
  thumbnails: number;
  /** Images whose data the webview holds (one per distinct image the chat shows). */
  stored: number;
}

/** The composer's button row (#91, integration tests). */
export interface RenderedComposer {
  /** Left group, in order. */
  tools: RenderedComposerButton[];
  /** The button at the right end. */
  end: RenderedComposerButton | undefined;
  /** The Steer button (#84), when shown. */
  steer?: RenderedComposerButton | undefined;
  /** Steer sits directly left of the end button, on the same line. */
  steerLeftOfEnd?: boolean | undefined;
  /** The row sits under the input, the end button right of the tools. */
  rowBelowInput: boolean;
  endAtRight: boolean;
  /** Buttons anywhere else in the composer's input area (the old "@" and Cancel are gone). */
  others: number;
}

/** A header toggle: tool calls (#81), walkthroughs (#120) (integration tests). */
/** The header's context usage bar as drawn (integration tests). */
export interface RenderedUsage {
  text: string;
  /** The fill's drawn width, as a percentage of the track's. */
  fillPercent: number;
  /** Computed background colors: the fill must differ from the track to be seen. */
  trackColor: string;
  fillColor: string;
}

export interface RenderedHeaderToggle {
  pressed: boolean;
  title: string;
  icon: string;
}

/** The drawn tooltip on screen (#125, integration tests). */
export interface RenderedTooltip {
  text: string;
  /** The hovered button: its `data-action`, else its aria-label. */
  anchor: string;
  /** Wholly inside the window. */
  inView: boolean;
  /** Below the button (else above it). */
  below: boolean;
}

/** A button and the serial of its element (#120, integration tests). */
export interface RenderedButton {
  /** `data-action`, else its aria-label. */
  name: string;
  serial: number;
  /** Its tooltip text (drawn, #125). */
  title: string;
  /** Still has a native `title` attribute (#125: none should; it would double the drawn tooltip). */
  nativeTitle: boolean;
}

/** Computed theme colors to compare card styles against (integration tests, #57). */
export interface RenderedTheme {
  /** The chat's background (`body`). */
  background: string;
  /** `--vscode-panel-border`, computed as a color. */
  panelBorder: string;
}

/** The slash-command completion popup (integration tests, #80); undefined while it is closed. */
export interface RenderedSuggestions {
  kind: 'command' | 'argument' | 'history' | 'prompt';
  /** The history list's "nothing matches" row (#62); empty otherwise. */
  empty: string;
  /** Lines each row's label takes (the history list shows up to three, #62). */
  lines: number[];
  /** The details pane is displayed (not for the history list, #62). */
  detailsShown: boolean;
  /** Row labels, in order. */
  items: string[];
  /** The highlighted characters of each row, joined. */
  highlighted: string[];
  selected: number;
  /** Text of the details pane. */
  details: string;
  /** The details pane is below the list (narrow tab) rather than beside it. */
  stacked: boolean;
}

/** The transcript's scroll state (integration tests, #30). */
export interface RenderedScroll {
  /** Following new content. */
  pinned: boolean;
  /** Within a few pixels of the bottom. */
  atBottom: boolean;
  /** The content is taller than the view. */
  overflows: boolean;
  scrollTop: number;
  /** The item highlighted after a `scrollTo` (#77), and whether it is within the view. */
  highlighted?: { id: string; inView: boolean } | undefined;
}

// ---------------- host → webview ----------------

export type HostMessage =
  | { type: 'snapshot'; view: ChatView; items: ChatItem[] }
  /** The answer to `fixFindings` (#164): whether the findings went to the session (else the request was refused). */
  | { type: 'findingsSent'; itemId: string; sent: boolean }
  /** `order`: all item ids in order (only when it changed); `items`: new or changed items. */
  | { type: 'update'; view: ChatView; items: ChatItem[]; order?: string[] | undefined }
  | { type: 'attachments'; attachments: AttachmentView[] }
  /**
   * Image data for `ImageView.key`s (#59), sent before the first item that shows them. `drop`: keys no item shows
   * any more; `reset`: a snapshot follows, forget all other image data first.
   */
  | {
      type: 'images';
      images: { key: string; mimeType: string; data: string }[];
      drop?: string[] | undefined;
      reset?: boolean | undefined;
    }
  /** An image file dropped from the Explorer (#59), read by the host: downscale it and send `attachImage`. */
  | { type: 'prepareImage'; name: string; mimeType: string; data: string; uri: string }
  /** A short notice under the composer (#59), e.g. why an image was not attached. */
  /** `sticky` (#316): shown until dismissed, edited or sent, not hidden after a while. */
  | { type: 'composerNotice'; text: string; sticky?: boolean | undefined }
  | { type: 'scrollTo'; itemId: string }
  /** Queued prompts handed back (edit, cancel, disconnect): put the text into the composer. */
  /** `restoreId` (#316): the next `draft` carries it once the composer holds the text. */
  | { type: 'restoreInput'; text: string; restoreId?: string | undefined }
  /** The prompt editor (#94): replace the composer's text (only when nothing is typed, with `onlyIfEmpty`). */
  | { type: 'setInput'; text: string; onlyIfEmpty: boolean }
  /**
   * A Prompt Library prompt picked after `//` was not used (#131): a question about a variable was cancelled or
   * failed. The list opens again, so the next Enter does not send the typed `//…` text.
   */
  | { type: 'promptNotUsed' }
  | { type: 'gone'; reason: string }
  /** Test mode only: click the first element matching `selector`, or type into the composer. */
  /** `detail`: a click of a multi-click gesture (2 = the second click of a double click); else `element.click()`. */
  | { type: 'testClick'; seq: number; selector: string; detail?: number | undefined }
  | { type: 'testInput'; seq: number; text: string }
  /** Test mode only: scroll the transcript like a user would. */
  | { type: 'testScroll'; seq: number; to: 'top' | 'bottom' }
  /** Test mode only (#80): a key pressed in the composer, the mouse over an element, the composer's width. */
  | {
      type: 'testKey';
      seq: number;
      key: string;
      shift?: boolean | undefined;
      /** Cmd (macOS) / Ctrl held. */
      mod?: boolean | undefined;
      /** Alt / Option held (#291). */
      alt?: boolean | undefined;
      /** The physical key (`KeyboardEvent.code`), e.g. `BracketRight` (#291). */
      code?: string | undefined;
    }
  | { type: 'testHover'; seq: number; selector: string; still?: boolean | undefined }
  | { type: 'testWidth'; seq: number; width?: number | undefined }
  /**
   * Test mode only (#59): paste image files (and clipboard data by MIME type, #145) into the composer, or drop files /
   * VS Code URIs onto it.
   */
  | { type: 'testPaste'; seq: number; files: TestFile[]; data?: Record<string, string> | undefined }
  | { type: 'testDrop'; seq: number; files?: TestFile[] | undefined; uris?: string[] | undefined };

/** A file for `testPaste` / `testDrop` (#59): base64 contents. */
export interface TestFile {
  name: string;
  mimeType: string;
  data: string;
}

export interface AttachmentView {
  /** Opaque id (host keeps the URI). */
  id: string;
  label: string;
  /** An image attachment (#59): its `data:` URI, shown as a thumbnail. */
  thumbnail?: string | undefined;
}

// ---------------- webview → host ----------------

export type WebviewMessage =
  | { type: 'ready' }
  /** `steer`: into the running turn (#84) instead of sending or queueing. */
  | { type: 'send'; text: string; attachmentIds: string[]; steer?: boolean | undefined }
  /** A settings value picked from the completion list (#80): `/model sonnet`, applied as a config change. */
  | { type: 'applySetting'; text: string }
  | { type: 'cancel' }
  /** Shift+Tab in the composer (#62): switch to the next mode. */
  | { type: 'cycleMode' }
  | { type: 'mentionFile' }
  /** The Edit button (#94): open the prompt editor with the composer's text. */
  | { type: 'editPrompt'; text: string }
  /** The mic button (#89, #128): start the OS dictation (the input has the focus). */
  | { type: 'dictate' }
  /** The Reset button (#180): a new session takes this one's place; `draft` (the composer's text) moves along. */
  | { type: 'resetSession'; draft: string }
  /** Unsent composer draft mirrored to the host so replacing an un-deserialized tab keeps it (#281). */
  /** `restoreId` (#316): this draft holds the restored input with that id. */
  | { type: 'draft'; text: string; restoreId?: string | undefined }
  | { type: 'removeAttachment'; id: string }
  /** A pasted or dropped image (#59), already downscaled: base64 `data`; `uri` for a file from the Explorer. */
  | { type: 'attachImage'; name: string; mimeType: string; data: string; uri?: string | undefined }
  /** URIs dragged from the Explorer or an editor tab (#59): images become image attachments, other files chips. */
  | { type: 'dropUris'; uris: string[] }
  /** Open an inline image (#59) in VS Code's image preview. */
  | { type: 'openImage'; mimeType: string; data: string }
  /**
   * A file card's action (#187); `index` and `ref` are the card's `FileCardView.index` and `.ref`: the host refuses
   * the action if the card now resolves to something else (#210).
   */
  | { type: 'fileAction'; itemId: string; index: number; ref: string; action: FileCardAction }
  /** A queued prompt: move it back into the composer, or drop it. */
  | { type: 'editQueued'; id: string }
  | { type: 'removeQueued'; id: string }
  | { type: 'openLocation'; toolCallId: string; index: number }
  | { type: 'openDiff'; toolCallId: string; index: number }
  | { type: 'openShellChange'; toolCallId: string; index: number }
  /** Link `index` of a tool call's title; the host re-resolves and re-checks the path. */
  | { type: 'openTitlePath'; toolCallId: string; index: number }
  /** A review finding's location, or its fix button (#82, #164): finding `index` of agent item `itemId`. */
  | { type: 'openFinding'; itemId: string; index: number }
  /** A changed file of a walkthrough (#73): diff vs merge-base. */
  | { type: 'openTurnFile'; itemId: string; index: number }
  /** `key`: the finding's rendered fingerprint (#164); the host refuses the request when it no longer matches. */
  | { type: 'fixFinding'; itemId: string; index: number; key: string }
  /**
   * Fix All (no `indices`) or Fix Selected (#164): findings of agent item `itemId`, in one prompt. `keys`: the
   * rendered fingerprints, one per index (Fix All: one per finding, in card order); any mismatch refuses it.
   */
  | { type: 'fixFindings'; itemId: string; indices?: number[]; keys: string[] }
  /** A temporary session's card (#134): open its chat, or cancel its run. */
  | { type: 'openTemporary'; itemId: string }
  | { type: 'cancelTemporary'; itemId: string }
  /** The composer's Review button (#82): Review branch (#248). */
  | { type: 'review' }
  /** The composer's Review Branch Committee button (#248). */
  | { type: 'reviewCommittee' }
  /**
   * A Prompt Library prompt picked after `//` (#131): Enter sends it with the attachments (`send`), Tab puts its
   * text into the composer. The typed text stays until the host has the prompt's text (it may ask for a commit or
   * a file first); the host then empties or replaces it, and a cancel leaves it.
   */
  | { type: 'usePrompt'; id: string; send: boolean; attachmentIds: string[] }
  | { type: 'openChat'; sessionId: string }
  | { type: 'openInfo' }
  /** A header setting (#37): the host shows the same QuickPick as the Sessions panel. */
  | { type: 'changeSetting'; optionId: string }
  | { type: 'openLog' }
  /** The header button (#81): flip `sunbeam.chat.showToolCalls`. */
  | { type: 'toggleToolCalls' }
  /** The header button (#120): flip `sunbeam.chat.showWalkthroughs`. */
  | { type: 'toggleWalkthroughs' }
  /** The header button (#122): flip `sunbeam.chat.showPlans`. */
  | { type: 'togglePlans' }
  | { type: 'openParent' }
  | { type: 'reconnect' }
  /** #152: the banner's "Start new session here" / "Archive" after a failed reconnect. */
  | { type: 'newSessionHere' }
  | { type: 'archive' }
  | { type: 'answerPermission'; key: string; optionId: string }
  | {
      type: 'answerElicitation';
      key: string;
      action: 'accept' | 'decline' | 'cancel';
      content?: Record<string, string | number | boolean | string[]> | undefined;
    }
  | { type: 'openElicitationUrl'; key: string }
  | { type: 'copy'; text: string }
  /** A link in rendered Markdown; the host opens only http(s) URLs (VS Code asks about untrusted domains). */
  | { type: 'openLink'; href: string }
  /** Test mode only: a `testClick` / `testInput` was carried out (else the host re-sends it after a reload). */
  | { type: 'testAck'; seq: number }
  /** Test mode only: what is on screen after a snapshot / update. */
  | {
      type: 'rendered';
      items: RenderedItem[];
      title: string;
      composerVisible: boolean;
      composerEnabled: boolean;
      /** Text of the queued prompts, oldest first. */
      queued: string[];
      /** #291: the agent's suggestion shown as grey text in the empty input; '' when none. */
      promptSuggestion: string;
      banner: string;
      scroll: RenderedScroll;
      /** Header settings as `Label: value` (#37). */
      settings: string[];
      /** The header's context usage bar; undefined when hidden. */
      usage?: RenderedUsage | undefined;
      theme: RenderedTheme;
      toolGroups: RenderedToolGroup[];
      toolToggle?: RenderedHeaderToggle | undefined;
      walkthroughToggle?: RenderedHeaderToggle | undefined;
      planToggle?: RenderedHeaderToggle | undefined;
      /** The drawn tooltip on screen (#125). */
      tooltip?: RenderedTooltip | undefined;
      /**
       * The header's and composer's buttons (#120), each with a serial given to the element the first time it is
       * reported: an unchanged serial means the button was kept, so its tooltip survives updates.
       */
      buttons: RenderedButton[];
      composer?: RenderedComposer | undefined;
      suggestions?: RenderedSuggestions | undefined;
      /** The composer's text, and the greyed argument hint after `/<name> ` (#80; empty when none). */
      input: string;
      /** The composer's input has the focus (#128: the OS dictation types into it). */
      inputFocused: boolean;
      /** The caret's offset in the input (#291). */
      inputCaret: number;
      inputHint: string;
      attachments: string[];
      /** The notice under the composer (#59; empty when none). */
      composerNotice?: string | undefined;
      /** Inline images (#59): shown with their data, and placeholders without it. */
      images?: RenderedImages | undefined;
      /** File cards (#187), in transcript order. */
      fileCards?: RenderedFileCard[] | undefined;
      /** Buttons without a hover tooltip (#108); should be empty. */
      untitledButtons: string[];
      /** Item ids the webview keeps review state for (#164): fix controls, selection, pending fixes, answers. */
      findingState: string[];
      markdown?: RenderedMarkdown | undefined;
    };
