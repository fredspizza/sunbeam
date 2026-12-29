# Status

## Tooling

Quality gate: `npm run check` (fast, fail-fast) and `npm run check:full` (`check` → `vulns` → `coverage` →
`package:check` → `package:smoke`). Releases run `npm run release` (`secrets` → `check:full` → `mutation` → `package`
→ `sbom`). OSV-Scanner and gitleaks are standalone binaries: `brew install osv-scanner gitleaks` (#333).
No CI pipeline yet; lefthook runs the fast checks on commit and push. Added on `chore/static-analysis`
(2026-12-08).

The website in `site/` has its own gate, `npm run check` in `site/` (#334); the extension's gates do not cover it.
`npm run deploy` there runs it, then the external link check, before `wrangler deploy`. lychee is a standalone binary:
`brew install lychee`.

| Tool | Config | Script | What it enforces |
| --- | --- | --- | --- |
| TypeScript 6.0 | `tsconfig.base.json`, `tsconfig.json` (extension), `test/tsconfig.json`, `src/chat/webview/tsconfig.json` (DOM only) | `typecheck` | `strict` + `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`, `useUnknownInCatchVariables` |
| ESLint 10 + typescript-eslint 8 | `eslint.config.mjs` (flat, `projectService`) | `lint`, `lint:fix` | `strictTypeChecked` + `stylisticTypeChecked`; floating/misused promises, `switch-exhaustiveness-check`, `no-unsafe-*`, `no-explicit-any`; every `eslint-disable` needs a description; `no-unsanitized` in the webview; only `src/git/` may name `vscode.git` or spawn `git`; `eslint-config-prettier` last; eslint-plugin-headers (ISC): every TS/JS file starts with the `/* Copyright <year> <holder> / SPDX-License-Identifier: MIT */` header, check only (#335) |
| Prettier 3 | `.prettierrc`, `.prettierignore` | `format`, `format:check` | Width 100, single quotes, trailing commas. Markdown is owned by markdownlint, golden files are generated |
| dependency-cruiser 18 | `.dependency-cruiser.cjs` | `arch`, `arch:graph` | Overview §4 architecture: no cycles; UI ↛ `acp/`; SDK only in `acp/`; Git API/CLI only via `src/git/{api,vendor,cli}/`; `model/` ↛ UI; webview ↛ `vscode`, Node built-ins or other `src/`; `src/` ↛ `test/`; no runtime devDependencies; orphans (warn) |
| Knip 6 | `knip.json` | `knip` | Unused files, exports, types, dependencies (entries: extension, webview, unit/integration tests, mock agent, scripts) |
| Status icons | `scripts/gen-status-icons.mjs` | — (run by hand) | Writes `media/status/*.svg` (committed): the session status codicons in default-theme colors (#54); the unit tests check every status has both files |
| Prompt icons | `scripts/gen-prompt-icons.mjs` | — (run by hand) | Writes `src/chat/webview/sunbeam-icons.woff`, `promptIcons.ts` and `promptIcons.css` (committed): the badged `sunbeam-prompt-*` glyphs (#140); the unit tests check `contributes.icons` against the font |
| Packaging gate | `scripts/package-check.mjs`, `scripts/third-party-notices.mjs`, `scripts/bundles.mjs`, `.vscodeignore` | `package:check`, `notices` | Third-party notices up to date, VSIX allowlist, size budgets (`dist/extension.js` ≤ 2 MB, `dist/webview.js` ≤ 1 MB, `dist/promptEditor.js` ≤ 1 MB, `dist/mermaid.js` ≤ 6 MB — `BUDGETS` in the script), warning-free `vsce package` |
| VSIX smoke test | `scripts/vsix-smoke.mjs`, `test/smoke/` | `package:smoke` | The packaged VSIX installs into a clean VS Code and its panels work against the mock agent (phase 8) |
| markdownlint-cli2 | `.markdownlint-cli2.jsonc` | `lint:md` | Default rules; prose ≤ 120 columns (tables and code blocks exempt) |
| cspell 10 | `cspell.json`, `project-words.txt` | `spell` | Code, config and docs spelling; project dictionary |
| OSV-Scanner 2 | `scripts/osv-check.mjs`, `osv-scanner.toml` (accepted findings, when needed) | `vulns` | No High, Critical or unrated vulnerability in a production dependency of `package-lock.json`; devDependency and lower findings are listed, not failing (#333) |
| gitleaks 8 | `scripts/secrets.mjs`, `.gitleaksignore` (fingerprints of the fake tokens in the redaction tests) | `secrets` (full history incl. merge diffs, fails on a shallow clone; in `release`); pre-commit hook (staged changes) | No secrets in commits (#333) |
| c8 12 | `.c8rc.json` (include/exclude, reporters, floor) | `coverage` (in `check:full`, in place of `test`) | Builds, runs the unit and integration tests with `NODE_V8_COVERAGE` (the Extension Development Host writes it too) and remaps the esbuild source maps to `src/`. Fails below **90 % lines** and **86 % branches** (measured 90.68 % / 86.62 %, rounded down). The test bundles and the dev webview bundles are built without tree shaking so dropped code cannot read as covered. Webview code runs in Chromium: in coverage runs the test VS Code runs its webviews in the workbench process (site isolation off) and `scripts/webviewCoverage.mjs` takes V8 precise coverage there over a loopback DevTools port after the last test (#339). Report: `coverage/index.html` (gitignored) (#331) |
| StrykerJS 10 | `stryker.config.mjs`, `scripts/stryker/ignoreLogging.mjs`, `scripts/mutation-check.mjs` (floor) | `mutation` (in `release` only) | Mutation testing of the `src/` files a unit test imports, against the unit tests without the suites that start the mock agent (title has "mock agent"). No static mutants, no `StringLiteral` mutants, none inside logging calls. Fails below **76 %** of covered code (measured 76.99 % to 77.32 % in five runs, rounded down; kills by a failed loopback `listen` are left out); the total score and the mutants no unit test reaches are printed. Report: `reports/mutation/mutation.html` (#332) |
| CycloneDX SBOM | `@cyclonedx/cyclonedx-npm`, `scripts/sbom.mjs` | `sbom` (in `release`) | Writes `sunbeam-<version>.cdx.json` (CycloneDX 1.7, the packages with code in the production bundles) next to the VSIX; attached to the GitHub release, not shipped in the VSIX (#333) |
| lefthook 2 | `lefthook.yml` | `prepare` (installs hooks) | pre-commit: Prettier (write + re-stage), ESLint `--fix` (both skip `site/`, which has its own, #334), then gitleaks on the staged changes; pre-push: `typecheck`, `arch` |
| Website gate (`site/`) | `site/eslint.config.mjs`, `site/eslint/` (Astro wrappers for the header rule and `no-unsafe-return`), `site/.prettierrc.json`, `site/.htmlvalidate.mjs`, `site/lychee.toml`, `site/scripts/a11y.mjs`, `site/scripts/link-case.mjs`, `site/scripts/require-build.mjs` | `check` in `site/` (`format:check` → `typecheck` → `lint` → `build` → `validate:html` → `validate:links` → `a11y`); `check:links`; `deploy` | Prettier with prettier-plugin-astro; `astro check`; ESLint with the extension's rules plus eslint-plugin-astro and its strict jsx-a11y rules and the copyright header (also inside Astro frontmatter), `<script>` blocks included; html-validate (recommended), offline lychee (internal links and anchors) and a case-sensitive internal link check on `dist/`; pa11y-ci, WCAG 2 AA with HTML_CodeSniffer and axe, on every built page in the light and the dark theme. `check:links` and `deploy` also check external links (#334) |

Decisions and deviations:

- **TypeScript 6.0.3, not 7.0.2.** TypeScript 7 (the native compiler) is the latest stable release, but
  typescript-eslint 8.75 supports `typescript <6.1`; its TS 7 support needs the 7.1 dev line
  (`@typescript/native`). Upgrade when typescript-eslint supports a stable TS 7.
- **`exactOptionalPropertyTypes`**: internal optional properties are declared `prop?: T | undefined` where
  "absent" and "undefined" mean the same, which is most of the model and protocol DTOs. Values passed to VS Code
  and SDK types use conditional spreads instead.
- **`noPropertyAccessFromIndexSignature`**: raw protocol payloads, `process.env` and other records use bracket
  access (`u['title']`), which marks every untyped access.
- **Untrusted input is typed as such**: settings (`sunbeam.harnesses`), stored records and transcript
  cache files are read as `unknown` and validated, which is why their defensive checks stay.
- **Rule options instead of suppressions**:
  - `restrict-template-expressions` allows numbers.
  - `prefer-nullish-coalescing` ignores strings, where `||` deliberately treats `''` as unset.
  - `no-non-null-assertion` is off in `test/`, because a wrong fixture assumption fails the test.
- **Git-only rule**: imports are checked by dependency-cruiser (phase 5 must put the Git API typings and any
  CLI wrapper under `src/git/api/`, `src/git/vendor/` or `src/git/cli/`). Literal `'vscode.git'` and
  `spawn('git', …)` outside `src/git/` are blocked by ESLint.
- **Webview placeholder**: `src/chat/webview/main.ts` is the phase 6 entry point. It is bundled to
  `dist/webview.js` (browser IIFE) so that the webview tsconfig, `no-unsanitized`, the architecture rules and
  the budget are already in force. The extension does not load it yet.
- **Build** now empties `dist/` first, so source maps from a dev build never reach the VSIX.
- **License: MIT** (user decision, 2026-12-08), copyright "the Sunbeam contributors": the norm for
  VS Code extensions, and compatible with the bundled dependencies.
  - The VSIX ships `LICENSE` and `THIRD_PARTY_NOTICES.md`. The notices are generated from esbuild's metafile
    (`npm run notices`), currently @agentclientprotocol/sdk (Apache-2.0) and zod (MIT), and `package:check` fails
    when the file is out of date.
  - `package.json` `repository` uses the HTTPS URL, so `vsce` can resolve README links.
- **`arch:graph`** writes `docs/architecture.svg` (Graphviz `dot` required). Regenerate it after structural
  changes.
- **Markdown fixes**: whitespace and table style; angle-bracket placeholders in the specs (e.g.
  `"message from \<title>"`) were escaped because Markdown rendered them as invisible HTML tags.
- **CLAUDE.md** had no CI section to replace; the "Quality gate" text was added as a new section.
- **TODO**: integration test asserting the chat webview HTML has a strict nonce-based CSP with no remote
  sources. The chat view is phase 6 → #19.

## Lint debt

None. The codebase has no `eslint-disable` comments, no `@ts-ignore`/`@ts-expect-error`, and no Knip or
dependency-cruiser exceptions beyond the documented entry points and the `dot` binary. The rule-option choices
above are deliberate policy, not suppressions.

## Spec updates

### 2026-12-26 — GitHub Pull Requests extension actions (overview §7; #154)

Added to §7: Sunbeam's right-click entries on the GitHub Pull Requests extension's issue and pull request rows, how a
pull request is checked out into a new worktree, and the session's base for it.

### 2026-12-21 — Add Selection to Chat prefers the file's session (chat spec §4; #314)

- User decision on #314 (2026-12-21): `Alt+K` on a local file prefers the connected sessions whose folders contain it,
  by default and without a setting. This replaces the part of the #62 rule that ignored folders. A file outside every
  session's folders still attaches as before; nothing is blocked.
- `selectionCandidates` narrows the sessions, then the #313 order (last active chat, then the selection) picks among
  them. The deepest folder wins only here; IDE actions keep using every session that contains the file.

### 2026-12-21 — Archiving or closing a working session ends its turn as cancelled (overview §6.1; #303)

Added to §6.1: Archive and Close on a working session send `session/cancel`, wait up to 1 s for the turn to end, then
`session/close`. The turn ends as cancelled (open tool calls too, subagents included) and the interrupted prompt is
not an error.

### 2026-12-19 — Thinking blocks like Claude.ai's (chat spec §2; #293)

- User decisions on #293 (2026-12-19): while thinking, the collapsed line shows the latest sentence; once done,
  `Thought for 12s` (`Thought` without timing); a yellow bulb in the theme's `editorLightBulb.foreground`, rotating
  only while thinking.
- Implementation choices: ACP sends only the thought text (no summaries), so the live line is the last *finished*
  sentence (the one being written would change with every token); `src/chat/thinking.ts`. The duration runs from the
  thought's first to its latest chunk (`startedAt` / `endedAt` on the transcript item, not set while history
  replays). The rotation is phased to the page clock (negative `animation-delay`) because every chunk rebuilds the
  item, which would otherwise restart it. "While thinking" means the latest item the chat draws: an unrecognized
  update (`unknown` item) mid-thought does not end it (review).

### 2026-12-19 — Prompt suggestions as grey text in the composer (overview §3.3, §6.3; chat spec §2; #291)

- User decisions on #291 (2026-12-19): the chips above the composer are gone; the agent's suggestion shows as grey
  text in the empty input with the caret at the start. Tab takes it (caret at the end, not sent), any other input
  replaces it, Enter on the empty input sends nothing. Several: the first shows and a key cycles them. It comes back
  when the input is emptied while still current. Long ones wrap and the input grows.
- Implementation choices: the grey text is the textarea's own placeholder (native wrapping, caret and screen-reader
  reading); `autosize` measures it as if typed, because a placeholder takes no height, in a hidden mirror element
  (#293 review: writing it into the textarea reset its undo history). The cycle keys are Alt+] / Alt+[ (VS Code's
  own inline-suggestion keys), matched by `KeyboardEvent.code` since Option changes the character on
  macOS. The test state reports `promptSuggestion` (the grey text) instead of the chip list, and `inputCaret`.

### 2026-12-17 — Session Info "Last turn" row (overview §6.2; #114)

- User decisions on #114 (2026-12-17): the row is the last row under Environment, after Context. It summarizes the
  latest finished turn and is hidden when that turn did no work.
- Overview §6.2: the Last turn row; Environment also shows when it is the only row.

### 2026-12-17 — MCP marketplaces: Discover, Install, Marketplaces (overview §6.7, settings; #159 PR C)

- User decisions on #159 (2026-12-17): secrets become `${env:NAME}` templates on Install; packages are pinned to the
  registry entry's version; installable are remotes, npm, PyPI and OCI; private registries (tokens) are #285.
- Overview: Discover and Marketplaces in §6.7, the three marketplace settings.

### 2026-12-17 — Manage MCP Servers, Session Info MCP Servers (overview §6.2, §6.7, §8 probe; AGENTS.md; #159 PR B)

- User decisions on #159 (2026-12-17): no Enable/Disable (only the default-set toggle and Remove); a rename also
  renames the server in presets' Custom lists; Session Info shows what the last setup sent; Save writes at once, only
  Remove asks.
- Overview: Session Info section 5 "MCP Servers" (§6.2), the new §6.7 Manage MCP Servers, the probe's MCP
  capabilities (§8). AGENTS.md: Manage MCP Servers is an allowed webview.

### 2026-12-17 — Duplicate chat and prompt editor tabs after reload (#281)

- Cause: VS Code lazily calls `WebviewPanelSerializer.deserializeWebviewPanel` only when a restored webview tab first
  becomes visible, and `TabInputWebview` exposes only `viewType` (not the serialized `sessionId`). Opening or
  replacing a session whose tab was still un-deserialized in the background missed `panels` and created a second tab.
- Fix (`src/chat/serializedTabs.ts`, `src/chat/vscodeSerializedTabs.ts`): `ChatPanelManager` and `PromptEditors`
  persist `(viewColumn, tab order)` → `sessionId` in `workspaceState` (`sunbeam.openChatTabs`,
  `sunbeam.openPromptTabs`). After a reload, `open()`, `reveal()`, `onDidReplaceSession` and `openEditor()` replace
  the matching un-deserialized tab in its editor group and close the stale tab with `preserveFocus: true` (a group
  whose tab count differs from the persisted snapshot is left unmapped rather than guessed). `dispose()` stops
  persisting before closing panels so a window reload keeps the open tab layout.
- Fallback: if `restore()` ever receives a duplicate panel for a session that already has a live tab, it disposes
  the duplicate and reveals the existing live tab.
- Review committee fixes (#281 review; Claude, Antigravity and Codex reviewers):
  - **Unsent drafts:** chat composer drafts (`sunbeam.chatDrafts`) and prompt editor text/format
    (`sunbeam.promptDrafts`) are mirrored from the webviews to `workspaceState` and restored when replacing an
    un-deserialized tab (cleared on send/cancel/normal close; kept across window reload `dispose()`).
  - **Stale order & unfocused groups:** `registerRestored` checks the group's visible selected tab (`panel.visible`)
    before `pendingBySession`, clears all pending entries for the restored session, invalidates a contradicted column,
    and refuses to guess among multiple unbound hidden tabs; `onPanelVisible` tracks visibility instead of focus.
  - **Rebuilt groups & concurrent creation:** `syncTabs` reconciles wholesale `Tab` object rebuilds (same and shifted
    columns) before pruning; `persist()` skips overwriting stored state while live panels are transiently unmatched;
    `onDidChangeTabGroups` passes `opened = []`; `pickBestTab` does not fall back across columns; `registerCreated`
    uses a resolved positive `ViewColumn` and binds concurrent creations in order.
- Tests: unit `serializedTabs.test.ts`; integration `chat.test.ts` and `promptEditor.test.ts` (#281).

### 2026-12-17 — MCP server scopes, default set, Default/Custom selection (overview §5, §6.6, settings; #159)

- Scope (user decisions on #159, 2026-12-16/17): three scopes (user, workspace, managed); managed servers in
  `globalState`; any scope can be in or out of the default set (flag on the settings entry); presets and sessions use
  Default or a Custom list of names; `.mcp.json` and per-harness servers stay outside the selection.
- Overview: `startMcpServers` on `SessionRecord` (§5), the MCP servers section of the Manage Presets editor (§6.6),
  the preset's `mcpServers` and the `default` field of `sunbeam.mcpServers` (settings), and a new "MCP server scopes
  and selection" bullet.

### 2026-12-17 — Unavailable quota pools hidden (overview §6.2a; #278)

- §6.2a: a pool whose state is `unavailable` (or not in the schema) is no longer shown, in the view or the status
  bar. A harness left with no pools by that stays listed with "No quota data."; exhausted pools still show.

### 2026-12-16 — Audio file cards (chat spec §2; #188)

- Scope (user decisions, on #188): an inline player (native `<audio controls>`, no autoplay, `preload="none"`) plus
  Open and Save As; generic like #189 (ACP `audio` blocks, `resource_link`, embedded `resource` blobs, `send_file`),
  recognized by `audio/*` MIME type or `.mp3`/`.wav`/`.ogg`/`.oga`/`.opus`/`.m4a`/`.aac`/`.flac`; the player only for
  embedded audio and local files inside the session's folders within `sunbeam.chat.inlineContentLimit`.
- Verified 2026-12-16 in VS Code 1.151 (`workbench.desktop.main.js`): `vscode.audioPreview` opens
  `*.{mp3,wav,ogg,oga}` only, so `.opus`/`.m4a`/`.aac`/`.flac` cards also offer Open in Default App (the #189 action
  and host checks, extended to these extensions).
- Implementation choices: audio data reaches the webview through the image registry (`aud-<type>-<hash>` keys next to
  `img-…`, the same `images` message and drop/sync), and local audio is read by the thumbnail reader with the audio
  type, so the limit, LRU cache and root checks are shared. Only an allow-list of audio types becomes a `data:` URI;
  a type with parameters (`audio/opus; rate=48000`) plays as its base type, and an unknown type plays by a known
  extension. The chat CSP gains `media-src data:`. `withoutImageData` also drops `audio` block data from the
  transcript cache. Text-only consumers (`textWithFileLinks`) read `[audio]`, as audio did before it became a card.
- Known limit: a player whose item re-renders (a streaming message, a tool call update) is rebuilt, so playback
  stops then; audio usually arrives as a finished block, so this was left as is.
- Review committee fixes (#188 review, PR #277; Claude, Antigravity and Codex reviewers):
  - **Secrets:** audio is never read from files that usually hold secrets: `fileCard` checks the path and name, and
    `readThumbnail` resolves symlinks and refuses a secret target, reading the resolved path inside the resolved
    roots (as #241's text previews).
  - **Type lookups:** extension and MIME lookups use own keys only (`ownValue`), so `x.constructor` no longer
    crashes the chat.
  - **Open in Default App:** the path is resolved once and checked against the resolved session folders unless the
    user already confirmed, so a symlink re-pointed after `fileAction`'s check asks first. A `false` from
    `openExternal` is reported.
  - **Classification:** an `audio/*` type rules out video by extension (`recording.mp4` typed `audio/mp4`), and an
    image never also gets a player (an explicit audio or video type wins over an image name; an image name wins over
    the path's audio extension).
  - **Limits and caching:** embedded text named like audio is limited as text. Blob resources always carry a block
    held by the resource, so keys stay stable and live also without a MIME type. The thumbnail and audio cache key
    includes the size. The transcript cache drops blobs of image, audio and video resources (by type or extension),
    keeping `bytes`.
  - **User messages and names:** a replayed user audio message shows an `[audio]` chip. Unknown audio types are named
    by their subtype (`audio/x-aiff` → `audio.aiff`, else `.bin`). Open on audio VS Code cannot play (`.m4a`, …)
    says so instead of opening a binary text editor.
  - Dropped: "`.m4a`/`.aac` cannot play inline": VS Code 1.151's `libffmpeg.dylib` includes the AAC decoder.
  - Not unit-tested: the symlink race itself (not deterministic); the integration suite still covers the #189
    symlink cases.
- Tests: unit `fileCards.test.ts` (types, names, keys, limits, outside/missing/cached, `[audio]`) and
  `images.test.ts` (data URIs, registry keys, cache stripping); integration `chatFiles.test.ts` (an ACP `audio`
  block in `files-v1` plays inline, Save As writes its bytes, Open uses `vscode.audioPreview`; `send_file` with
  `.mp3` and `.m4a` inside the folder plays inline, `.m4a` offers Open in Default App; an outside `.mp3` has no
  player). `RenderedFileCard.audio` reports a player with data.

### 2026-12-16 — Video file cards (chat spec §2; #189)

- Scope (user decisions, on #189): generic, wherever file cards already work (`resource_link`, embedded `resource`
  blobs, `send_file`), recognized by `video/*` MIME type or `.mp4`/`.webm`/`.mov`/`.m4v`; animated GIF/WebP stay
  images. Card only (video icon and type), no player in the chat webview; Preview/Open use VS Code's built-in video
  preview; Save As for files and embedded video; embedded video is opened from the temporary copy (#187/#145 folder).
- Verified 2026-12-16 in VS Code 1.151 (`workbench.desktop.main.js`): `vscode.videoPreview` opens `*.mp4` and `*.webm`
  only. So `.mov`/`.m4v` cards also offer **Open in Default App** (new `openDefault` file card action), which hands the
  file to the system via `Prompter.openInDefaultApp` (`vscode.env.openExternal`). The host checks the resolved path's
  extension itself (the webview is untrusted, and the system would run any other file it is handed).
- Embedded video without a video extension gets the one of its MIME type (`resource` → `resource.webm`), so its
  temporary copy plays; a local file named without one is recognized by its path.
- Review committee fixes (#189 review, PR #275): Open in Default App resolves the path once, requires `.mov`/`.m4v`
  on both the path and its target, and hands the system the resolved path (a symlink with a runnable name or one
  re-pointed after the check is never opened); a refused click says why. It is not offered, and refused, in remote
  windows (`vscode.env.remoteName`: the file is on the remote host). MIME parameters (`video/webm; codecs=vp9`) are
  dropped before matching, and `video/m4v` is accepted. A local video only its MIME type tells (no extension) opens
  with `vscode.openWith` in `vscode.videoPreview` (verified: it plays it). An `image/*` type rules out video also by
  the file's path; embedded content is judged by the name it is written under (`safeFileName`).
- Unverified: how Antigravity really sends recordings (#9 probe blocked by macOS app-data protection; the agent said
  it would write an `.mp4` into `~/.gemini/antigravity-cli/brain/<sessionId>/`).
- Tests: unit `fileCards.test.ts` (types, cards, embedded names, `openDefault` message); integration
  `chatFiles.test.ts` (`send_file` with `.mp4`/`.mov`: actions, Open in `vscode.videoPreview`, Save As, Open in
  Default App recorded by the test prompter; a MIME-only `recording` link in `files-v1`; forged `openDefault`
  messages for symlinks via `testReceive`, using the card's item id, index and ref now in `RenderedFileCard`).

### 2026-12-16 — Collapsible subagent messages (chat spec §2; #260)

- Scope (user decision, on #260): only the existing session message cards between a session and **its own
  subagents** become collapsible, collapsed by default, in both the parent's and the subagent's chat. Messages with
  delegates or other sessions are unchanged. No new cards or content (a larger first attempt, PR #273, was closed).
- The "↘ from / ↗ to \<title>" line (with its link) is the summary; open state is kept across re-renders like other
  cards (`<itemId>/message`).
- A message counts as a subagent's when the other session is a child the parent's own transcript announced (or a
  walkthrough lists), not only a live subagent node: restored, archived and reconnected sessions have none (review).
- Jumping to one from Search Sessions opens it, like a generated prompt (review).
- Tests: unit `chat.test.ts` (the `subagent` flag); integration `chat.test.ts` (collapsed by default, toggle across
  a re-render); mock `chat-v1` sends the parent's prompt to its subagent as a `session_message`.

### 2026-12-16 — Browser tools: the VS Code settings that withhold them (overview §8; #268)

- Verified 2026-12-16 in VS Code 1.151 (`workbench.desktop.main.js`): `browserView.chatAgentTools` registers the
  integrated browser's agent tools only when `BrowserViewWorkbenchService.isSharingAvailable` is true: chat enabled
  (off when `chat.disableAIFeatures` is on), `chat.agent.enabled` on, `workbench.browser.enableChatTools` on (default;
  `BrowserChatTools` policy), and not an agent-sessions window (unless an agent-host session). Otherwise at most a
  reduced "open page" tool is registered, so Sunbeam's browser group stays off.
- §8: `mcp.browser` names these settings. The "Browser tools off" log and the Share Browser Page hint name the ones
  that are set so as to withhold the tools (read with `vscode.workspace.getConfiguration`; `browserToolBlockers`), and
  otherwise list the version and all three settings. The agent-sessions window condition is not detected.
- Tests: unit `browserMcp.test.ts` (`browserToolBlockers`).

### 2026-12-16 — Browser prompt: allow all sites (overview §8; #269)

- The navigation prompt adds **Allow All Sites for This Session** and **Always Allow All Sites** (user decision).
  "Always" writes `*` to `sunbeam.browser.allowedHosts`; `*` there also matches every host in `hostInList`.
- An all-sites grant covers everything the prompt gates: http/https, `file:` URLs (still only inside the session's
  roots) and back/forward (user decision). `run_playwright_code` grants are unchanged.
- Tests: unit `browserMcp.test.ts` (`*` matching, session and always grants across sessions, files and history).

### 2026-12-16 — Browser tools via VS Code's integrated browser (overview §4, §8; chat spec §2; #71)

- Verified 2026-12-16 on VS Code 1.151.0: VS Code's agent browser tools are listed in `vscode.lm.tools` and an
  extension can call them with `vscode.lm.invokeTool` (no proposed API, no Copilot). The IDs are snake_case
  (`open_browser_page`, `read_page`, `screenshot_page`, `navigate_page`, `click_element`, `type_in_page`,
  `hover_element`, `drag_element`, `handle_dialog`, `run_playwright_code`, `list_browser_pages`); the camelCase names
  in VS Code's docs are reference names. They are internal: no confirmation for extension calls, and they may change.
- §8: new settings `sunbeam.mcp.browser` (default on), `sunbeam.browser.allowedHosts` and
  `sunbeam.browser.allowJavaScript` (application scope; read from user settings only). Security rules for the browser
  tools added. §4: the `mcp/` line lists the tool groups. Chat spec §2: `@browser` in the `@` QuickPick.

### 2026-12-15 — Speed in the header and row; prompt suggestions (overview §3.1, §3.3, §6.1, §6.3; chat spec §2; #88)

- Verified 2026-12-15: `@agentclientprotocol/codex-acp` 2.16.0 exposes speed as `fast-mode` (select `off` / `fast` /
  `ultrafast`) and its sandbox and approval levels as the `mode` option (already the Mode button);
  `@agentclientprotocol/claude-agent-acp` 0.118.0 exposes `fast` (boolean, or select `off` / `on`). ACP:
  `prompt_suggestions_update` and the `session.promptSuggestions` client capability are a draft (SDK 2.13.2 unstable
  types).
- §6.3 and chat spec: the header has a Speed button; a boolean flips with one click (handled in `ChatPanels`, not
  `sunbeam.changeSetting`, which keeps the On/Off QuickPick for the panels). §6.1: the row description adds the speed
  value's label when faster than the default (`speedTag` in `model/config.ts`).
- §3.1/§3.3, §6.3: prompt suggestions as chips above the composer, filling the input on click; new setting
  `sunbeam.chat.promptSuggestions` (default on).
- Implementation choices: the capability is sent in `initialize`, so turning the setting on takes effect for agents
  started afterwards (off hides the chips at once). The v1 driver uses the stable SDK, which does not know the
  variant: it comes through the unknown-update path (an info log line per update), which already passes it to the
  adapter. Suggestions are composer text: `resource_link` blocks become Markdown file links, as sent prompts are
  written. Blank and duplicate suggestions are dropped. The webview hides the chips right after Send, until the host
  sends a different list.
- Deviation from the draft: the draft keeps the latest list until the agent sends another. Sunbeam drops it when a
  turn starts (also one the agent starts) and on reconnect: the list answers the turn before, and an agent that sends
  no new list (or `[]` only on the next prompt) would otherwise leave stale chips. A prompt that fails at once loses
  them.
- Review fixes: the one-click toggle applies only to the header's boolean Speed option (any other id goes through
  `sunbeam.changeSetting`); a select speed of `on` shows as `Fast`; a locked composer (#180 reset) hides the chips
  and ignores clicks on them.
- Out of scope, moved to #253: session goals (`/goal`) and Codex's suggestions. Both are sent only to JetBrains AIR
  clients (`clientCapabilities._meta.jetbrains.air`), and Sunbeam does not claim to be one.

### 2026-12-15 — Review button runs Review branch; Review Branch Committee (overview §6.3, §6.6; chat spec §4, §4a; #248)

- Chat spec §4: the composer's Review button sends Review branch at once; the kind QuickPick stays on the palette's
  Review Changes…. New Review Branch Committee button, command, Session Info entry and `//` prompt; §4a: the required
  built-in `review-branch-committee`, the `{{reviewPresets}}` variable and the `organization` badged icon.
- Overview §6.3: `delegate` `wait: false`, `get_delegate_result` `delegateIds`, and the turn-scoped cap allowance
  (a committee turn may start one delegate per review preset beyond `delegation.maxRunning`).
- Implementation choices: the allowance (`CapAllowances`) is opened by `SessionService.prompt` for the prompt that
  carries it (also when it waits in the queue) and closed when the turn ends; each harness/preset pair is usable once
  per turn and given back when its launch fails; a scope opens once, so a resent prompt gets none. Review fixes: the
  allowance goes with any sent (not steered) prompt whose text contains the current `{{reviewPresets}}` list (so `//`
  Tab-then-send and the slash-command fallback get it too); Run With… refuses `{{reviewPresets}}` prompts; multi-id
  results cut replies to a shared 60,000-character budget (`replyTruncated`); the reviewers are cached until the
  review presets or harnesses change; the button is off by `aria-disabled` so its right-click menu works; unavailable
  `//` rows are dimmed and only show the reason. Sessions record (in memory) whether the built-in MCP
  server was attached (`capabilities.sunbeamMcp`) so the button can say when the agent cannot delegate. Delegates work
  in the caller's folder (`worktree: false`). Per-harness overrides of the committee prompt are possible like any
  prompt; the delegates' review text is the one in the committee body, not the Review branch prompt. Second review
  round: the 60,000-character budget always holds (no per-reply minimum); a settled launch id is kept until a tool
  has resolved it (up to 500 waiting, then the newest 20 resolved), so a large committee can still collect its early
  reviewers; review commands with a customized prompt that uses `{{reviewPresets}}`, and prompt-editor sends without
  an open chat, get the allowance like chat sends; dismissing a committee notice no longer opens Manage Presets.

### 2026-12-15 — Manage Presets master-detail layout (overview §6.6; #240)

- §6.6 rewritten for the list + editor layout: designations strip at the top, list grouped by harness in New Session
  order (the #237 model groups are dropped, so drag and drop can show the order), editor with Start Session, Use this
  preset, sticky Save/Revert, Save / Discard / Cancel before switching, narrow layout. The default preset is described
  as what New Session is filled in with (and, in future, what Sunbeam starts sessions with), not what sessions start
  with.

### 2026-12-15 — HTML `send_file` previews (chat spec §2; #243)

- Chat spec §2 file cards: HTML files sent with `send_file` show a sanitized static preview (new "HTML previews"
  bullet); the "HTML keeps only the card" note is gone. SVG still keeps only the card.

### 2026-12-15 — `send_file` previews inline (chat spec §2; #241)

- Chat spec §2 file cards: `send_file` cards show images large, Markdown rendered and text/code highlighted inline,
  capped at 400 px / 20 lines with "Show more"; other file cards are unchanged. HTML and PDF are follow-ups #243, #242.

### 2026-12-15 — Manage Presets (overview §6.6, §8 Settings; chat spec §4a; spec 07 §1; AGENTS.md; #237)

- Overview: new §6.6 Manage Presets (an allowed webview, user decision #237, recorded in AGENTS.md); §8 Settings:
  `defaultPreset`, `harnessDefaultPresets`, `reviewPresets` (application scope).
- Spec 07 §1: fields 1 and 2 start from the default preset and the harness default presets; Save as Start Option's
  confirmation offers Manage Presets. Chat spec §4a Run With…: review presets first; a single one runs without asking.

### 2026-12-15 — Delegates archive with their caller (overview §5, §6.1; #236)

- §6.1: delegate rows offer Archive / Unarchive and Delete (same rules as other sessions). Archiving a caller archives
  its delegates; unarchiving it restores the ones archived with it. After a window restores, delegates of archived
  callers are archived and ones whose caller is missing are forgotten.
- §5: `delegate.archivedWithCaller` on the record.
- Review: an orphaned delegate that owns a worktree Sunbeam created is archived, not forgotten; archiving a delegate
  whose turn runs asks first and ends the turn.

### 2026-12-14 — File cards: outside-file confirmation per item and path (chat spec §3; #210)

- Chat spec §3 file cards: the "Open it anyway?" yes is remembered per `<itemId>/<path>` instead of per card position,
  so a `tool_call_update` or v2 message update that swaps a card's file asks again. Each card carries `ref`
  (`fileSourceRef`: the kind plus the path, the URI, or a content hash and the name of embedded content), and
  `fileAction` sends it back; `fileCardSource` returns `'changed'` when the card now resolves to something else or
  its item no longer has that card, and the panel refuses the action (logged, status bar "The file changed; click it
  again"). Embedded content hashes are cached per ACP block (images, image blobs); text resources are hashed on each
  render.

### 2026-12-14 — Shown tool calls fold into lines again (chat spec §2; #233)

- Chat spec §2: with tool calls shown, each run is one line (the #81 / #118 lines, restored) that expands to the
  run's collapsed cards; failed tool calls now fold into the line too (counted, no card of their own). Hidden is
  unchanged from #231 (no trace). The group logic lives in `toolVisibility.ts`.

### 2026-12-14 — Generated prompts collapsed; tool calls toggle hides them entirely (chat spec §2; #231)

- Chat spec §2 user messages: prompts sent by the slash-command fallback, Sunbeam: Review and Fix (one or several
  review findings) show collapsed under their name; a click toggles the text. Other sends (typed, a library prompt
  picked in the composer) are unchanged. The name (`title`) lives on the transcript item and queued prompt; v1 sets
  it on the local message, v2 on the next new user message the agent reports (by ID for a steer). Replayed history
  has no name and shows expanded (accepted). Review follow-ups: a v2 steer is named by the message ID its response
  reports (before or after the message arrives); a v2 prompt's pending name goes only to a user message that is
  the text sent (a whole message: equal; a first chunk: a start of it, provisionally until the message diverges or
  the turn's end confirms the ID, which moves the name to the right message). Queued names survive a `/clear`
  replacement (#178 hand-off). Queued prompts restored to the composer lose
  their name (documented, not kept: the draft merges them).
- Chat spec §2 hidden tool calls: the group lines of #81 / #118 and their counts are gone (restored as the shown
  state in #233). Hidden tool calls leave no trace, failed ones included; only pending permission requests stay. A
  walkthrough's command reveals just its card until the setting changes. `toolGroups.ts` became `toolVisibility.ts`.

### 2026-12-14 — File cards: no automatic checks outside the session's folders (chat spec §3; #209)

- Chat spec §3 file cards: network locations (`file://host/…`, UNC and `//` paths) are Copy-only link cards; files
  outside the roots are not stat-ed until the user acts on the card; opening asks before any file-system access.

### 2026-12-14 — "Too large to show" only for inline content (chat spec §3; #211)

- Chat spec §3 Inline limit: only cards that would show content inline are flagged (an image inside the session's
  folders, embedded image data, embedded text); other files are not, whatever their size.

### 2026-12-14 — Slash commands and the Prompt Library (chat spec §4a; #223)

- Chat spec §4a: built-in ids follow the slash command names; new optional built-ins for commands not every
  harness runs; the `{{parameters}}` variable; the slash-command fallback and its setting.

### 2026-12-14 — Temporary sessions review follow-ups (overview §6.1; chat spec §4a; #139)

- Overview §6.1 Temporary group: a running row shows `running` instead of a duration; palette Rename and Archive
  refuse temporary sessions, Close cancels a running one and Delete is the row's own Delete; the keep cap also
  applies at startup and 2 s after the setting last changed.
- Chat spec §4a Transform: the result runs from the first line that is just `<result>` to the last line that is just
  `</result>` (else the first `<result>` to the last `</result>`); the prompt editor locks when Improve is clicked,
  before its QuickPicks.

### 2026-12-14 — Save as Start Option; Remote Control checkbox (spec 07 §1, overview §5, §9; #222)

- Spec 07 §1: field 2b (Remote Control checkbox) and the **Save as Start Option…** button; §1a prefills the
  checkbox. Overview: `startRemoteControl` on the record, `remoteControlCommand` in `sunbeam.harnesses`.
- The built-in Claude Agent "Remote Control" preset is gone; the checkbox replaces it.

### 2026-12-14 — Harness probe checked with real agents (overview §8; #213)

- Overview §8 Harness probe: every model is switched to from the default session (drifted options are set back
  first); files an agent keeps for the probe session (Antigravity `agy`) are deleted by the probe's session id once
  the agent has exited.

### 2026-12-14 — No Other Settings row in Session Info (overview §6.1; spec 04; #218)

- §6.1 Settings rows: the collapsible Other Settings row is gone. Its options (Model Config, Speed, `other`) and the
  Agent Instructions row are Settings rows of their own after Model and Mode, with the `gear` codicon. `fieldRows`
  still builds the `other` row (the session row tooltip lists the options from it); Session Info expands it in place.
- Spec 04 §1a also corrected: Context is under Environment (#216).

### 2026-12-14 — Flat session children; Context under Environment (overview §6.1, §6.2; #215, #216)

- §6.1: the Subagents and Delegates category nodes are gone (#215); subagent rows, then delegate rows, are direct
  children of the session (or subagent) row. The `delegatesNodeDescription` helper was removed with the node.
- §6.1/§6.2: the `Context` row moved from Settings to the end of Environment (#216); Environment now also shows
  when there is only a Context row. Rows under Other Settings show the `gear` codicon so they read as nested.

### 2026-12-14 — Harness probe; settings in New Session (overview §4, §5, §6.5, §8; phase 7 spec §1; #212)

- Overview §8: new **Harness probe** paragraph (when it runs, what it sends, closing, caching, failures). §4: the
  short-lived connection is also used for probes. §5: `SessionRecord.startConfigOptions`. §6.5: Manage Harnesses
  shows the probed agent name and version. §8 Persistence: a never-prompted session starts fresh with its settings.
- Phase 7 spec §1: New Session field 2a, Settings (Model, Effort, Mode, then speed / model config / other).

### 2026-12-14 — File cards for files agents return (chat spec §2, §3; overview §8 settings; #187)

- Chat spec §2: `image`, `resource_link` and `resource` blocks in tool calls and agent/thought messages are file
  cards with actions (Preview, Open, Open to the Side, Save As, Reveal in Explorer / File Manager, Copy Path), placed
  where the block came in the message. New setting `sunbeam.chat.inlineContentLimit`. New `send_file` tool.
- Chat spec §3: the `fileAction` webview message.
- Overview: `mcp.uiControl` now also covers `send_file`.

### 2026-12-14 — Session settings move to Session Info (overview §6.1, §6.2; specs 03, 04; #203)

- §6.1: the Sessions panel's Config node is gone; session and subagent rows expand to Subagents and Delegates only.
  The field rows are now the Session Info **Settings** rows (Model, Mode, Context, Other Settings).
- §6.2: the Branch section is now **Environment** (branch row, Working Directory, one row per additional directory; a
  missing folder is flagged on its row instead of a warning row above the sections), followed by **Settings**.
  Settings are read-only for subagents, delegate and temporary sessions.

### 2026-12-12 — Crossed-out tab icon for archived sessions (overview §6.3; #200)

- §6.3: an archived session's chat tab (and any open subagent tabs of it) shows a dimmed, diagonally crossed-out
  variant of its harness icon; the tab title and prompt editor tab are unchanged.

### 2026-12-12 — Answered permissions behave like tool calls (chat spec §2, §5; #162)

- §2: answered permission cards have the tool-call card style; hidden tool calls fold answered permission requests
  into the run, count them ("5 tool calls, 2 permissions, 1 failure", zero parts left out) and keep pending ones.
- §5: answered permission cards are compact one-line cards that expand to their details.

### 2026-12-12 — Green Quota bars (overview §6.2a; #191)

- §6.2a: a normal meter's bar is green (`charts.green`), on a neutral track for every state.

### 2026-12-12 — Compact Quota meters (overview §6.2a; #186)

- §6.2a: each meter takes two lines around its bar: pool name and percent left above, meter label and reset below.
  The pool heading row is gone; the pool name repeats on every meter of the pool, in normal text.
- §6.2a: meters without a percent (a credit balance, an amount used without a limit) are no longer shown, in the
  view or the status bar; neither is a pool they leave empty.

### 2026-12-12 — Quota view and status bar (overview D4, §6.1, new §6.2a; AGENTS.md; #183)

- New §6.2a: a Quota webview view below Session Info and one status bar item per meter; D4 and the AGENTS.md webview
  list name it as an exception. The Account Limits row (§6.1, #51) is removed.

### 2026-12-11 — Reset session button (chat spec §2, overview §6.3; #180)

- A composer button right of Dictate replaces the session for any agent, with the `/clear` logic of #178.

### 2026-12-11 — `/clear` for agents that refuse it (overview §6.3; #178)

- A `/clear`, `/reset` or `/new` that the agent refuses (Claude Agent ACP 0.117+) is not sent: a new session takes
  the old one's place, and the text after the command is its first prompt.

### 2026-12-11 — Registry harnesses and Manage Harnesses (overview D3, §6.5, §8 Settings; AGENTS.md; #160)

- `sunbeam.harnesses` entries take `registryId` (launch any ACP Registry agent) and `enabled: false`. New §6.5:
  the Manage Harnesses tab, a new allowed webview (user decision, recorded in AGENTS.md). D3 is unchanged: the
  built-ins stay Claude Agent, Codex and Antigravity; the registry browser pins four agents as Popular.

### 2026-12-11 — Finding fix buttons, selection, Fix All / Fix Selected (overview §6.3; chat spec §4, §4a; #164)

- "Ask agent to fix" under each finding card became a `lightbulb-sparkle` icon button at the end of the title row.
  From two fixable findings each card gets a checkbox and a Fix All / Fix Selected (N) button follows the cards.

### 2026-12-11 — Delegate sessions (overview §5, §6.1, §6.3; #29)

- New record field `delegate` (`callerId`, last `turn`). Delegates show in a Delegates node under their caller with
  their own menus, have a read-only chat with a caller banner, and are never reconnected by a window load.

### 2026-12-11 — Sunbeam MCP server: configuration tools (overview §8 Settings and Security; #158)

- `sunbeam.mcpServers` scopes are layered by whole entry (§8 Settings): a workspace entry replaces the user entry
  of the same name instead of being merged with it (review finding P1).

- New setting `sunbeam.mcp.configuration` (default on, never in untrusted workspaces): tools to list and change MCP
  servers, harnesses and start presets, each change confirmed. The protocol log's trace payloads now also redact
  secret text inside strings (`redactSecrets`), not only values under secret-named keys.

### 2026-12-11 — Sunbeam MCP server: UI control tools (overview §4, §8 Settings and Security; #158)

- New setting `sunbeam.mcp.uiControl` (default on, never in untrusted workspaces): Prompt Library, session and
  navigation tools on the built-in `sunbeam` MCP server. Each tool group is now read at every MCP request.

### 2026-12-11 — Built-in Sunbeam MCP server (overview §3.4, §4, §8 Settings and Security; #66)

- New setting `sunbeam.mcp.ideContext` (default on): every session gets the `sunbeam` MCP server with read-only IDE
  context tools, served over MCP over ACP (`mcp/message`, now a client request we serve) or loopback HTTP or a stdio
  bridge. Shared host for #29 and #158.

### 2026-12-11 — MCP servers on session setup (overview §3.2, §4, §8 Settings; #66)

- New settings `sunbeam.mcpServers` and per-harness `mcpServers` / `readMcpJson`; the session folder's `.mcp.json`
  is read too. The resolved servers go into `mcpServers` on `session/new`, `session/load` and `session/resume`
  (was always `[]` on v1 and absent on v2). New folder `src/mcp/`.

### 2026-12-11 — Finished temporary sessions look disconnected (overview §6.1; #156)

- A done or cancelled temporary session's row shows `debug-disconnect` ("Disconnected — done" / "Disconnected —
  cancelled") instead of the green `pass-filled` / `circle-slash`; the green check read as a connected session's new
  result. Failed and interrupted runs keep `error`. The sessions already disconnected; only the icon changed.

### 2026-12-10 — Antigravity prefers the local `agy acp` (overview D3; #150)

- Built-in launch precedence: a `sunbeam.harnesses` `command`, then the harness's local CLI, then the ACP Registry.
- **User decisions (#150, 2026-12-10):** look up `agy` on PATH, then `~/.local/bin`; use it when `agy acp --help`
  exits 0, without a version comparison; keep `agy`'s default data dir (`~/.gemini/antigravity-cli`, shared with the
  CLI); partial settings `args` are appended after `acp`; the registry entry still supplies icon and description.
- New record field `launchVariant` (overview §5): sessions reconnect with the implementation that created them
  (review finding on PR #155).

### 2026-12-10 — Reconnecting sessions the agent cannot resume (overview §5, §8 Persistence; #152)

- New record fields `neverPrompted` and `reconnectFailed`. A session that never ran a prompt is started fresh on
  reconnect; a resume/load the agent refused is not retried automatically; error `data` reasons are shown and logged.
- **User decisions (#152, 2026-12-10):** start fresh (not drop, not leave disconnected); stop auto-retry after an
  agent refusal, with Reconnect / Start new session here / Archive in the banner; log and show the error data.

### 2026-12-10 — Prompt Library view grouped by source (chat spec §4a; #146)

- The Prompt Library view groups prompts as Built-in, User, Repository and Not used, with a title-bar toggle to a
  flat list.

### 2026-12-10 — Image attachments and inline images (chat spec §2, §4; #59)

- Pasted and dropped images become image attachments sent as ACP `image` blocks when the agent accepts images; image
  blocks in tool calls and messages render inline and open in VS Code's image preview; the transcript cache keeps
  placeholders only.

### 2026-12-10 — Badged prompt icons (chat spec §2, §4a; #140)

- Buttons and commands that run a Prompt Library prompt get badged icons (`sunbeam-prompt-*`) from Sunbeam's own
  icon font; the prompt editor's Improve button changes from `sparkle` to `wand` (the badge is a sparkle).

### 2026-12-10 — Temporary sessions (overview §5, §6.1, §6.3, §8 Settings; chat spec §4a; #134)

- New temporary sessions: Run With… (harness + start preset) on Review and on the prompt editor's new Improve button
  runs a Prompt Library prompt once in a short-lived session in the original's folders; a card in the original chat
  brings the outcome back. New variables `{{input}}` (marks a transform) and `{{transcript}}`, built-in Improve
  prompt, a Temporary group in the Sessions panel and the setting `sunbeam.temporarySessions.keep` (default 10).
- **User decisions (#134, 2026-12-10):** closing or deleting the original cancels its runs; a window reload marks a
  running one interrupted and does not reconnect it; the agent's copy is deleted (`session/delete`, where supported)
  right after the turn instead of closed.

### 2026-12-10 — Prompt Library (overview §4, §6.3; chat spec §4, §4a; AGENTS.md; #131)

- New Prompt Library: `//` in the composer (and a Prompt library button), a Prompt Library view under AI Sessions, a
  form editor, built-in review prompts, the user library (synced) and repository prompts in `.sunbeam/prompts/`.
- **#82 changed (user decision, #131):** the Review actions always send their Prompt Library prompt; the agent's own
  review commands are only sent when a harness override says so. A Review File action is new.
- **AGENTS.md amended (user decision, #131):** the Prompt Library editor is an allowed webview; new folder
  `src/prompts/`.

### 2026-12-10 — Dictation through the operating system (chat spec §2; #128)

- The mic button starts the OS dictation (macOS Dictation, Windows voice typing) into the focused draft instead of
  opening a scratch editor with VS Code's Editor Dictation; the Insert/Cancel commands are gone.

### 2026-12-10 — Drawn button tooltips (chat spec §2; #125)

- Native `title` tooltips never show in the chat webview; the chat draws its own, for buttons, on mouse hover.

### 2026-12-10 — Plan toggle; custom toggle icons; collapsed re-show (chat spec §2; #122)

- A header toggle and the setting `sunbeam.chat.showPlans` hide the plan cards in the chat (no placeholder); Session
  Info keeps the plan.
- Walkthroughs and plan cards turned back on show collapsed. The two toggles use custom walking-man and checklist
  icons, crossed out while hidden.

### 2026-12-10 — Walkthrough toggle; stable chat buttons (overview §6.3, chat spec §2; #120)

- A header toggle and the setting `sunbeam.chat.showWalkthroughs` hide the walkthrough cards (no placeholder).
- The header and composer update their elements in place so that native button tooltips can show while a turn
  streams.

### 2026-12-10 — Expandable hidden tool call groups (chat spec §2; #118)

- With tool calls hidden, each group line expands to show its run's cards (compact, individually openable); the line
  is no longer "not clickable".

### 2026-12-10 — Shell tool calls (chat spec §2; #112)

- Shell commands are titled with the agent's description and shown as highlighted code (heredoc bodies in their
  interpreter's language). The files a command changed are measured with git snapshots around it (exact diff) or,
  outside git, a file watcher; they show on the card and join Modified Files with the new source `shell`.

### 2026-12-10 — Turn walkthrough (overview §6.3, chat spec §2–3; #73)

- Each turn that did work ends with a walkthrough card in the chat: changed files (diff vs merge-base), commands with
  their exit status, completed plan steps, subagents started, cost difference and context change. The turn-end
  notification summary and a Session Info "Last turn" row were split out (#113, #114).

### 2026-12-10 — Rich chat Markdown (chat spec §2; #69)

- Agent Markdown in the chat gains syntax-highlighted code, LaTeX (MathML) and Mermaid diagrams; copying gives the
  source. The Focus View part of #69 was already done (user) and is out of scope here.

### 2026-12-10 — Search Sessions (overview §6.1; #77)

- The Sessions view title gains Search Sessions: a QuickPick over the titles and chats of every session, archived
  ones and subagents included; a pick opens the chat at the match.

### 2026-12-10 — Base branch compares against its upstream (overview D7, §6.2, §7; phase 5 spec; #107)

- A session working directly on its base branch now compares against `git merge-base <upstream> HEAD`, else
  `HEAD`, instead of `startCommit` (user decision, #107).

### 2026-12-09 — Remove Pin (overview §5, §6.1; phase 3 and 7 specs; #102)

- `SessionRecord.pinned` and the Pin/Unpin context-menu entries are gone. The §6.1 description shows only the
  `archived` marker. The order is manual (#98), so pinning had no effect beyond the word "pinned".

### 2026-12-09 — Agent instructions (overview §3.2, §6.1, §8 Settings; #55)

- New setting `sunbeam.agentInstructions` (+ per-harness `agentInstructions`): text appended to every session's
  system prompt via ACP `systemPrompt` (`append` only) on new, load and resume. Shown as `Agent Instructions` under
  Config → Other Settings in the Sessions panel.

### 2026-12-09 — Remove finished subagents (overview §6.1; #106)

- A finished subagent's inline Cancel is replaced by Remove (`close`), also in its context menu. Remove hides it and
  its nested subagents from the Sessions panel until it runs again; the chat card still opens its transcript.

### 2026-12-09 — Subagents in the Sessions panel (overview §6.1, §6.2, §6.4; #103)

- A session's children are now a **Config** node (the former field rows) and a **Subagents** node (only with
  subagents). Subagent rows mirror session rows, with their own read-only Config and nested Subagents.
- The Session Info Panel has no Subagents section any more; selecting a subagent in the Sessions panel drills it in.
  `docs/specs/04-session-info-panel.md` still describes the old section (historical phase spec; the overview wins).

### 2026-12-09 — Answered questions expand to show the answers (chat spec §5; #95)

- Answered elicitation cards are collapsed (question + outcome) and expand to the questions and the submitted
  answers; accepted answers persist in the transcript cache.

### 2026-12-09 — Mid-turn steering and async questions (overview §6, chat spec §4–5; #84)

- Steer sends a prompt into the running turn (button left of Send / Stop, `Cmd/Ctrl+Enter`, prompt editor); Enter
  still queues. v1 uses the `_session/steering` extension, v2 an immediate `session/prompt`.
- Codex async questions (`_meta.codex.delivery: "async"`) keep the session running and survive Stop.

### 2026-12-09 — Prompt editor panel (overview §6.3, chat spec §4, AGENTS.md; #97)

- The prompt editor is now a CodeMirror webview tab right of the chat tab (Plain text / Markdown, toolbar, preview,
  Send / Cancel at the bottom) instead of #94's VS Code text editor. Cancel or closing discards its text.
- **#32 amended (user decision, #97):** webviews are allowed for the chat, the New Session form and the prompt
  editor. The `sunbeam-prompt:` scheme, the Send status bar item and `sunbeam.sendPrompt` are gone.
- New setting `sunbeam.chat.promptFormat` (`markdown` | `plaintext`), set by the editor's format list.

### 2026-12-09 — Prompt editor (overview §6.3, chat spec §4; #94)

- New Edit button, last in the composer's button row: it opens the composer's text in a Markdown text editor
  beside the chat (`sunbeam-prompt:` document, one per session). Send (status bar item, `Cmd/Ctrl+Enter`) sends it
  like the composer and closes the editor. Closing without Send uses VS Code's own save question: Save keeps the text
  in the composer, Don't Save discards it.
- New virtual document scheme `sunbeam-prompt:` (AGENTS.md conventions).

### 2026-12-09 — Renamed to Sunbeam (overview, all specs; #92)

- The extension is now **Sunbeam** ("Sunbeam by SolisCode"): package name `sunbeam`, extension ID
  `soliscode.sunbeam` (publisher unchanged), ID prefix `sunbeam` for commands, settings, views, view containers,
  context keys and persisted state keys (was `soliscodeAiCoder`), document schemes `sunbeam-plan:` and
  `sunbeam-edit:`. The repository is `soliscode/sunbeam` (GitLab until 2026-12, now GitHub). The activity bar
  and Sessions view keep "AI Sessions".
- No migration: settings, workspace/global state and storage folders from earlier dev builds (old prefix and
  extension ID) are ignored.

### 2026-12-09 — Slash-command completion (overview §6.3, chat spec §4; #80)

- Commands match anywhere in the name, ranked exact → prefix → word start → other → description; the matched
  characters are highlighted.
- The popup is a name list with a details pane beside it (below it under 420 px) that follows the keyboard and mouse.
- After `/<name>` and a space, a settings command lists its values; picking one applies it at once as a config change, also
  while idle. Other commands show the agent's input hint in the input.
- ACP check (SDK 2.13.2, the latest): commands still have only an unstructured hint (v1 `input.hint`, v2 tagged
  `{type: "text", hint}` with `_`-prefixed custom types reserved). No structured arguments.
- Implementation choices: the ranking lives in `src/chat/webview/completion.ts` (pure, unit-tested). A picked value
  is sent as a new `applySetting` webview message (`SessionService.applySettingsCommand`), because `/model sonnet`
  typed while idle still goes to the agent as a prompt (#56); attachments stay for the next prompt. The narrow
  layout uses a container query on the composer. Test mode reports the popup and accepts `testKey`, `testHover` and
  `testWidth`.

### 2026-12-09 — Keyboard shortcuts and prompt history (overview §6.3, chat spec; #62)

- `Cmd/Ctrl+Esc` toggles focus between the editor and the last active chat; `Alt+K` adds the selection to that chat
  without a picker; in the composer `ArrowUp`/`ArrowDown` recall the session's prompts, `Shift+Tab` switches the
  mode and `Escape` cancels the running turn once no popup is open.
- "Add Selection to Chat" no longer asks which session when there is a last active chat or a selected session.
- A history button in the composer's button row lists the earlier prompts to put one back into the input.

### 2026-12-09 — Composer button row (chat spec; #91)

- The composer's buttons moved to one row under the input: Attach (paper clip) and Slash commands ("/") on the left,
  Send at the right end, turning into Stop while a turn runs and nothing is typed. The "@" button and the composer's
  Cancel button are gone (the header's Cancel stays).

### 2026-12-09 — Hidden tool calls (chat spec; #81)

- New setting `sunbeam.chat.showToolCalls` and a header button that toggles it. When off, each run of
  consecutive tool calls is one line: the running tool, then "N tool calls, M failures". Failed calls keep their
  card.

### 2026-12-09 — A new checklist hides the finished one (overview §6.2, spec 04; #58)

- When a checklist's entries are all completed and new entries are added to the same plan, Session Info shows only
  the new entries.

### 2026-12-09 — Tool call card look (chat spec; #57)

- Tool call cards use the chat background and the theme's `panel.border` outline. Other cards are unchanged.

### 2026-12-09 — Settings commands during a turn (overview §6.3, chat spec; #56)

- Settings slash commands typed during a turn are applied at once as config changes instead of being queued.

### 2026-12-09 — Sessions panel title and status icons (overview §6.1, §6.4; #54)

- The Sessions view and its activity-bar container are titled "AI Sessions".
- Session rows in the Sessions panel use colored SVG status icons instead of colored `ThemeIcon`s.

### 2026-12-09 — Built-in harness default env (overview §6 Settings; #53)

- A built-in harness can carry a default env. It applies over the registry env and under the `harnesses[].env`
  setting, including when a setting replaces the command. Claude Agent's is `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`.

### 2026-12-09 — Session Info section order (overview §6.2; phase 4; #52)

- Subagents now comes right after Plan, before Modified Files.

### 2026-12-08 — Sessions panel: Account Limits row (overview §6.1; #51)

- New `Account Limits` row after `Context` for agents that advertise the unstable ACP `quota` capability.

### 2026-12-08 — Session Info: plan steps and the checklist next to the plan document (overview §6.2; phase 4; #49)

- The Plan section shows the latest plan document and the latest checklist together. A new plan replaces only the
  plan of its kind (#43 replaced any plan).
- Steps and their statuses come only from the ACP checklist (`items` plan entries). A Markdown plan shows its document
  row only; steps are not parsed from it (user decision: parsed steps never update and are unreliable).

### 2026-12-08 — Chat: collapsed tool calls take one line (phase 6 §2; #48)

- A collapsed tool call card is one line, with the title cut off by an ellipsis and the full title as its tooltip.

### 2026-12-08 — Chat: queue prompts while the agent works (overview §6.3; phase 6 §4; #47)

- The input no longer turns off while a turn runs. Enter queues the prompt; queued prompts are sent in order when
  the session is idle. Cancel and a disconnect put them back into the input.

### 2026-12-08 — Branch row shows the base in use (overview §6.2; #44)

- The base next to the branch is the ref the merge-base is computed against, not the base recorded at the start.

### 2026-12-08 — Session Info shows only the current plan (overview §6.2; phase 4; #43)

- The Plan section shows the plan the agent sent or changed last. A new plan replaces it; a `/clear` prompt and any
  reconnect empty it; replayed or cached plans are not shown there. The chat keeps every plan.

### 2026-12-08 — Modified Files: session changes, Source Control letters (overview §3, §6.2; phase 4; #41)

- The agent view lists only the files changed in the current session run. A `/clear` prompt and any reconnect empty
  it. Replayed or cached history adds nothing.
- The status letter is the one Source Control shows (staged and unstaged changes against HEAD), not the diff against
  the merge-base.

### 2026-12-08 — Chat header settings on the harness row (phase 6 §2; #40)

- The Model / Thought / Mode buttons moved onto the harness row, with short labels and no border.

### 2026-12-08 — `/clear` clears the chat (overview §6.3; #38)

- The chat view starts at the last `/clear` prompt; the stored transcript keeps the full history.

### 2026-12-08 — Chat header settings (overview §6.3; phase 6 §2; #37)

- The chat header shows Model, Thought Level and Mode; on connected top-level sessions they open the Sessions panel's
  QuickPick.

### 2026-12-08 — Sessions panel expanded rows (overview §6.1; phase 3 §2, §4; #36)

- Order: Working Directory, Model, Thought Level, Mode, Context, Other Settings. "Usage" is now "Context".
- No Session ID row; Model Config and Speed moved under Other Settings.
- The Model row shows the resolved model for a `default` choice.

### 2026-12-08 — Session title set at creation (overview §5, §6.1; phase 7 §1, §1a; #34)

- §5: `SessionRecord.fixedTitle`; `titleOverride` also holds the title set at creation or import.
- §6.1: sessions with `fixedTitle` skip the agent's title in the label fallback.
- Phase 7 §1: the Title field; §1a: the replacement's title comes from the prefilled form, not from copying
  `titleOverride`.

### 2026-12-08 — Requires-action icon (overview §6.4)

- The "Requires action (needs you)" row now uses `question` instead of `bell-dot`; the color stays
  `charts.yellow`. The tooltip text is unchanged ("Needs your input" / "A subagent needs your input").
- Code: `statusOf` in `src/views/sessionPresentation.ts` (Sessions panel rows, chat header, Session Info). The icons of
  the two related commands also changed in `package.json`: Respond to Pending Request… and Show Session Needing
  Attention. Tests: `test/unit/sessionsPanel.test.ts`, `test/integration/sessionsPanel.test.ts`.
- `question` is no longer free for "unknown": that state has used `debug-disconnect` since the first §6.4
  revision. The Session Info "Proposed plan" row (#31) also uses `question`, with the same meaning (waiting
  for you).
- Older entries below that mention `bell-dot` describe the code at the time.

### 2026-12-08 — Status icon table (overview §6.4)

- Added overview §6.4: one status icon table for both panels, the chat header and the status bar. Built-in
  codicons with theme colors, a distinct shape per state, the state repeated in the tooltip text, and only active
  states animate. Adds new states for unseen result, error/refusal, cancelled, reconnecting, subagent without a
  state, and archived. Plan-entry icons are listed there too.
- §6.1 collapsed row now refers to §6.4. Pinned is a `$(pinned)` description prefix, never the icon. The old
  `sync~spin` for running and `question` for unknown are replaced (running → `loading~spin`; `sync~spin` now
  means reconnecting; unknown → `debug-disconnect`).
- Phase 3 spec: the collapsed-row icon comes from §6.4, incl. the unseen-result and stop-reason variants.
  Phase 4 spec: a subagent without a state uses `ellipsis` (was `circle-small`).
- No code change: phases 3 and 4, which render these icons, are not implemented yet.
- **Codicon check**: the project does not depend on `@vscode/codicons`. `ThemeIcon` IDs resolve against the
  codicon font bundled with VS Code. For the minimum engine, VS Code 1.106 bundles vscode-codicons **0.0.41**
  (`cgmanifest.json`, commit `906a020`). All IDs used in §6.4 and the plan-entry icons exist in 1.106's
  `codiconsLibrary.ts` and on current VS Code `main`: `loading`, `bell-dot`, `pass-filled`, `circle-outline`,
  `error`, `circle-slash`, `sync`, `debug-disconnect`, `ellipsis`, `archive`, `circle-large-outline`, `pinned`.
  The theme colors `charts.blue`, `charts.yellow`, `charts.green`, `descriptionForeground`, `errorForeground` and
  `disabledForeground` are all registered in 1.106.
- Follow-up: the "seen" timestamp was missing from the §5 data model → resolved in phase 2 (#16).

## #317 — A permission answered just before a crash keeps its outcome ✅

Branch: `fix/317-permission-outcome-cache`. Decisions recorded on #317.

- **Immediate write on answer:** `SessionStore.removePending` fires a new immediate event, `onDidCloseRequest`, when a
  request card gets its outcome (answered, declined or cancelled). It fires before the answer reaches the agent.
  `SessionService` then calls `TranscriptCache.writeNow` for that session, which drops the scheduled write and writes
  after any write already running. As with the debounced path, nothing is written during a replay or when
  `sunbeam.transcript.cacheItems` is 0. Before, the outcome reached the file up to about 1 s later (the store's
  50 ms plus the cache's 1 s debounce), so a crash in that gap lost it. Now the gap is the time of one file write.
  Saving before sending the answer was rejected: it delays every answer and can record one the agent never got.
- **Restored label:** a cached card without an outcome now shows "No answer recorded" instead of "Not answered". The
  cache only shows that no answer was saved, not that the user did not answer.
- **Tests:** a phase 8 unit test answers and cancels a request through `TrackingBroker` with both debounce windows at
  60 s and checks that the file holds each outcome within 2 s. It fails without the new event. The hydrate test
  expects the new label. The 150 ms host kill from the issue is not automated; the unit test covers the write it
  depends on.
- `npm run check:full` passed: 1023 unit and 279 integration tests; lines 90.73 %, branches 86.64 %.
- **Review committee** (Claude Opus 5.5, Antigravity Neon 4, Codex Astra 6.3; three findings, all fixed):
  - **P1, failed reconnect:** a load the agent refused while one of its requests was open emptied the cache file. The
    close cancels the request after `endReplay` emptied the transcript and before `rehydrate` refilled it, so the
    immediate write saved nothing. After the registry retry (#150) the loss was permanent. There is no immediate write
    while a reconnect attempt runs (`attempts`); a reconnect that succeeds schedules its own write. An answer given
    during a successful load therefore waits for the debounce, as before #317. Mock option
    `loadRefusedWithPermission`, scenario `reconnect-load-refused`. A phase 8 test covers it with and without the
    registry retry; it fails without the guard.
  - **P1, old caches:** before this change, a cache written after a restore saved "Not answered" as the card's
    outcome. `hydrate` now shows that exact outcome as "No answer recorded" too (unit test).
  - **P3, form cards:** an expanded restored form card without an outcome read "No answers (No answer recorded)."; it
    now reads "Answers not recorded.", as accepted forms without saved answers do (chat integration test).
  - `npm run check:full` passed after the fixes: 1026 unit and 279 integration tests; lines 90.73 %, branches
    86.68 %.

## #315 — A new permission request no longer takes over an old card after a restart

Branch: `fix/315-request-keys`. Request keys came from a counter that restarted with the extension, while cached cards
keep their keys. After a reload that resumes with the cached transcript, the first new request reused an old card's
key: the old card turned into the new request, and its title and answer were lost, in the cache too.

- **Fix (`src/model/TrackingBroker.ts`):** the key is `<kind>-<random UUID>`, for permissions and elicitations. Existing
  caches need no migration: a new key can't match an old `permission-1`.
- **Tests:** `phase8.test.ts` restarts the store, the broker and the cache over one folder and checks the cards, the
  refused old keys and the saved cache. The golden dumps number the random keys in order of appearance.

## #316 — Queued prompts survive a window reload, quit or crash ✅

Branch: `fix/316-persist-queued-prompts`. Decisions (user, recorded in #316): a separate workspaceState key; text, file
references and selections come back, but images do not; a note only when a prompt may already have been sent; queued
prompts go above the unsent composer draft.

- **Saved copy (`src/model/queuePersistence.ts`):** `sunbeam.queuedPrompts` in workspaceState holds, per top-level
  session and oldest first, the draft a chat panel took but has not saved yet, the restored draft no panel took, the
  prompt being sent and the queue. The store's new immediate `onDidChangeQueue` event writes it on every change,
  without the store's 50 ms debounce. It works with `transcript.cacheItems: 0`, and a history replay does not touch it.
  Delete, forget and replacement (#178) remove the entry. On restore, entries of sessions without a record are pruned;
  `handOff` (Reset, `/clear`) therefore stores the new session's record at once, before moving the queue to it. A
  failed write is logged (never the prompts' text) and never rejects.
- **Restore (`SessionService.restore`):** the saved prompts go into `restoredDraft` (`SessionStore.restoreSavedPrompts`,
  after a draft already there), never into the queue, so nothing is sent until the user presses Enter. The chat panel
  puts the text above what the composer has, which includes the #281 draft, and its attachments back as chips. A
  session started fresh on reconnect (#152: it never ran a prompt, e.g. a replacement holding a handed-over queue)
  passes everything waiting for its composer to the new session (`SessionStore.moveDrafts`).
- **Handed draft:** a draft the panel took stays saved (`SessionLive.handedDraft`) until the webview reports its
  composer draft (#281) with the restore's id (`restoreInput` → `draft` with `restoreId`). The webview's
  `restoreInput` now sends that draft at once; before, a programmatic restore was not mirrored until the next edit.
- **Being sent:** `drainQueue` takes the prompt with `sending: true` (`SessionLive.sendingPrompt`) and waits for that
  mark to be stored before sending (the session counts as busy meanwhile). The mark stays until the turn ends, so a
  crash during the turn gives the prompt back with the note "A queued prompt may already have been sent…". A window
  closing in order (`dispose`) clears it for a prompt whose turn runs and puts one not sent yet first in the queue
  again, so a normal reload shows no note. A send that fails goes back to the composer instead of being dropped,
  noting that it may have been sent once its request went out. Stored means accepted by VS Code's storage, which
  writes to disk shortly after: a crash of the whole application right then can still lose the last change.
- **Attachments:** pasted images are not saved (base64 data; the transcript cache drops them too). Their names are
  (`QueuedPrompt.droppedImages`), merged with the prompts, so the note names them all ("a.png, b.png, c.png and 2
  more were not kept…"). A prompt's generated-prompt title (#231) and turn scope (#248) are not saved: as after a
  cancel, the composer gets the text back.
- **Notices:** restore notes stay in the composer until dismissed (new Dismiss link), edited or sent, instead of
  hiding after 8 s (`composerNotice` with `sticky`).
- **Left as is:** once the composer has saved the restored draft, it owns it. #281 keeps only its text, so file chips
  taken back into the composer are lost after a further reload. This was already so for any composer attachment.
- **Review committee (Claude, Antigravity, Codex):** all eight findings fixed as above (draft lost on `startFresh`,
  draft dropped before the composer saved it, record not stored before `handOff`, prompt dropped on a failed send,
  "being sent" mark stored after the send, image notice counting too few, rejected writes, notices hiding after 8 s).
  Codex also flagged Alt+K's candidates (temporary and delegate sessions), which came from main (#310) → separate
  issue (#367).
- **Tests:** unit `queuePersistence.test.ts` (saved form, notices, parsing untrusted data, writes, failed writes and
  pruning), `sessionStore.test.ts` (merge order, image names, handed draft, `moveDrafts`, sending slot and hand-back)
  and `sessionService.test.ts` (a failed send goes back to the composer). In `phase8.test.ts`, a reload with resume,
  load and v2, and with the transcript cache off; a prompt sent before the reload does not come back; a crash during
  the send; a handed draft never saved comes back; `startFresh` carries the prompts; an orderly close with a prompt
  in flight and one not sent yet; a draft no chat panel took is kept over two reloads; orphan entries pruned.
  Integration `chatImages.test.ts`: the composer order, the handed draft confirmed, and the notice kept past 8 s
  until an edit.
- `npm run check:full` passed after the review fixes: 1044 unit and 280 integration tests; lines 90.78 %, branches
  86.75 %. A first run failed: the new Dismiss button had no tooltip (#108) and counted as a button beside the input;
  three more chat tests failed only because the first left its permission card unanswered. A missing copyright header
  in `src/chat/selectionTarget.ts` (from main) also failed ESLint and is added.

## #353 — Flaky walkthrough test "the plan toggle hides every plan card" ✅

Branch: `fix/353-flaky-plan-toggle-test`. Test-only fix.

- The plan toggle test snapshots the chat's item ids and expects the same list after hiding the plans (no
  placeholder). The test before it sends a second prompt and waited only for the second user item and the store's
  `idle` state. A logged run showed the second turn renders a user item followed by an agent reply, and nothing more
  (no second walkthrough or plan card 1.5 s later). The store goes idle before the webview renders that reply. The
  failing run logged only the extra item's id (`i178`), not its kind, so the late reply is the likely cause, inferred
  from the logged run but not confirmed from a failure.
- The previous test now also waits for an agent item after the last user item (the turn's last item) before it
  continues. The no-placeholder assertion is unchanged, so it still catches a real placeholder item.
- The suite passes on its own, both plain and under c8. The full `npm run coverage` passed (1022 unit and 279
  integration tests; lines 90.73 %, branches 86.65 %). An earlier run had every test passing but recorded no webview
  coverage (lines 74.95 %), likely because the Mac went to sleep and dropped the collector's DevTools connection →
  #363.

## #355 — Two flaky integration tests under coverage; a resting pointer no longer selects a completion row ✅

Branch: `fix/355-flaky-preset-prompt-tests`. Decision (user, recorded in #355): fix the product as well as the test.

- **Manage Presets, "delete clears the designations"**: the preset is deleted with one settings write and its
  designations are cleared with later ones (`writeDesignations`). The panel's review labels leave out references that
  can't be used, so they reached one entry before `sunbeam.reviewPresets` was written. The test now waits for the
  settings (and for the panel's `None` default label) instead of reading them once.
- **Prompt Library, "`//` lists the library"**: typing resets the selection to the first row, so the details showing
  *Init* or *Debug* meant a row's `mouseenter` had selected it: the real pointer resting over the test window where the
  list opened (as the stray pointer events of #276). A user could hit the same thing, and Enter would then send the
  hovered prompt. The completion list now selects on `mousemove` with movement (`movementX`/`movementY`). The events
  Chromium sends for a pointer that rests while the list appears under it have no movement, so they no longer select.
  `testHover` takes `still` to send those events. The completion test checks that a resting pointer doesn't change the
  selection, and the Prompt Library test checks that the first row is selected.
- **Review** (two findings, both fixed): the resting-pointer check hovered the row below the selection, so the old
  behavior's in-between state could satisfy it; it now rests on row 0 while row 1 is selected, so the old behavior never
  reaches the awaited row. A move within the row the pointer last selected (`lastHoverRow`, reset when the list is
  rebuilt) no longer takes the selection back from the arrow keys, as `mouseenter` did before. Both checks fail with
  their behavior removed (checked by hand).

## #337 — Third-party notices list every shipped version of a package ✅

Branch: `fix/337-notices-nested-versions`.

- **Cause**: `scripts/third-party-notices.mjs` named each package by the first `node_modules/<name>` segment of a
  bundled input and read the version and licence from the top-level folder, so the nested copies of seven packages
  (`katex`, `marked`, `d3-array`, `d3-path`, `d3-shape`, `cose-base`, `layout-base`) were never listed.
- **Fix**: `shippedPackages` in `scripts/bundles.mjs` (moved from `scripts/sbom.mjs`, which now uses it too) resolves
  each shipped input to its innermost package folder and lockfile entry and returns one entry per `name@version`. The
  notices have one section per entry (84, as many as the SBOM), sorted by name, then version, with the licence text
  from that copy's folder. A nested copy adds an `Installed at:` line naming its folder. When one version is
  installed in several folders, the least nested folder is read (then the first in sort order), so a top-level copy
  wins.
- **Review** (three findings, all fixed): `shippedPackages` throws when a shipped folder's installed `package.json`
  version differs from the lockfile (a stale `node_modules` would otherwise pass `package:check` under the lockfile's
  version; checked by bumping the nested katex's installed version), when a lockfile entry has no version, and sorts
  folders by nesting depth before path so a nested copy never wins over a top-level one of the same version.
- **Finding**: the license differs, not just the version: the nested `d3-array` 2.12.1, `d3-path` 1.0.9 and
  `d3-shape` 1.3.7 (under `d3-sankey`) are BSD-3-Clause, the top-level ones ISC. Before this fix the
  notices showed only the ISC text.
- **Checked**: `npm run notices`, `npm run package:check`, `npm run sbom` (84 shipped packages, unchanged) and
  `npm run check`.

## #332 — Mutation testing with StrykerJS ✅

`npm run mutation` runs Stryker (Mocha runner, `perTest` coverage, the esbuild dev build in each sandbox) and then
`scripts/mutation-check.mjs`. It runs in `release` only, after `check:full`; not in `check:full` (user decision).

- **Floor on covered code**: Stryker's `thresholds.break` uses the total score, where every mutant no unit test reaches
  counts as survived, so the check script enforces the floor on killed + timed out / (killed + timed out + survived).
  Measured 2026-12-28 in five runs: **76.99 %** to 77.32 % (16,196 of 21,036 in the lowest), floor **76 %**. Total
  score about 63 %; 4,625 mutants without coverage; 7,057 ignored. About 80 mutants flip between runs
  (timing-sensitive MCP and panel tests).
- **Listen errors are undecided**: in some runs Stryker's test workers start failing loopback `listen` with `EACCES`
  and then fail every built-in MCP test, which Stryker counts as kills: 89 to 1,804 a run, so the raw score moved
  between 77.1 % and 79.3 % on the same code. A mutant counted as killed that way in `configTools.ts` (`ok: false` →
  `true` in the declined answer) passes its test when applied by hand. The check script leaves kills whose only
  reason is `listen E…` out of the score and prints how many, except in `src/mcp/LoopbackMcpServer.ts`, where a
  mutant can make the listen fail for real. Not caused by the command sandbox (also outside it), not
  by port exhaustion (that is `EADDRNOTAVAIL`), and not by servers the MCP suites leave open (none after 8 reruns in
  one process); #358 tracks the cause.
- **Flaky initial run fixed** (#356): "File cards (#187) a thumbnail that left the cache…" failed Stryker's initial
  run twice. `ImageRegistry` holds one block per content through a `WeakRef`, and that was the cache's own copy, so a
  garbage collection after the cache let go of it lost the data although the test's holder still had it; reproduced
  every time with a forced `gc()`. Fixed in the product: `ImageRegistry` now keeps a weak reference to every live
  block per content key, so the data stays while any of them lives (a chat item that shows the image a file card's
  cache let go of). New unit test with a real garbage collection (`v8.setFlagsFromString('--expose-gc')`); it fails
  on the old registry.
- **Kept fast** (the first full run was estimated at 4+ hours; it now takes 3 to 4 min on 18 cores):
  - The suites that start the mock agent are left out (`mochaOptions.grep: '^(?!.*mock agent)'`; "Harness probes"
    got "mock agent" in its title). They were 150 tests and 41 of the 50 s of the unit run; the other 858 take 12 s,
    and Stryker reruns the tests that cover each mutant. Code only they reach (most of `SessionService`,
    `DelegateSessions`, `harnessProbe`, `TemporarySessions`) counts as no coverage, outside the floor (user decision).
  - `mutate` is the `src/` files that the unit test bundles import, read from the esbuild metafile when the config
    loads (138 of 220 files), so the list follows the tests.
  - `ignoreStatic` (each static mutant reruns every test), no `StringLiteral` mutants, and an ignorer plugin that skips
    calls such as `logger.warn(…)` and `console.error(…)`.
  - Not done: shortening the fixed close and stop waits in `AcpConnection`, `SessionService` and `harnessProbe` saved
    only 11 % of the unit run and broke a probe test.
- **No incremental mode**: the unit tests run on esbuild bundles that contain `src/`, which Stryker keeps out of its
  input files; a rerun reused only the 4,625 mutants without coverage and took as long (171 s). Any `src/` change
  would rewrite every bundle anyway, so each release does a full run (3 to 4 min).
- Stopping a run mid-way leaves Stryker's test workers and the sandbox's mock agents running; kill them by path and
  remove `.stryker-tmp/` and `reports/`.

## #352 — A v2 agent that reuses terminal IDs no longer takes over old cards ✅

Branch: `fix/352-v2-terminal-id-reuse`. Decisions (user, recorded in #352): a terminal ID that the new connection
reports is always a new terminal, even when an earlier card with that ID has no exit status. This replaces #351's
"a live update revives a card". The fix covers the places #351 marks terminals stale: cache, `keep` reconnect, and
the end of a replay (including a subagent's own `replay_complete`).

- **Cause**: v2 agents pick terminal IDs and the store keyed `node.terminals` by that ID alone. A new agent process
  that numbers its terminals from `term-1` again updated the entry of an old card, which then showed the new command
  and output.
- **Fix**: `markStaleTerminals` became the `SessionStore.markEarlierTerminals` method, called from the same places.
  As well as marking terminals without an exit status stale, it moves every terminal not yet moved to a key of its
  own, `<id> (earlier)` (`(earlier 2)` and so on when taken). It also rewrites the `terminalId` of the tool-call
  content that shows it, and drops its output decoder. `TerminalState.earlier` marks a moved entry, so it's never
  moved twice. The transcript cache keeps the flag, and older caches move their entries on `hydrate`. Since an ID
  the current connection reports can no longer reach an earlier entry, `terminal()` lost the #351 revive branch.
- **Not verified**: whether any real v2 agent reuses terminal IDs across processes. The fix doesn't depend on it.
  v1 client terminals have unique IDs since #115. Moving them aside is harmless: as #351 found, a v1 terminal
  killed at a reconnect never reports its exit to the store.
- **Tests**: unit `phase8.test.ts`. The #351 tests now find cards by tool call, and "a live update revives a card"
  is gone. New cases reuse an ID after a `keep` reconnect (finished and stale cards keep their state; a new tool
  call before its first update still spins), after a second reconnect (`(earlier 2)`, nothing moved twice), after a
  cache round trip with a window reload, and after a replay. Integration `phase8.test.ts`: the new mock scenario
  `terminal-reuse-v2.json` replays `term-1` (`make`, exit 2) on resume. After a window reload, a live prompt reuses
  `term-1` (`npm test`, exit 0), and both cards keep their own command, output and exit status.
- **Gate**: `check:full` failed one unrelated test, Prompt Library "`//` lists the library" (#131). It passed when
  rerun on its own → #355 (flaky). All unit tests and every other integration test passed.
- **Review round** (all fixed):
  - P2: a patch replaces a tool call's content, so an agent that sent an earlier tool call's content again (e.g. a
    resumed agent reporting the interrupted call as failed) linked the old card back to `term-1`. With no such
    terminal yet, the card spun forever, the #351 symptom. `ToolCallUpsert` and `ToolCallContentChunk` now relink
    the terminal content of an existing tool call: an ID that one of its terminals was moved from points to the
    moved key again. New tool calls keep the IDs as sent. Trade-off: an agent that reruns an interrupted call under
    the same tool call ID with a new terminal of the same ID would have its output go to a terminal no card shows.
  - P3: a subagent's own `replay_complete` moved its terminals even outside a replay, so a live child's running
    terminal would go stale. Its marker now only counts while the tree replays, or after a reconnect with replay
    until the root's first live turn (`childReplayOpen`). Later markers are logged and ignored.
  - P3: a moved terminal without a command showed its key (`term-1 (earlier)`) in the card header.
    `TerminalState.label` keeps the ID it was reported with. It's cached, and `terminalBlock` shows it, so the
    webview's collapse key no longer changes at a reconnect either.
  - Tests (unit `phase8.test.ts`): content sent again (merged, replaced, and as a chunk) keeps the moved terminal,
    and a new tool call still gets the new one. A child marker after the first live turn leaves its running
    terminal alone. Cards show the reported ID, including a v1 replay stub and after the cache round trip.

## #351 — Terminals of an earlier agent process no longer spin forever ✅

Branch: `fix/351-stale-terminal-spinner`. Decisions (user, recorded in #351): a stale card shows the existing
`no exit status (disconnected)`; stale covers kept, cached and replayed terminals; a live update revives a card.

- **Cause**: `terminalBlock` showed a spinner for every terminal without an exit status while the session was
  connected. After a reconnect, a card from the earlier agent process (kept in `keep` mode, restored from the cache,
  or replayed without an exit status) therefore spun forever.
- **Fix**: `TerminalState.stale`. `SessionStore` sets it on every terminal without an exit status in three places:
  `beginReconnect` in `keep` mode, `hydrate`, and `endReplay` (for the session and its subagents). The
  `terminal()` accessor clears it when the current connection updates that terminal, but not during a replay.
  `terminalBlock` treats a stale terminal like one seen while disconnected. The flag isn't cached: `hydrate` sets
  it again.
- **Live v1 terminals**: `AcpConnection.handleExit` kills them (`releaseAll`), then fires `onDisconnected` straight
  away. `SessionService` handles that by calling `detach(id)`, which removes the `onTerminalExit` listener before the
  killed child's `close` arrives. So their exit (`killed (SIGTERM)`) is never stored, and `dispose()` loses it the same
  way. The stale flag from the `keep` reconnect is the normal path for these cards: they show
  `no exit status (disconnected)`.
- **Tests**: unit `phase8.test.ts`. It covers a `keep` reconnect (no spinner, a finished card keeps its status, a
  live update revives a card), a restore from the cache, and a replay (not stale while replaying, stale after, a live
  exit status still shows). No integration test: none of the mock agent's resume paths leaves a terminal without an
  exit status, and the cache path needs a window reload.
- **Review round** (committee: Claude and Antigravity reviewers; Codex hit its usage limit; all fixed):
  - P1: `markStaleTerminals` marked only existing entries, and a card with no `TerminalState` counts as live. So a v1
    `session/load` replay (it brings back only tool calls) and a cache written before #115 (no `terminals`) still
    spun forever. `markStaleTerminals` now also goes through the node's tool calls and adds a stale entry for every
    terminal they show without one. A live tool call before its first `terminal_update` stays live: marking only
    runs at a reconnect, a restore or the end of a replay.
  - P2: a v2 subagent's own `replay_complete` was ignored, so a subagent that replayed after its root's marker kept
    live terminals. Its marker now marks its terminals stale. Whether agents send it in that order isn't confirmed.
  - P3: the note on live v1 terminals above said their exit normally reaches the store; it doesn't (corrected).
  - Tests (unit `phase8.test.ts`): v1 replay without terminal state, cache without terminals, a live tool call before
    its first terminal update (still a spinner), a subagent replay that ends after its root. The first, second and
    fourth failed on the previous code.
- **Gate**: `check:full` hit one unrelated flaky failure, in the #122 plan toggle test of `chatWalkthrough.test.ts`: an
  extra item arrived after the test's snapshot. The suite passed in isolation twice afterwards → #353. After the
  review fixes, `check:full` failed two other unrelated tests, Manage Presets "delete clears designations" (#237) and
  Prompt Library "`//` lists the library" (#131). Both passed when rerun on their own → #355. All unit tests and every
  other integration test passed.

## #115 — v1 client terminals show their command, not their terminal ID ✅

Branch: `fix/115-v1-terminal-command`. Decisions (user, recorded in #115): `command` plus POSIX shell-quoted `args`,
quoted like Codex argv commands; no header change for long commands (the full line, as for v2 terminals).

- **Fix**: `TerminalManager` fires `onCreate` (session, terminal ID, command, args, effective cwd; never env) before any
  output. `AcpConnection.onTerminalCreate` passes it on. `SessionService` formats the line with `commandLine`
  (`src/util/shellQuote.ts`, which now also holds `quoteArg` from `shellCommand.ts`), and the new
  `SessionStore.terminalCreated` stores it with the cwd. The terminal card header and the #73 walkthrough
  (`commandText`) read `TerminalState.command` already, so neither changed.
- **Tests**: unit `clientHandlers.test.ts` (the create event, without env, before output), `phase8.test.ts` (store
  update, card block, walkthrough command text), `shellCommand.test.ts` (`commandLine`); integration `chat.test.ts`
  checks the terminal header, and `chatWalkthrough.test.ts` now expects `node -e 'process.exit(2)'`, not
  `Run node`.
- **Review round** (committee: Claude, Antigravity and Codex reviewers; all fixed):
  - P1: IDs restarted at `term-1` on every connection, and a v1 resume in `keep` mode keeps the old cards. A new
    terminal therefore took over an old card's entry, showing its command on the old card and mixing output into
    it. The output mixing predates #115. Each `TerminalManager` now has a random prefix (`term-<8 hex>-<n>`).
  - P2: with args the command is one executable (`spawn`, no shell), so `commandLine` now quotes it like the args. A
    bare command line still stays as given.
  - P2 (already true before #115, and for v2 terminals too): the transcript cache dropped `terminals`, so restored
    cards showed the terminal ID. `cacheSnapshot` now keeps the headers (command, cwd, exit status, no output) of
    the terminals that cached tool calls show; `TranscriptCache.load` validates them and `hydrate` restores them.
    The new optional `terminals` field keeps the file at version 2, and older files load without it. Restored
    cards stay without output, as before (decision: the output can be large and may hold secrets).
  - Tests: unit IDs across managers (`clientHandlers.test.ts`), quoted executable (`shellCommand.test.ts`), cache
    round trip, hydrate and malformed entries (`phase8.test.ts`).
- **Follow-ups** (found in the review, already true before #115): a terminal card without an exit status shows a
  spinner forever after a `keep` reconnect → #351 (fixed); a v2 agent that reuses terminal IDs after a resume takes
  over old cards → #352 (fixed).

## #110 — Search Sessions shows results in the documented order ✅

Branch: `fix/110-search-order`. Decisions (user, recorded in #110): icon-only row labels; acceptance by unit test only
(an extension cannot read the order VS Code draws).

- **Cause**: with a typed query, VS Code sorts QuickPick rows by label match (`compareEntries` in VS Code's
  `quickInputList.ts`): rows whose label matches come first, ranked by score. Rows
  without a label match compare equal and keep the order given. `QuickPick.sortByLabel`, which turns the sort off, is
  still a proposed API (`vscode.proposed.quickPickSortByLabel.d.ts`, checked 2026-12-28), so it can't be used.
- **Fix** (`searchPickItems`, `src/views/sessionSearch.ts`): the label is the kind's icon only, which never matches.
  The snippet moves to the description, and `session › subagent · <kind> · <harness> · archived` to the detail.
  VS Code still highlights the match in the description and detail (`matchOnDescription` / `matchOnDetail`).
- **Overview §6.1** now describes the order and the row layout.
- **Tests**: unit `test/unit/sessionSearch.test.ts` checks the new layout, that every label is icon-only and that the
  rows keep `searchSessions` order; integration `test/integration/sessionSearch.test.ts` expectations updated.

## #334 — Website quality gate ✅

Branch: `chore/334-site-check`, part of #329. Decisions (user, recorded in #334): `npm run check` in `site/` checks
links offline and a separate `check:links` adds external links, both run by `deploy`; pa11y-ci tests WCAG 2 AA on every
page in both themes; the site's tooling is fully separate (root Prettier now ignores `site/` and the lefthook Prettier
and ESLint jobs skip it, see **Root hooks** below; root `check` and `check:full` are unchanged); ESLint is as strict as
the extension's.

- **Scripts** (`site/package.json`): `check` runs `format:check`, `typecheck` (`astro check`), `lint`, `build`,
  `validate:html`, `validate:links` and `a11y`, fail-fast. `check:links` builds and runs lychee online. `deploy` is
  `check && links:external && wrangler deploy`, so a failing gate never uploads (it no longer builds on its own:
  `check` does).
- **ESLint**: typescript-eslint `strictTypeChecked` + `stylisticTypeChecked`, eslint-plugin-astro `recommended` and
  `jsx-a11y-strict`, and the extension's rules that apply here: eslint-comments (`require-description`,
  `no-unlimited-disable`), `switch-exhaustiveness-check`, `no-unused-vars` with the `^_` exceptions and the same rule
  options (the architecture rules and test exceptions have no counterpart in the site). `eslint-plugin-jsx-a11y` 6.10
  supports ESLint ≤ 9, so the a11y rules come from its fork `eslint-plugin-jsx-a11y-x` (MIT), which eslint-plugin-astro
  accepts. In `.astro` files: `project: true` (astro-eslint-parser has no `projectService`). Template markup is typed
  `error` in its TypeScript program, so `list.map((x) => <li>…)` reads as an unsafe return:
  `site/eslint/astroUnsafeReturn.mjs` runs `no-unsafe-return` and drops only reports whose returned value is a JSX
  element or fragment, or only markup and primitives: both branches of `?:`, the right side of `&&`, both sides of
  `||` and `??` (checked: `x ? <li/> : null`, `x && <li/>` and a block returning `<li/>` or `null` pass;
  `x ? <li/> : JSON.parse(…)`, `JSON.parse(…) || <li/>` and a frontmatter function returning `JSON.parse(…)` fail).
- **`<script>` blocks** in Astro files are linted as virtual `page.astro/N.ts` files without type information. The
  last config block sets that for them (an earlier `projectService: true` had turned it back on, the parse failed and
  eslint-plugin-astro dropped the error, so scripts always passed), with browser globals and no header rule; the header
  and Node-globals blocks skip them. Checked: `any`, `console.log` and `==` in a script now fail. No page has a script
  yet.
- **Root hooks**: ESLint 10 lints a file with its nearest config, so a staged `site/` file got `site/eslint.config.mjs`
  even from the root, and failed without `site/node_modules`. The lefthook Prettier and ESLint jobs now exclude
  `site/**`.
- **Header in Astro files**: eslint-plugin-headers looks before the first token, which in an Astro file is the `---`
  fence, so it found no header. `site/eslint/astroHeaders.mjs` runs the same rule with the same options on a source view
  whose first token is the one after the fence (the context is frozen, so it inherits from it rather than proxying
  it). Checked: a missing header and `MIT-0` fail in both `.ts` and `.astro` files. The plugin has no types, so
  `site/eslint/eslint-plugin-headers.d.ts` declares them for `astro check`.
- **Prettier**: the site's own config (the root options plus prettier-plugin-astro). The first run reformatted all 12
  Astro files (own commit). The built HTML differs only in whitespace around the labels of the web kit's buttons,
  which are `inline-flex`, so nothing renders differently.
- **html-validate**: `html-validate:recommended` on `dist/**/*.html`. `no-inline-style` also allows `max-width`:
  `ThemedScreenshot` caps a `natural` crop at its image width, which only the build knows.
- **lychee 0.25** (`site/lychee.toml`): `root_dir = "dist"` maps `/sunbeam/…` links onto `dist/sunbeam/…`,
  `index_files` resolves directory links, `include_fragments = "full"` checks anchors. Checked: a missing page and a
  missing anchor fail. External links all pass today (3 redirects). lychee checks 0 links and passes on a missing or
  empty folder, so the link scripts first run `site/scripts/require-build.mjs` (fails without
  `dist/sunbeam/index.html`).
- **Link case**: lychee resolves links on the file system, so on macOS (case-insensitive) `/sunbeam/Docs/` passed,
  while Cloudflare looks assets up by their exact path. `site/scripts/link-case.mjs`, part of `validate:links`,
  compares every internal `href`, `src` and `srcset` URL with the exact file names in `dist/`, the way Cloudflare maps
  them (`…/` → `…/index.html`, a path without the slash → its folder). Today: 187 links on 8 pages. Checked: a
  wrong-case link and a missing image fail.
- **pa11y-ci 5** (`site/scripts/a11y.mjs`): serves `dist/` with `astro preview` on a free 127.0.0.1 port and runs
  pa11y-ci per theme. The theme comes from `localStorage`, else the OS preference, and pa11y-ci shares one browser, so
  clicking the toggle would carry over to the next page. Each theme is a separate run of Chrome with
  `--blink-settings=preferredColorScheme=1|0`, and each page waits for the matching `data-theme`. Checked: an injected
  dark-only contrast bug fails only the dark run; a missing `alt` fails both.
  - `astro preview` in Astro 7 moves itself to the background when it detects an AI agent, so stopping the child left
    the server running (and the first runs had tested another project's preview, on `::1` at the same port).
    The script passes `--ignore-lock` (a one-off foreground server), uses `127.0.0.1` and a free port, and only
    starts testing once every page URL returns that page's built HTML (so a wrong mapping that lands on the 404 page
    fails too; only a file named exactly `index.html` maps to its folder, and path segments are URL-encoded).
  - A server that exits or cannot start ends the wait at once, with the end of its stderr. SIGINT and SIGTERM run the
    same cleanup as a normal exit (stop pa11y-ci and the server, remove the temporary folder). Without a build it
    prints "run npm run build first". Checked: a fake server that exits fails in 0.3 s with its error; SIGTERM to the
    script alone leaves no process or folder behind. Each request is aborted at the 20 s start deadline, so a server
    that accepts connections and never answers fails after 20 s (checked with a fake one).
  - puppeteer's postinstall (the Chrome download) is approved in `allowScripts` (npm 11 asks before install scripts
    run). The entry is pinned to the version, so a puppeteer upgrade needs `npm install-scripts approve puppeteer`.
- **Fixes the gate found**: the home page's agents note pulled itself over the section above with a negative margin,
  so axe could not measure its contrast; the section now gives up the same space instead (same layout). The tables on
  Harnesses and Settings scroll sideways inside their wrapper, which keyboard users could not reach; the wrappers are
  now named `<section tabindex="0">` regions with a focus ring. jsx-a11y's `no-noninteractive-tabindex` allows
  `tabindex` on `section` for this (html-validate prefers the element to `role="region"`).
- **Run-together words** (already on `main`): Astro drops a line break between text and an inline element, so the
  pages read "edit. A/command", "anew git worktree" (17 places on 6 pages), and the Prettier
  commit had written some of them into the source (`A<code>`). Each now has a space or `{' '}`; the built text is
  unchanged apart from the added spaces.
- **`npm audit` in `site/`**: 9 High and 3 Moderate, all in development tools: pa11y-ci's `cheerio` (parse5, domutils,
  css-select; it parses only our own built pages) and, already before this change, astro's `svgo`. The root OSV gate
  does not scan `site/package-lock.json` (#333); follow-up #344.
- **Review** (Claude, Antigravity, Codex): ten findings, all fixed in the second commit set: `<script>` blocks never
  linted; the root pre-commit hook using the site's ESLint config; `no-unsafe-return` off for whole Astro files; the
  `index.html` path mapping; the a11y script's silent 20 s wait, crash without a build and cleanup on signals; lychee
  passing without a build; run-together words; the site ESLint missing some of the extension's rules. Second round:
  four findings, all fixed: conditional markup in templates failed `no-unsafe-return`; wrong-case links passed on
  macOS; this section called lefthook unchanged; the a11y requests had no timeout.
- **Checks**: `npm run check` and `npm run check:links` in `site/` pass (8 pages × 2 themes, 0 errors); root
  `npm run check` passes. Root `npm run check:full`: everything passes except one integration test, "drag and drop
  reorders user presets", which fails the same way on `main` (#345); 1004 unit and 277 of 278 integration tests pass.

## #339 — Coverage from the webview renderers ✅

Branch: `chore/339-webview-coverage`, follow-up of #331. Decisions (user, recorded in #339): collect over the DevTools
protocol (no instrumented build), and count the unit-test coverage of webview modules together with the coverage from
the live webviews.

- **Collection**: when `NODE_V8_COVERAGE` is set (`npm run coverage`), `scripts/run-integration.mjs` starts the test
  VS Code with `--remote-debugging-port` on a free loopback port and `--disable-site-isolation-trials`.
  `scripts/webviewCoverage.mjs` attaches to the workbench page and starts `Profiler.startPreciseCoverage` (call
  counts, block detail). After the last test, `test/integration/index.ts` writes `request` into a handshake directory
  (`SUNBEAM_WEBVIEW_COVERAGE`, inherited like `NODE_V8_COVERAGE`) and waits for `done`, at most 60 s. The collector
  takes the coverage, keeps the scripts loaded from `dist/<bundle>.js` and writes them as `coverage-webview-*.json`
  next to the Node files, with the bundle's `file://` path as URL. Plain `npm run test:integration` opens no port and
  keeps site isolation.
- **Site isolation off, one take at the end**: by default every webview is an out-of-process iframe whose process
  ends with its panel, taking the counts since the last take with it. Polling every 200 ms still lost whole panels
  (`htmlPreview.ts` read 134 of 294 lines in one run and 292 in another; 0.35 points between runs). Pausing the
  workbench on a `debugger` statement before it removed a webview iframe made the prompt editor suite fail
  intermittently, even when it resumed at once. A `pagehide` breakpoint in the webview came too late: its DevTools
  session was already gone. With site isolation off the webviews run in the workbench renderer, and precise coverage
  keeps the counts of every function for the life of that process, so nothing is lost. Two full runs differed by one
  line and three branches. Trade-off: in `check:full` the integration tests now run their webviews in-process; the
  webview code and its message passing are the same.
- **Absolute source-map sources**: the maps on disk list `../src/…`, which `**/src/**` does not match in c8's
  per-range check, so every range was dropped and each webview file read as 100 % covered. The collector writes a
  `source-map-cache` entry per bundle (sources as absolute `file://` URLs, plus line lengths), the same shape Node's
  own coverage files carry.
- **No tree shaking in dev webview bundles**, for the same reason as the test bundles (#331); the VSIX build is
  unchanged.
- **Floor**: lines 90, branches 86, rounded down from 90.68 % / 86.62 % (both runs). Webview code alone was 81.68 %
  lines in a polling run. The seven webview protocol files are type-only and count as 0 %, like the type-only files in
  #331.
- **Follow-up**: #342, the prompt editor Steer test fails when run on its own (seen while bisecting; not caused by
  this change).
- **Checks**: `npm run check:full` passed: vulnerability scan, coverage (1004 unit and 278 integration tests, 90.67 %
  lines and 86.64 % branches), the packaging gate and the VSIX smoke test.

## #331 — Coverage gate with c8 ✅

Branch: `chore/331-coverage-gate`, part of #329. Decisions (user, recorded in #331): webview code is excluded from the
floor, with renderer coverage as follow-up #339; a new `npm run coverage` script replaces `npm test` in `check:full`,
and `npm test` is unchanged.

- **Collection**: `c8 --reporter=none npm run test:unit`, then `c8 --clean=false --reporter=none npm run
  test:integration`, then `c8 report --check-coverage`. c8 sets `NODE_V8_COVERAGE`; the test VS Code inherits it and
  its extension host writes coverage for `dist/extension.js` on exit, so the integration runner needed no change.
  VS Code's own processes write files too; the include globs drop them. c8 12 is ISC-licensed.
- **Globs start with `**/`** (`**/src/**/*.ts`, not `src/**/*.ts`): with `exclude-after-remap`, c8 filters each
  remapped range by its source as a `file://` URL. A `src/**` glob never matches one, so every range was dropped and
  each file read as 100 % covered with no branches. Final report keys are plain paths, which `**/src/**` also matches.
  c8 checks each file a second time by its path relative to the repo, and only that check decides which files are
  reported. In a checkout under a folder named `src` (e.g. `~/src/sunbeam`) the URL check lets test ranges through,
  but the file check still drops the test files, so they never reach the report (checked in such a clone; review
  finding, not a bug). Do not add a `**/test/**` exclude: in a checkout under a folder named `test` it would drop
  every `src/` range by URL while the file check keeps the files, and each file would read as 100 % covered again.
- **`all: true`**: a source file that no test loads counts as uncovered. Seven type-only files (946 of 51,364 lines,
  e.g. `src/acp/types.ts`) emit no code and so count as 0 %; the floor was measured with them included.
- **No tree shaking in the test bundles** (review finding): esbuild dropped the functions a test did not import, but
  the source map still listed their file. v8-to-istanbul starts every listed line as covered and only zeroes what V8
  reports as not run, so in that bundle the dropped lines read as covered, and c8's sum hid the zeros from
  `dist/extension.js` (`src/chat/fileActions.ts` read 319/319 instead of 253/319). `scripts/build.mjs` now builds the
  test bundles with `treeShaking: false`; the shipped bundles are unchanged. Lines fell from 94.00 % to 92.77 %;
  branches did not move, because dropped code added no branch entries.
- **Floor**: lines 92, branches 86 (functions and statements unchecked), measured on 1004 unit and 278 integration
  tests and rounded down. The totals vary by a few lines and branches between runs; the earlier line floor of 93 (one
  point of margin under 94.00 %, user decision on the PR) is obsolete, since rounding 92.77 % down leaves 0.77 points.
- **Outputs**: `coverage/` is gitignored and ignored by ESLint, Prettier and cspell.
- **Checks**: `npm run check:full` passed: vulnerability scan, coverage (1004 unit and 278 integration tests, 92.77 %
  lines and 86.98 % branches), the packaging gate and the VSIX smoke test.

## #335 — Copyright and SPDX headers ✅

Branch: `chore/335-copyright-headers`, part of #329. Decisions (user, recorded in #335): the header names
`the Sunbeam contributors` (as LICENSE does), not the Java projects' holder; a one-off script adds the headers instead
of the plugin's auto-fix; `site/` files get the header now and #334 turns on the rule there.

- **Header**: the block below, then a blank line; in Astro files right after the opening `---`. Same shape as the
  Java projects' Checkstyle `RegexpHeader`.

  ```ts
  /*
   * Copyright 2026 the Sunbeam contributors
   * SPDX-License-Identifier: MIT
   */
  ```

- **Rule**: eslint-plugin-headers 1.3.5 `header-format` on `**/*.{ts,js,mjs,cjs}`. Like the Checkstyle rule it
  accepts any year or year range and any holder, and requires exactly `MIT`. The plugin matches `content` as a prefix
  of the comment, so a literal `MIT` also passed `MIT-0`, `MIT OR Apache-2.0` and extra lines after it (review
  finding); a `(license)` placeholder with the lookahead pattern `MIT(?=\n $)` now requires the comment to end there
  (checked: `MIT`, a year range and CRLF line endings pass; `MIT-0`, `MITT`, `MIT OR …`, `MIT AND …`, `Apache-2.0` and
  an extra line fail; `--fix` still changes nothing). The plugin is ISC-licensed (the issue said MIT; ISC is also
  OSI-approved).
- **Comment-only files**: a file with only comments (e.g. a `.d.ts` of `/// <reference …>` lines) fails with "No
  header found" even with the right header, because the plugin needs a code token (review finding). No such file
  exists. An inline `eslint-disable` cannot help (the error is at line 1, before it), so such a file turns the rule
  off in a per-file block of `eslint.config.mjs` (checked with a throwaway file); the config comment says how.
- **Site files**: ESLint ignores `site/`, so its Astro and TS files carry the header unchecked until #334 adds the
  site's ESLint. AGENTS.md now says this, and that an Astro header goes after the opening `---` (review finding).
- **Why no auto-fix**: the plugin's fix replaces a file's leading comment instead of adding above it (tested: a file
  description, an export's JSDoc and an `eslint-disable` directive were deleted), and 167 of the 380 files start with
  such a comment. The patterns therefore have no default values, which makes header errors unfixable, and
  `trailingNewlines` is unset (its fix inserts blank lines after any leading comment). So `npm run lint:fix` and the
  pre-commit hook's `eslint --fix` never touch a header; checked on a file without one. A new file needs the header
  copied by hand.
- **Adding the headers**: one header-only commit of 380 files (+5 lines each, nothing removed), written by a one-off
  script that is not committed. `scripts/gen-prompt-icons.mjs` writes the header into `promptIcons.ts` (re-running
  it reproduces the committed files). `src/git/vendor/git.d.ts` keeps its own Microsoft header (ignored by ESLint).
- **Commit hooks**: the header-only commit was made with `--no-verify`, so its pre-commit hook did not run; gitleaks
  and `prettier --check` were run on that commit afterwards and passed, and `npm run check` covered ESLint.
- **Checks**: `npm run check:full` passed: vulnerability scan, 1004 unit tests, 278 integration tests (the five-line
  shift broke nothing that depends on line numbers), the packaging gate and the VSIX smoke test.

## #333 — Supply-chain gates: OSV-Scanner, gitleaks, CycloneDX SBOM ✅

Branch: `chore/333-supply-chain-gates`, part of #329. Decisions (user, recorded in #333): the binaries come from
Homebrew and every gate fails with an install hint when one is missing; a new `npm run release` runs the full-history
scan and writes the SBOM; the SBOM covers production dependencies and sits next to the VSIX, not inside it; only the
root lockfile is scanned (`site/` is #334).

- **Vulnerabilities**: `npm run vulns` (`scripts/osv-check.mjs`) runs `osv-scanner scan source --lockfile` and reads
  `dev` from `package-lock.json` to tell production from development packages (OSV-Scanner 2.8.1 does not report the
  group). `devOptional` counts as production: npm sets it on a devDependency that is also an optional dependency of a
  production package, and `--omit dev` still installs it (review finding). Severity is the GitHub advisory label or,
  failing that, the CVSS score band. A production finding with neither fails (decided here: fail closed, so an unrated
  advisory gets looked at). For the same reason a vulnerability that is in no `groups` entry (or output with no
  `groups` at all) is rated on its own instead of skipped (review finding; checked with a stub `osv-scanner` whose
  output has no `groups`: a production High fails). It runs in `check:full` right after `check`. It needs network
  access (osv.dev). Today it reports five Low/Moderate findings, all in development-only packages (markdownlint's
  KaTeX, cspell's and the icon generator's glob/minimatch). Checked against throwaway lock files with lodash 4.17.15
  as a production and as a `devOptional` package (both fail on three Highs) and minimist 1.2.0 (dev, Critical, listed
  only). Accepted findings go in `osv-scanner.toml` with `effectiveUntil` (`ignoreUntil` is deprecated).
- **Secrets**: pre-commit runs `gitleaks git --pre-commit --staged` after Prettier and ESLint (a staged fake GitHub
  token fails the hook). `npm run secrets` (`scripts/secrets.mjs`) scans the full history, 879 commits. Merge commits
  are scanned as their diff against the first parent (`--diff-merges=first-parent`): plain `git log -p` prints no diff
  for a merge, so a secret added while resolving a conflict went unseen (review finding; checked with a throwaway repo
  whose only secret is added in a merge). A shallow clone fails the scan instead of passing on a fraction of the
  history, so #298's checkout needs `fetch-depth: 0`. The scan found 25 matches, all fake tokens in the redaction tests
  (12 in their own commits, 13 again in the merges that brought them in); `.gitleaksignore` lists them by fingerprint
  (commit, file, rule, line) rather than allowlisting `test/`, so a real secret in a test still fails. That list is
  only for history from before this branch: a new fake token gets an inline `gitleaks:allow` comment on its line,
  which also covers the merge that brings it in. A fingerprint would not: the merge commit's diff reports the token
  again under the merge SHA, known only after merging, so the next `npm run release` would fail (review finding;
  checked with a throwaway repo whose fixture is merged with `--no-ff`).
- **SBOM**: `npm run sbom` has `cyclonedx-npm --omit dev --flatten-components --output-reproducible --mc-type
  application` write `out/sbom.raw.cdx.json`, then `scripts/sbom.mjs` keeps only the packages with code in a
  production bundle (the esbuild metafile, via `shippedInputs` in `scripts/bundles.mjs`, now shared with the notices
  script) and writes `sunbeam-<version>.cdx.json` (version read from `package.json`, so it works on any shell). Today:
  84 of 148 production dependencies; type-only packages and tree-shaken modules are left out (review finding: the
  unfiltered SBOM listed 64 packages that do not ship). Each copy is resolved to its lockfile entry, so a package that
  ships in two versions is listed twice. Dependency edges through a dropped package point straight to the kept ones
  behind it. The file is gitignored and ignored by cspell. #298's workflow should call `npm run release` and attach
  the SBOM to the GitHub release next to the VSIX. The notices now list every version too
  (#337).
- **Missing binaries**: `scripts/require-tool.mjs` exits 1 with `brew install …` when `osv-scanner` or `gitleaks`
  cannot start (checked with a PATH holding only node, also from a symlinked checkout). Knip ignores both binaries.
- **Review** (Claude, Antigravity, Codex): eight findings, all fixed in the second commit set: cspell read the
  generated SBOM; `devOptional` was treated as dev-only; merge diffs and shallow clones; the SBOM listed unshipped
  packages; the CLI guard failed under a symlinked path; `$npm_package_version` needed a POSIX shell; the comment named
  the deprecated `ignoreUntil`.
- **Checks**: `npm run check:full` passed: vulnerability scan, 1004 unit tests, 278 integration tests, the packaging
  gate and the VSIX smoke test. `npm run secrets` and `npm run sbom` passed on their own; the whole `npm run release`
  was not run (it would package a release VSIX).

## #35 — Flaky phase 8 "replay vs cache" test: cause found, already fixed; regression test added ✅

- **Cause:** at the time of the flake (`a62503a`, 2026-12-08), `TranscriptCache.flush()` wrote only the sessions
  whose debounce timer was still pending. `SessionService.dispose()` schedules a cache write, then awaits
  `records.flush()`; with the test rig's 1 ms debounce, the timer could fire during that await, so the write was
  already running and `flush()` did not wait for it. The "after" window's `restore()` then read the cache before the
  file was renamed into place: `load` returned `undefined`, nothing was hydrated, and `history` stayed `undefined`
  (the assertion right after `restore()`).
- **Fix:** already on `main` since `4db5ec5` (2026-12-11, #29): writes are chained per session and `flush()` awaits
  every write in flight. No code change here.
- **Tests:** new unit test in `test/unit/modelParts.test.ts`: a write its timer started is still in flight when
  `flush()` is called; the cache must be loadable once `flush()` returns. It fails with the old `flush()` and passes
  now. The phase 8 test file passed 50 runs in a row (`npx mocha --ui tdd --exit out/test/unit/phase8.test.js`).
  Before the fix was confirmed it also passed 30 single runs and 60 runs at 12 in parallel; it never reproduced on
  current code.

## #220 — Log each unknown config option category once ✅

- `normalizeCategory` (`src/model/adapters/common.ts`) logs `Unknown config option category "…" shown under
  "other"` only the first time it sees a category. The seen categories are kept per logger in a module-level
  `WeakMap<Logger, Set<string>>`: the extension passes one logger to every adapter and probe, so each category is
  logged once per extension session, and every test's own `MemoryLogger` starts fresh (no order dependence, no
  test-only reset export). The option itself is still mapped to `other` with `rawCategory` kept (#10).
- Unknown option *types* still log on every normalization (out of scope; no agent sends one today).
- **Tests:** unit test in `test/unit/adapters.test.ts` (repeated updates with two categories log each once; a second
  logger logs again).
- **Gate (2026-12-27):** `npm run check:full` passed: 998 unit tests, 278 integration tests, the packaging gate and
  the VSIX smoke test.

## #124 — Chat: a card arriving with the re-show of its kind keeps its default open state ✅

Branch: `fix/124-card-default-open`. Follow-up from the #122 review (PR #123). When walkthroughs or plans were
turned back on, `applyCardVisibility` collapsed every card of that kind, including one first rendered in the same
update as the setting flip; #122 decided that cards arriving later keep their own rule.

- **Fix (`src/chat/webview/main.ts`):** `upsertItems` returns the ids it renders for the first time, and an `update`
  passes them to `applyCardVisibility`, which collapses only the other cards. The choice moved into the pure
  `cardsToCollapse` (`src/chat/webview/cardVisibility.ts`), unit tested in `test/unit/cardVisibility.test.ts`.
- **Snapshot (implementation choice):** a snapshot re-renders the whole history, so it passes no fresh ids and every
  card of a kind turned back on collapses, as before. Setting changes reach the chat as updates, not snapshots.
- **Gate (2026-12-26):** `npm run check:full` passed: 997 unit tests, 278 integration tests, the packaging gate and
  the VSIX smoke test.
- **Review (committee: Claude, Antigravity, Codex):** one P3, fixed. `applyCardVisibility` built a list of every
  card on each update, also while a turn streams; it now returns early when no kind was turned back on, and passes
  `rows.values()` instead of a copy of `elements`. Claude noted that no test checks that `main.ts` passes the fresh
  ids (only `cardsToCollapse` is unit tested); left as is, since the timing is hard to reproduce in an integration
  test.
- **Gate after the review (2026-12-26):** `npm run check:full` passed again: 997 unit tests, 278 integration tests,
  the packaging gate and the VSIX smoke test.

## #154 — GitHub Pull Requests extension: Sunbeam actions on issues and pull requests ✅

Branch: `feat/154-github-pr-actions`. Decisions by the user on 2026-12-26, recorded on #154: all four actions ship;
right-click menu only (the rows already carry the extension's own inline buttons); Start Session for Issue opens the
prefilled form on a worktree; pull requests are checked out into a new worktree (their own branch when a local
remote has it, else `pull/<N>/head`); Review PR opens the prefilled form too.

- **Verified (2026-12-26, `GitHub.vscode-pull-request-github` 0.188.0, installed):** issue rows are
  `view == issues:github && viewItem =~ /^(link)?(current|continue)?issue/` (query and group folders use `query`);
  pull request rows are `view == pr:github && viewItem =~ /pullrequest/` (local or not, active or not; folders use
  `query` / `copilot-query`). The row element is an `IssueModel` (`number`, `title`, `body`, `html_url`,
  `remote.owner` / `remote.repositoryName`, raw `item`) or a `PRNode` whose `pullRequestModel` adds `base` / `head`
  `GitHubRef`s (`ref`, `owner`, `name`, `repositoryCloneUrl`). For GraphQL results the extension fills `name` (and the
  raw `item.head.repo.name`) with the **branch** name, not the repository's (its `GitHubRef(ref, label, sha, cloneUrl,
  owner, name = ref)`), so Sunbeam reads the repository from `repositoryCloneUrl` / `repo.cloneUrl` first (review).
  `isRemoteHeadDeleted` (model or item) marks a deleted head branch. Neither extension sets `extensionKind`, so both
  run in the same extension host and VS Code hands Sunbeam's command the element itself. `prStatus:github` (the
  checked-out pull request's description, commits and files) is left out.
- **Commands (`src/links/githubActions.ts`, hidden from the Command Palette):** `sunbeam.github.startSessionForIssue`,
  `sunbeam.github.addIssueToChat`, `sunbeam.github.reviewPullRequest`, `sunbeam.github.startSessionForPullRequest`.
  Extraction is pure and duck-typed (`src/links/githubItems.ts`): every field is read defensively (a throwing getter
  counts as missing); anything unreadable shows "Sunbeam could not read this row…" and nothing else happens.
- **Clone lookup:** the first workspace folder, then session folder (connected sessions first, archived last), whose
  repository has a remote (`git remote -v`, HTTPS or SSH) for the issue's or pull request's repository, always as its
  main worktree (a linked one would nest new worktrees under it; review). Hosts are compared (lowercase, no port,
  `ssh.github.com` = `github.com`): a remote on another server (GitLab, GitHub Enterprise) never matches; an SSH alias
  without a dot (`git@github-work:o/n`) does, in an SSH or SCP URL only (an HTTPS `https://intranet/o/n` is another
  server; second review). SCP URLs need no user (`github.com:o/n`); Windows paths are not URLs. A partial clone's
  `git remote -v` line ends in its filter (`(fetch) [blob:none]`) and is read too (second review). A remote on the same
  host wins, then `origin`. An issue without a clone opens the form on its usual folder without a worktree; a pull
  request without one shows a message.
- **New Session form:** `FormPrefill.worktree` preselects New worktree and the branch (not re-derived when the harness
  changes). A pull request is an extra Source choice, "Pull request #N (…)", offered while the folder is its clone;
  its hint names the session's base. On Create, `WorktreeService.create` runs the fetches (the base branch, then the
  head), creates the branch and sets its upstream. The session's `baseRef` is the pull request's base on its remote
  as a full ref (`refs/remotes/upstream/main`: `upstream/main` would mean a local branch of that name first, should one
  exist; review), shown short (`upstream/main`) in the form, the Info view and Clean Up Worktrees. A pull request whose
  head branch name is already a local branch (the author's own) gets
  `pr-<N>-<slug>`, still tracking the head; a plain `git push` then refuses (`push.default=simple`), so the Source hint
  and the "Work on pull request" prompt name `git push <remote> HEAD:<head>` (review). A fork's head, an unknown head
  or a deleted one (`isRemoteHeadDeleted`, e.g. a merged pull request) is fetched from the base repository as
  `+refs/pull/<N>/head:refs/sunbeam/pr/<N>`: a named ref, not `FETCH_HEAD`, which an autofetch can move (review),
  deleted once the worktree started from it. It is outside `refs/remotes/` (second review), where git would make it the
  branch's upstream (`branch.autoSetupMerge`, reproduced) and Sync would push a new `pr/<N>` branch to the base
  repository. Such a branch has no upstream: `--no-track` on the CLI, and the upstream git set is removed after the Git
  API's `createWorktree` (which cannot pass `--no-track`). Other worktrees keep git's own upstream rules.
- **Fetching and sign-in (review):** each fetch runs through the Git extension's `Repository.fetch({ remote, ref })`
  first, so its askpass signs in with the VS Code GitHub account (verified in VS Code 1.151.1: it runs
  `git fetch <remote> <ref>` with the ref as given). A failed extension fetch is reported with git's `stderr`, not
  retried (second review: the CLI's sign-in failure hid the real error). The git CLI (5-minute timeout,
  `GIT_TERMINAL_PROMPT=0`, no askpass) runs only when the repository is not open in Source Control; a sign-in failure
  there says to give git credentials (a credential helper such as `gh auth setup-git`, or an SSH remote).
- **Rollback (review):** when the session does not start and the user removes the new worktree, its branch is deleted
  while it still points at `startCommit`; before, only a branch merged into the base was, which a pull request's branch
  never is, so a second Create failed on the existing branch. Rollback is offered only for a worktree this Create made,
  never one a replacement inherited (second review).
- **Prompts:** three required built-ins, "Work on issue", "Work on pull request", "Review pull request" (a review
  turn: `{{findings}}`), with new variables `{{issue}}` / `{{pullRequest}}` (number and title, URL, description up to
  20,000 characters; Sunbeam's findings format quoted in a description is replaced, so it cannot make the first prompt
  a review turn, review). The form shows the prompt filled in: its default body, as the harness is chosen in the form,
  with `{{base}}` the pull request's base, read after `PromptLibrary.ready()` so a repository replacement counts right
  after activation (review). `{{base}}` and the push command's remote and branch are shell-quoted when they hold
  characters a shell reads (`$`, `` ` ``, `;`…, which branch names may contain; second review). While the prefilled pull
  request prompt is untouched and the pull request is no longer the Source, the prompt field warns that it was written
  for that checkout (second review). Prompts using these variables are left out of the composer's `//` list and of the
  slash-command fallback (second review); Run With… explains where to use them.
- **Add Issue to Chat:** attaches `#N title` (the issue's URL, with its text) to the chat in use, else the one
  connected session, else a pick, like Add Selection to Chat. Temporary and delegate sessions are never a target
  (read-only chats; review).
- **Choices made:** the issue prompt does not name the branch and the pull request prompts say "this working tree"
  (the branch can be renamed in the form after the prompt was filled); the form's existing "Replace the open New
  Session form?" question (#240) is shared through `SessionsPanel.newSessionWithPrefill`.
- **Tests:** unit (`githubItems.test.ts`: element shapes, URLs, names, blocks, remotes and checkout plans;
  `newSessionForm.test.ts`: issue and pull request prefills; `promptLibrary.test.ts`: the new built-ins) and
  integration (`githubActions.test.ts`: menu contributions, forms from fake rows, the Replace question, unreadable rows,
  the chat chip, and real fetches from a bare repository with `refs/pull/7/head`).
- **Not checked by hand:** clicking the entries in a real GitHub Pull Requests view (needs a GitHub sign-in); the
  tests pass objects of the verified shapes to the commands instead.
- **Gate (2026-12-26):** `npm run check:full` passed: 988 unit tests, 276 integration tests, the packaging gate and the
  VSIX smoke test. Two small changes after it (a 5-minute timeout for the fetches instead of git's 30 s default, and
  each folder looked up once in the clone search) passed `npm run check` and the GitHub and Phase 7 integration
  suites.
- **Review committee (2026-12-26):** Claude, Antigravity and Codex reviewers; 12 findings fixed (the entries marked
  "review" above). New tests: the extension's real GraphQL ref shape, a deleted head, hosts and SSH aliases, SCP URLs
  with `:/` and `.GIT`, the quoted findings format, the fetch error, the push hint, rollback of an unchanged pull
  request branch (kept once committed on), the named `pr/<N>` ref, a session in a linked worktree, and a delegate chat
  in use (checked to fail without the fix). `npm run check:full` then passed: 992 unit tests, 278 integration tests, the
  packaging gate and the VSIX smoke test.
- **Second review committee (2026-12-26):** the same three reviewers; 10 findings fixed (marked "second review"
  above). New tests: no upstream and no leftover `refs/sunbeam/` ref for a fork checkout, full refs in checkout plans,
  `shellArg`, the extension-vs-CLI fetch error, SCP without a user, Windows paths, HTTPS hosts without a dot, a partial
  clone's remotes, the stale prompt warning, and GitHub prompts in the slash fallback. `npm run check:full` then
  passed: 994 unit tests, 278 integration tests, the packaging gate and the VSIX smoke test.

## #39 — Flaky chat scroll-follow tests on slow runs ✅

Branch: `fix/39-chat-scroll-flake`. The main cause (a covered test window that stops rendering) was fixed in #50.
Requirements (user, recorded in #39): fix the remaining test race, give the waits more room, and clear the
environment variable in the runner.

- **Race (`chatScroll.test.ts`):** `scroll()` waited for any new webview report, then the test read the pin state at
  once. A report already on its way (a resize settling) could arrive first and still show the old position, giving
  "scrolling up stops following". `scroll()` now waits for the target state: at the top and no longer following, or
  at the bottom and following. The separate "following again" wait after it is gone.
- **Waits:** turn settled, runs opened and the opened card get 15 s instead of 5 s. They still end as soon as the
  condition holds. The suite timeout is 120 s, so every wait can use its whole deadline and a failure names the wait.
- **Runners:** `scripts/run-integration.mjs` and `scripts/vsix-smoke.mjs` delete `ELECTRON_RUN_AS_NODE` before
  starting VS Code, so the integration tests, the VSIX smoke test and `check:full` now run from a shell inside VS
  Code or another Electron app. `env -u` is no longer needed. The smoke test's CLI install step sets the variable on
  its own.
- **Acceptance (2026-12-24):** the suite passed 10 consecutive runs alone with one `yes` process per CPU (load average
  up to ~18), started with `ELECTRON_RUN_AS_NODE=1` set.
- **Gate (2026-12-24, with `ELECTRON_RUN_AS_NODE=1` set):** `npm run check:full` passed 970 unit tests, 270
  integration tests and the packaging gate. The VSIX smoke test then failed to start ("Cannot find module …/workspace").
  After the same fix in `vsix-smoke.mjs`, `npm run package:smoke` passed.

## #309 — Open-handle report: false `Timeout` after `sessionService.test.ts` ✅

Branch: `fix/309-session-service-test-timeout`. Running two or more tests of `sessionService.test.ts` sometimes
printed "Open handles after the unit tests …: Timeout". No test left a timer: traced with `async_hooks`, the only
ref'd `Timeout` left was mocha's own 5 s timeout timer for the report's `afterAll` hook. Mocha arms it once the hook
returns its promise, so the first (synchronous) check does not see it, but every check after an `await` does. It
showed up only when the first check found something still closing (the last test's agent pipes), which the settle
loop then waited for; hence two tests and not every run. The #196 note that mocha's hook timer is not listed was
wrong.

- **Fix (`test/support/openHandles.ts`):** the report counts the hook's own timer (`this.runnable().timer`, while
  ref'd) as its own, not as a leak. The handle list also leaves out the process's stdin/stdout/stderr
  (`process.stdout`/`process.stderr`, and fds 0–2): when they are pipes or sockets they were listed as `Socket`
  lines after every report. Only fds 0–2 are dropped, not every fd ≤ 2: on Windows stream handles report fd -1
  (review). No product or test change.
- **Checked by hand:** the two tests from the issue ran 8 times and the whole file 3 times with no report. A
  throwaway test that leaves a 30 s timer and a listening server is still reported, as `TCPServerWrap, Timeout`
  (one `Timeout`, not two) with only the server listed.
- **Gate (2026-12-24):** `npm run check:full` passed with no open-handle report: 970 unit tests, 270 integration
  tests, the packaging gate and the VSIX smoke test.

## #130 — Dictation: small follow-ups from the #128 review ✅

Branch: `fix/130-dictation-follow-ups`. Decisions: #130 and its comment of 2026-12-24 (the issue fixed scope and
acceptance; the two small choices below are mine).

- **First-run consent (`src/chat/osDictation.ts`):** the macOS `osascript` run gets 60 s (was 15 s) to leave time
  for the "control System Events" prompt, and a timeout (`execFile` killed the child, `err.killed`) now maps to
  `permission` instead of `failed`. Windows keeps 15 s, and a timeout there stays `failed` (no consent prompt).
- **Shortcut hint:** the notices and the README say "your Dictation shortcut (System Settings → Keyboard →
  Dictation)" plus Edit → Start Dictation, not "press Fn or 🌐 twice" (not every Mac's default).
- **Absolute tool paths:** `/usr/bin/osascript`; `windowsPowerShell()` joins `%SystemRoot%` (fallback
  `C:\Windows`) with `System32\WindowsPowerShell\v1.0\powershell.exe`.
- **Dead code:** removed `PromptEditors.reveal` (no callers since #128).
- **Review fixes (PR #323, three reviewers):**
  - The longer wait let a late consent start dictation in whatever app was in front. The AppleScript now takes VS
    Code's process id (`process.ppid`: the extension host is a child of VS Code's main process, which owns the menu
    bar; checked with `ps`) and acts only on that process, and only while it is frontmost. Otherwise it returns
    `notFrontmost` (new failure: "another app came to the front … click the mic again") or `noApp` (`failed`, with
    the manual steps). Dry-run by hand (click replaced by a return): VS Code → would click, Finder → `notFrontmost`,
    an unused id → `noApp`.
  - A second mic click during the wait started a second run, which found Stop Dictation and reported `noMenuItem`.
    `Dictation.start()` now returns the start under way (shared by the chat and the prompt editor).
  - The website's privacy page (`site/src/pages/docs/privacy/index.astro`) had the old Fn/🌐 hint.
- **Tests:** unit (`osDictation.test.ts`): a timeout maps to `permission`, a non-timeout error still to `failed`;
  `notFrontmost` and `noApp`; the PowerShell path; the macOS notices name the user's shortcut setting and no Fn/🌐
  key. Integration (`dictation.test.ts`): a click while a start is pending joins it, a later click starts again. Not
  exercised: a real first-run consent prompt, and Windows (no Windows machine).

`npm run check:full` passed (2026-12-24, after the review fixes): 970 unit tests, 270 integration tests,
the packaging gate and the VSIX smoke test.

## #137 — Flaky shell tool calls test: "setting off" timed out waiting for turn end ✅

Branch: `fix/137-shell-changes-flake`. Requirements and decisions: #137 and its comment of 2026-12-23. In one full
run (2026-12-10) "setting off" timed out after 15 s on "turn end". A `shell-changes` turn takes about 2 s (a
1.5 s sleep and one `node` terminal), so the timeout was not the limit. The run left no diagnostics and the flake
did not reproduce, so the cause is unconfirmed. Most likely it is one of the #143 causes (that suite failed in the
same run): the chat tab was hidden after "composer ready" (`retainContextWhenHidden: false`, and `reloading()`
clears the rendered report), or the Send `testClick` was dropped (it is acknowledged even when the click does
nothing).

- **Fix (`shellChanges.test.ts`, user decision: the #143 approach):** the suite tests the shell tool card, not the
  composer. `run()`, shared by all three tests, sends the prompt with `api.sessions.prompt` (15 s deadline), waits
  for `idle` in the store, then opens the chat and waits for the rendered walkthrough. The waits that read the
  rendered report (walkthrough, "changed files", the "setting off" tool card) show the chat again whenever they
  find its tab hidden (`waitForChat`), so a hidden tab no longer fails them. If a wait times out, the error adds the
  session state, transcript size, the `call-sh` tool call's status, whether the chat is open and visible, how often
  it was shown again, and the rendered item kinds. No product change.
- **Gate (2026-12-23):** the suite alone (`MOCHA_GREP="shell tool calls"`) passed 10 of 10 runs with one `yes`
  process per CPU running (load average up to ~14). `npm run check:full` passed: 966 unit tests, 269 integration
  tests, the packaging gate and the VSIX smoke test.

## #272 — Flaky prompt suggestions test: next list read as "still shown" after Send ✅

Branch: `fix/272-suggestions-flake`. The suggestions test (since #291 "grey text in the empty input, Tab takes
it …") sometimes failed at "hidden after Send". After the click it waits for the reported input to be empty, then
checks the grey text. The host keeps only the webview's latest report, and the `speed-suggestions` turn had no
steps worth waiting on, so the mock could finish it and send the same list again before the 20 ms poll read the
report. The report then already showed the next turn's suggestion.

- **Fix (`speed-suggestions.json`, `chatSpeedSuggestions.test.ts`):** each turn of the scenario starts with a
  500 ms `sleep` (the issue's suggested hold), so the report that cleared the input is read before the next list
  can arrive. The "hidden after Send" message also names the store's `promptSuggestionsSeq` then and at Send, so a
  lost race shows as such. It is not asserted: the store moves before the report shows the new list, so a host
  stall could fail a valid report (review). No product change. A signal-based hold (the test releasing the
  mock) would need a new mock↔test channel; not worth it for one assertion.
- **Gate (2026-12-23):** the suite alone (`MOCHA_GREP="Speed and prompt suggestions"`) passed 10 of 10 runs.
  `npm run check:full` passed: 966 unit tests, 269 integration tests, the packaging gate and the VSIX smoke test.

## #206 — Flaky review test: cursor line checked before the finding link's selection ✅

Branch: `fix/206-review-selection-flake`. The #164 test "findings render as cards; the link opens the file …" failed
once under the full suite with `selection.active.line` 0 instead of 2. The test waited only until `math.ts` was the
active editor, then checked the cursor at once. The click reaches the host asynchronously (webview message →
`LinkService.openLocation` → `showTextDocument` with a selection), so the file can become active before the
selection is applied. The issue's other guess, the finding 1 click opening the file first, does not apply: finding 1
is `missing.ts`, which has no link.

- **Fix (`test/integration/review.test.ts`):** after the file opens, wait for the cursor on line 3 as well. If that
  wait times out, the final `assert.equal` still reports the line actually found. No product change.
- **Gate (2026-12-23):** the test alone (`MOCHA_GREP="findings render as cards"`) passed 20 of 20 runs, and the whole
  review suite (`MOCHA_GREP="Code review \(integration"`) 5 of 5. `npm run check:full` passed: 966 unit
  tests, 269 integration tests, the packaging gate and the VSIX smoke test.

## #276 — Flaky drawn tooltip test: native titles in the test report ✅

Branch: `fix/276-tooltip-flake`. The #125 test "buttons show drawn tooltips" failed once under the full suite with
`toggle-plans` and `review-committee` still having a native `title`. Root cause, not timing in the assertion: every
`update` renders the header and composer and calls `reportRendered()` in the same task, while the tooltip observer
moves a new `title` to `data-tooltip` a microtask later. The report then shows a native title that the user never
sees (microtasks run before paint). Whether a later report (a click's animation frame, a resize) replaced it
depended on message timing. The committee button made it worse: it compared its native `title`, which is empty once
moved, so it set the title again on every composer update.

- **Fix (`src/chat/webview/tooltip.ts`, `main.ts`):** `Tooltips.flush()` handles the observer's pending records
  (`takeRecords()`) at once; `reportRendered()` calls it first, so a report never shows a title the observer has
  not moved yet. The committee button compares `tooltipOf()`, like `setIconButton`.
- **Test (`chatWalkthrough.test.ts`):** after two `chat.showPlans` updates with no tooltip shown (no later report
  follows), the report has no native title. Against the old webview code this fails every time with the issue's
  exact error. Hovers are sent again (up to 3 tries, 2 s each) when the pending tooltip was dropped: one of 11 runs
  timed out waiting for the plan toggle's tooltip. A drop-reason probe in 8 further runs did not reproduce it; a
  window blur or a stray pointer event during the 500 ms delay hides a pending tooltip by design, so the test
  hovers again instead of the webview changing.
- **Gate (2026-12-23):** the walkthrough suite (`MOCHA_GREP="turn walkthrough"`) passed 10 of 11 runs with the fix
  before the re-hover (the failure: the dropped hover above), then 3 of 3 with it. `npm run check:full` passed: 952
  unit tests, 269 integration tests, the packaging gate and the VSIX smoke test.
- **Review fix (2026-12-23, review committee, all three reviewers):** `flush()` could start a second report in the
  middle of its batch. A change to the shown button's title called `onChange()` → `reportRendered()` inside the loop,
  and that report's `flush()` found the queue already taken, so the batch's later buttons still had native titles. It
  happens when the hovered `toggle-plans` and `review-committee` change in one update. `handle()` now moves every
  title first and settles the shown tooltip once afterwards: it hides it when the button is gone or has no tooltip,
  otherwise it repositions it and calls `onChange()`. A removed button is no longer positioned before being hidden.
  From `flush()` it never calls `onChange()`, because its caller reports next. Not covered by a test: the host keeps
  only the last report, and the correct one replaces the extra report right away. After the fix, the walkthrough and
  composer suites passed 3 of 3 runs, and `npm run check:full` passed again (952 unit, 269 integration, packaging
  gate and VSIX smoke).

## #136 — Keep temporary run cards across history replay

The original chat sets its visible run cards aside when a history replay begins and puts each back when the replay
completes, at the end of the turn it was in (`src/model/replayCards.ts`).

- **Placing**: the user prompts from before the replay are matched with the replayed ones, from the last `/clear`, by
  message ID where the agent keeps it, else by text and order. A prompt the agent replays with another text is matched
  by its position between its matched neighbors; one it does not replay leaves its cards at the nearest earlier turn, or
  before the first prompt. A card whose own prompt fell out of the cache goes right before the next one.
- **After the replay, not during it** (the issue suggests inserting while prompts arrive): prompts sent in chunks are
  final by then, and prompts on both sides of a gap are known. Nothing new is stored.
- Only a replay without any prompts puts the cards at the end; it is logged. Runs started during the replay go to the
  end too. Updates during the replay still reach their card, and the transcript limit applies.
- **Tests**: `replayCards.test.ts` (between, before and after prompts, repeated and missing prompts, chunks, two
  reloads) and the mock agent reload in `temporarySessions.test.ts`, which checks the position over two reloads.

## #303 — Archiving a session mid-turn: cancelled turn end, no error ✅

Branch: `archive-mid-turn-303`. Bug: Archive (or Close) during a running turn sent only `session/close`, waited up to
2 s and killed the agent. The SDK then rejected the running `session/prompt` (v1) or the idle waiter (v2) with "ACP
connection closed": an error toast for an archive the user had just confirmed (an error log for a queued prompt). On v1
the turn had no end, and tool calls stayed in progress under the "Archived" banner. Decisions (user, recorded on the
issue): send `session/cancel` first with a short wait; cover every user stop (Archive, Close, the replacement paths,
Delete, Forget); open tool calls end as cancelled in the whole tree.

- **Cancel before close** (`SessionService.close`): when the turn is active, queued prompts go back to the composer
  (the turn's end must not send them), then `session/cancel` and up to `STOP_TURN_WAIT_MS` (1 s) for the turn to end
  (v1 prompt response, v2 idle). An agent that answers in time ends the turn itself with `cancelled` and its last
  tool-call updates. A failed cancel is only logged; the close goes on as before (`session/close`, up to 2 s, kill).
- **No error**: connections shut down on purpose (Archive, Close, Delete, Forget) are remembered (`stopped`, a
  `WeakSet` of connections). A prompt they cut off resolves as `cancelled` instead of rejecting, so neither the chat
  nor the queue reports it. Crashes are unchanged: the prompt still rejects after `settle()` and the crash toast and
  banner appear (the phase 8 "crash mid-turn" test).
- **Cancelled turn end** (`SessionStore.endStoppedTurns`, called by `close` after the process stopped): in the
  session and all its subagents, tool calls still pending (or without a status) or in progress become `cancelled`.
  Each turn still open (a `turnStart`, or a reported `running`/`requires_action` state) gets a `cancelled` turn end
  and an idle reported state. A turn the agent already ended is left alone, so there is never a second turn end.
- **Tests**: new mock scenarios `stop-mid-turn` (v1 and v2: a running tool call, then waits for the cancel) and
  `stop-mid-turn-hangs` (the same, ignoring `session/cancel`, so the 1 s wait runs out). Unit tests in
  `sessionService.test.ts` archive mid-turn for both protocols and both scenarios: the prompt resolves, one
  `cancelled` turn end, the tool call cancelled, the queued prompt back in the composer, no issue. A store test covers
  the subtree rules and that a second call adds nothing. The integration test in `phase8.test.ts` sends through the
  chat (the path that showed the toast), archives with the command after the "still working" confirmation, and checks
  no toast, the rendered turn end and no running tool line, for v1 and v2. All of these fail without the fix.
- **Review fixes** (committee review of PR #308):
  - A refused Delete takes its connection out of `stopped` again and sends prompts queued meanwhile; later errors are
    reported as before.
  - While a connection is stopping, no prompt reaches it: `prompt()` refuses, typed or steered input is queued (and
    back in the composer once the session closed), and the queue does not drain into it.
  - Startup commands stop when the session is stopping or closed, or when a command ends `cancelled` (Stop, Archive,
    Close). An initial prompt left unsent goes back to the composer instead of being lost or failing with a toast.
  - Close of a session whose agent is gone already (a crash) changes nothing: no turn end is invented.
  - The 1 s limit covers sending `session/cancel` too, so an agent that stops reading its input can't hold the close.
  - `endStoppedTurns` takes the scope from `openTurns`, read when the stop begins: only those turns' tool calls are
    cancelled, never ones of earlier turns or an idle session. They are set directly, not through `apply`, so
    Modified Files does not see old diffs again. `onDidUpdateToolCall` still fires, and `ShellChangeTracker` now
    counts `cancelled` as finished. When the agent ended the turn itself, its walkthrough shows those commands as
    cancelled instead of "no exit status".
- **Not changed**: windows closing (deactivate) still drop their connections without a cancel.

## Website: chat screenshot, last placeholder

Branch: `site-chat-screenshot`. The last placeholder (Features → "A chat tab per session", noted as a GIF of
prompting and a permission card) is filled with the user's light and dark captures of a chat tab
(`site/src/assets/chat-*.png`, 2× crops with opaque backgrounds, shown with `natural` and `framed`). They show review
findings with fix buttons, Fix All and the prompt box, which matches the section's text about Review; the alt text
describes that, not the old GIF note.

- `ScreenshotPlaceholder.astro` had no uses left and is removed; `site/README.md` now describes `ThemedScreenshot` only.
- `DocsLayout`'s prose spacing rule targeted the placeholder only, so the docs screenshots live since #306 had no
  vertical margin; it now targets `.themed-screenshot` (24px above and below).
- Not deployed yet.

## Website: docs screenshots, light and dark

Branch: `site-docs-screenshots`. Three more placeholders are filled with the user's light and dark captures, copied to
`site/src/assets/`: the New Session form on Getting started (`new-session-*`), the Sessions panel (`sessions-panel-*`)
and the Session Info panel (`session-info-*`) on Features. The Features GIF placeholder (prompting and a permission
card) stays.

- **`ThemedScreenshot`** gets two options for 2× panel crops: `natural` caps the figure at half the narrower image's
  pixel width (srcset 1× and 2×), so a narrow panel is not blown up to the column width; `framed` adds a 1px border
  and rounded corners, because these crops have opaque backgrounds. The landing page's hero is unchanged.
- **Alt text** describes what the captures show, which differs a little from the old placeholder notes: the New Session
  capture has Current branch selected, not a new worktree, and the Sessions panel capture shows delegates and the
  Temporary group, not custom groups.
- Each pair differs by a few pixels (12–24 px), so toggling the theme moves the content below by up to 25 px.
- **Checked** with `astro preview` in VS Code's browser: each page shows the version for its theme and switches with
  the toggle; the Sessions panel renders at 274 px, Session Info at 370 px, the New Session form up to 821 px.
- **Deployed 2026-12-20** after merging #306 (Worker `soliscode-sunbeam`, version
  `bc0f4478-22b4-4f9c-acf6-b6b91a64960f`). Live checks: Getting started has no placeholder left, Features one (the
  chat GIF), the WebP images are served (200, `image/webp`), redirects and the 404 page behave as before.

## Website: landing page screenshot, light and dark

Branch: `site-hero-screenshot`. The landing page's overview placeholder ("The Sessions panel (left), a chat tab and the
Session Info panel (right)") is filled with the user's two window captures (3696×2242, transparent margins with the
window shadow), copied to `site/src/assets/sunbeam-screenshot-{light,dark}.png`.

- **`ThemedScreenshot`** (`site/src/components/`): renders both through Astro's `<Image>` (WebP, srcset 640–2560 px,
  about 30–480 KB each instead of 1.7 MB) and shows the one matching `data-theme` on `<html>`, with the same CSS
  approach as the web kit's logo. The theme toggle and the OS preference switch it at once. The hidden one is
  `display: none`, so the accessibility tree has the image once. Both versions are downloaded: checked in the
  browser, lazy loading does not skip the hidden one.
- **Checked** with `astro preview` in VS Code's browser: dark theme shows the dark capture, light the light one, and
  toggling switches it. The site is excluded from the VSIX (`site/**` in `.vscodeignore`).
- **Deployed 2026-12-20** after merging #305: `npm run deploy` in `site/` (Worker `soliscode-sunbeam`, version
  `82d59704-a4d1-47a2-849e-99e1f38bcde8`). Live checks: `/sunbeam` → 307, `/sunbeam/` 200 with both images in the
  page, the dark WebP served (200, `image/webp`), docs 200, a missing page 404, `soliscode.com/` 200.

## #302 — Archiving a session while it reconnects ✅

Branch: `fix-302-archive-during-reconnect`. Bug: `setArchived` closes only a connected session, so a session archived
while it reconnected was only marked archived. The reconnect then finished, marked it connected and ran its startup
commands. The result was an archived session hidden from the Sessions panel with its agent still running. Decisions
(user, recorded on #302): abort the reconnect instead of waiting and closing; cover the start-fresh path (#152) too;
keep archiving a reconnecting session without the "still working" confirmation.

- **SessionService**: each reconnect in flight has an attempt record (`attempts`). Archiving the session (the
  record's `archived` going from false to true, seen by the store's record listener) abandons the attempt. A session
  already archived when its reconnect began is reconnected on purpose (the chat's Reconnect on an archived session),
  until it is unarchived and archived again. `doReconnect` checks before launching (after the registry wait and the
  launch slot), after the agent starts and after `session/load`/`session/resume`. An abandoned attempt shuts the new
  connection down, clears the "Reconnecting…" issue and returns the new outcome `archived`. No startup commands run
  and no "Reconnected" divider is added.
- **Review fixes** (committee review of PR #304):
  - An agent that is loading or resuming when the session is archived is shut down at once, so a load that never
    answers can't keep the agent or a reconnect slot. The failed request then ends as `archived` and the cached chat
    is shown again.
  - Every failure path (outer catch, connect, load/resume, start fresh) returns `archived` for an abandoned attempt.
    It no longer shows a failure, saves `reconnectFailed` or triggers the "could not be reconnected" warning.
  - Callers share one promise per reconnect, which reconnects again after an abandoned attempt if the session was
    unarchived meanwhile. A Reconnect asked for while the session is archived does not join the abandoned attempt:
    it reconnects on purpose once that attempt ends.
  - Import Sessions does not count `archived` as a failed import. A delegate whose turn was cancelled while it
    reconnected ends as cancelled whatever the reconnect's outcome.
  - Known limit: during start fresh (#152), `session/new` is not interrupted on archive. That keeps the decided
    "replacement takes its place, archived and closed" behavior; an agent that never answers `session/new` stays
    until the window closes.
- **Start fresh** (#152): if the old session was archived while its replacement was created, the new session takes
  its place archived. It is closed before the old cache is removed and before chat tabs follow it
  (`onDidReplaceSession`), and no startup commands run. It keeps the `startedFresh` outcome, so delegate runners
  still follow the replacement.
- **Delegates**: the `archived` outcome ends a delegate's turn as cancelled, as before (#236).
- **Tests**: unit tests in `test/unit/phase8.test.ts` run against the mock agent, with an optional
  `rerunOnReconnect` startup command in the rig:
  - archived while waiting for the registry: nothing launched
  - archived while `session/load` hangs (new scenario `reconnect-load-hangs`): agent stopped at once, no failure
    remembered, cached chat shown, no startup command
  - archived then unarchived during a slow load (new scenario `reconnect-load-slow`): reconnects after all, and the
    startup command is sent, as the control for the other checks
  - archived before the reconnect began: still reconnected
  - archived on purpose, unarchived and archived again: abandoned
  - a Reconnect after archiving during the automatic one: reconnected on purpose, launched once
  - a never-prompted session archived while started fresh: closed before the replace event, no startup command

  The Import Sessions change has no automated test (it is covered only by the VS Code integration suite, which
  doesn't archive during an import).

## #297 — Release 1.0.0 on the VS Code Marketplace ✅

Branch: `release-1.0.0`. Decisions (user, recorded in #297): the 1.0.0 VSIX is uploaded by hand on the Marketplace
manage page (publisher `soliscode`, created 2026-12-20), as a normal release, not a pre-release; Open VSX is
deferred to #299; the never-published `[0.0.1]` changelog notes are folded into `[1.0.0]`. Azure DevOps global PATs
are retired on 2027-01-27, so later releases publish from GitHub Actions with `vsce publish --oidc` (#298).

- **Manifest**: version `1.0.0` (and the lockfile); added `homepage` (the website, #289), `bugs` and ten `keywords`.
  `"private": true` stays: vsce 4.1.1 packages without a warning, and it guards against an accidental npm publish.
- **CHANGELOG**: one `[1.0.0]` entry describing the first release, taken from the README.
- **README**: removed "pin" from the Sessions panel features (Pin / Unpin was removed in #102); same fix on the
  website's landing and Features pages. Relative links become `github.com/soliscode/sunbeam/blob/HEAD/…` in the
  VSIX (the repository is public); the README has no images, only screenshot placeholders in HTML comments.
- **Regression fixed**: the unit test "v1: store dump matches the golden snapshot" failed on `main` since #293 added
  `startedAt` / `endedAt` to thought messages without updating `test/golden/store-v1.json`; regenerated (only those
  two fields changed).
- **Checks**: `npm run check:full` passes (including `package:smoke`, which installs the VSIX into a clean VS Code);
  the VSIX also installs as `soliscode.sunbeam@1.0.0` into a throwaway profile of VS Code 1.151.1. `vsce package`
  prints no warnings.
- **Published 2026-12-20**: merged in #300 (197f343). The VSIX built from `main` (SHA-256 `c3b4ba55…bbb3`) was
  uploaded by hand on the manage page and passed Marketplace verification. The gallery API lists `soliscode.sunbeam`
  1.0.0 under publisher SolisCode, and `code --install-extension soliscode.sunbeam` installs v1.0.0 into a clean
  profile. Tag `v1.0.0` (annotated, on 197f343) and the GitHub release "Sunbeam 1.0.0" carry the same VSIX, with the
  changelog entry as notes. Release steps for the next version: #298 (GitHub Actions, `--oidc`), #299 (Open VSX).

## #289 — Project website at soliscode.com/sunbeam ✅

Branch: `sunbeam-site`, merged in #290; deployed 2026-12-20 after the Marketplace listing went live (#297).
Decisions (user, recorded in #289): the primary button links to the Marketplace listing, so `npm run deploy` waited
until `soliscode.sunbeam` was published; the quick start is `code --install-extension` plus first steps; the docs are
several pages.

- **Site** (`site/`, standalone Astro 7.5.2 project with web kit v1.0.0 and wrangler 4.176, Node ≥ 22.23.4, the
  Astro minimum): landing page (hero with `media/icon.svg`, features, supported agents, quick start, requirements,
  MIT note), six docs pages (Getting started, Features, Harnesses, Presets and start options, Settings, Privacy) and
  a 404. All text comes from the README and `package.json`. Screenshots are dashed `ScreenshotPlaceholder` boxes
  that say what each should show. `site/README.md` has the commands and the deploy notes.
- **Serving under /sunbeam**: `base: '/sunbeam'` and `outDir: './dist/sunbeam'`; `wrangler.jsonc` serves `./dist`
  with routes `soliscode.com/sunbeam` and `soliscode.com/sunbeam/*` (no custom domain). Cloudflare looks up assets
  by full path, so this gives the trailing-slash redirect and the nearest `404.html` without `assets.base_path`,
  whose redirect behavior under a base path the docs do not state. Checked with `wrangler dev`: `/sunbeam` →
  307 `/sunbeam/`, deep links 200, misses at any depth 404 with the Sunbeam 404 page. `wrangler deploy --dry-run`
  accepts the config and warns that the routes serve assets on a configured path (that is this mapping).
- **Kept out of the extension**: `site/` is in `.vscodeignore` (already covered by its `**` allowlist;
  `package:check` lists no `site/` files), ignored by ESLint, and its `node_modules`, `dist` and generated
  `.astro/` are ignored by Prettier, markdownlint and cspell. Its own sources (config, `links.ts`, `README.md`)
  still go through Prettier, markdownlint and cspell. The root `tsconfig.json` and Knip only cover `src/`, `test/`
  and `scripts/`.
- **Small choices**: shared URLs, the pitch and the base-path `url()` helper live in `site/src/data/links.ts`;
  docs pages are `.astro` (no MDX integration and no syntax-highlighting colors), styled by a scoped `.prose` block in
  `DocsLayout.astro` that uses only kit tokens; the hero imports the extension icon from `../media`, allowed in the
  dev server through `vite.server.fs.allow`.
- **Checks**: `npm run build` in `site/` has no warnings; every internal link and asset under `/sunbeam` returns
  200 in `astro preview`; click-through in VS Code's browser in light and dark themes at 390 px and desktop
  widths (mobile menu, theme toggle, docs sidebar, tables scroll sideways on a phone), no console errors other than
  the expected 404 status on the 404 page. `npm run check` and `npm run package:check` pass.
- **Deployed 2026-12-20** with `npm run deploy` in `site/` (Worker `soliscode-sunbeam`, version
  `73bf8ab6-315a-4b95-a6fa-a4b64c214313`, routes `soliscode.com/sunbeam` and `soliscode.com/sunbeam/*`). Live checks:
  `/sunbeam` → 307 `/sunbeam/`; `/sunbeam/` 200 "Sunbeam · SolisCode", with the install button linking to the live
  listing; `/sunbeam/docs/harnesses/` 200; `/sunbeam/docs/nope` 404 "Page not found · Sunbeam · SolisCode";
  `https://soliscode.com/` 200 "SolisCode" (still the homepage).

## #250 — Shell change snapshots: same-size rewrites ✅

Branch: `feature/250-snapshot-racy-clean`.

- **Cause (confirmed)**: `snapshotTree` copied the real index into a temporary one with `fs.copyFile`, which gives
  the copy a fresh mtime. Git trusts an entry's stat data when the entry is older than the index file; entries as new
  as the index ("racy clean") are re-hashed by content. With the fresh mtime every entry looked older, so a file
  rewritten to the same size within the timestamp tick of its index entry was recorded with its committed content.
  This affected real snapshots too, not only the test (e.g. a same-size `sed -i` right after a commit). Shown with
  `git diff-files` against both copies: the real index and a copy that keeps the mtime report the file, a
  fresh-mtime copy does not.
- **Fix** (`snapshots.ts` `copyIndex`): the copy keeps the original's atime and mtime (`fs.utimes`; `Date`
  truncation to milliseconds only makes the copy older, so no entry loses its racy status). If the copy or the
  timestamp fails, the temporary index is removed and `add` hashes everything (slower, correct).
- **Tests**: a deterministic unit test forces the racy case (`core.trustctime=false`, the file and the index
  backdated to the same mtime) and failed before the fix with the issue's `'one\n' !== 'two\n'`. The snapshot suite
  passed 50 runs in a row. The old flake could not be reproduced in 30 runs before the fix (it needs a second
  boundary between the rewrite and the copy).

## #114 — Session Info: "Last turn" row ✅

Branch: `feature/114-last-turn-row`. Decisions (user, recorded in #114): the row is the last one under Environment.
It summarizes the latest finished turn since the last `/clear` and is hidden when that turn did no work. While a new
turn runs, the previous row stays.

- **Model** (`transcriptSearch.ts`, next to `clearedFrom`; not in `turnSummary.ts`, where it would make an import
  cycle with `SessionStore`): `lastTurnEnd` returns the last `turnEnd` item after the last `/clear` when it has a
  walkthrough. Only turns that did work get one. It walks back only to the last turn end; a `/clear` after it
  hides it, so Session Info's refreshes do not scan the whole transcript (review).
- **View** (`infoPresentation.ts` `lastTurnRow`, `InfoTreeProvider` `lastTurn` element): the description is the chat
  card's headline (`walkthroughHeadline`, now shared from `chatPresentation.ts`) plus `costDifference`. The tooltip
  adds the context change and lists files (relative to the effective cwd), commands (`✓` / `✗` / `•` with their exit
  status) and steps, cut at 10 rows per list. Subagents (drill-in) use their own transcript.
- **Click**: the hidden command `sunbeam.info.openLastTurn` opens the chat with a `scrollToItem` target for the
  `turnEnd` item. `chatItemIdOf` now maps a `turnEnd` item that has a walkthrough to its card (`<id>w`).
  `InfoPanel` gets `chat` (only `open`) as a new dependency.
- **Chat webview** (review): scrolling to a walkthrough opens it when collapsed. While walkthroughs are hidden, it
  shows that one card until the setting changes, the way #231 reveals a hidden tool card (`revealedWalkthroughs`).
  A new scroll also moves the highlight: before, an earlier highlight within its 1.5 s stayed, so two cards were
  highlighted and the test report named the first.
- **Limitation**: replayed history gets no walkthrough (#73). After a reconnect that replays the history, the row is
  hidden until the next turn that does work, just as the chat card disappears.
- **Tests**: unit tests for the row (counts, cost, `—`, tooltip and its cut, hidden cases, a turn after `/clear`, the
  running turn) and for the click target resolving to the walkthrough card. The integration test in
  `chatWalkthrough.test.ts` checks that the command opens a collapsed card, and that it shows a card while
  walkthroughs are hidden and forgets it once the setting changes.

## #159 — MCP servers: MCP marketplaces (PR C) ✅

Branch: `feature/159-mcp-marketplaces` off `main` (after PR B, #284). Decisions: #159 comment of 2026-12-17.

- **Verified live (2026-12-17):** the Official (`https://registry.modelcontextprotocol.io`) and GitHub
  (`https://api.mcp.github.com`) registries both serve `GET /v0.1/servers` with `search`, `limit`, `cursor` and
  `version=latest`; entries use the `server.schema.json` of 2025-09-29 / 2025-12-11 (`packages`, `remotes`, `_meta`).
  The GitHub one adds `readme`, `license` and the repository under the publisher-provided `_meta`.
- **Registry module** (`src/mcp/mcpRegistry.ts`, no VS Code API): parsing (unnamed entries dropped, only http(s)
  links), the install options (remotes first, pinned packages, `{VAR}` → `${env:VAR}`, secret and required variables
  as templates, defaults used, optional ones listed), server names, marketplace URL rules and `RegistryClient` (15 s,
  5 MB, 5-minute cache).
- **Host** (`McpManager`): the marketplaces (workspace values only when trusted), search per enabled marketplace in
  parallel, Load More, details and Install from the entries it fetched (the webview never sends an entry back), links
  opened only when a detail showed them, marketplace writes through the shared settings queue.
- **Deviation:** registries give no display name, so custom marketplaces are labelled with their host. The README is
  shown as plain text (not rendered Markdown): it is untrusted remote content, and the Markdown renderer would grow
  the bundle several times over.
- **Tests:** unit `mcpRegistry.test.ts` (live shapes); integration `mcpMarketplaces.test.ts` against a mock
  registry on localhost (the real ones are never called; the built-in GitHub marketplace is turned off there). The
  MCP suites now close the panel in their teardown instead of calling `dispose()`, which also dropped the shared
  manager's listeners for every later suite.
- **Review fixes (2026-12-17, committee of three):** registry values holding `${…}` (Sunbeam's own template
  syntax) make an option uninstallable, so an entry cannot read your environment; secret literals become
  `${env:NAME}`, header and template defaults are used, `{VAR}` in env values is listed, an empty value counts as
  unset; required arguments without a value are listed under "Required" in the install notes; a package without a
  version is not installable (OCI: a tag or digest after the last `/` counts as pinned); OCI images from a non-Docker
  Hub `registryBaseUrl` get its host (a different host is refused); npm always gets `-y`; an optional named argument
  with no value or value hint is a flag. The client refuses a large `Content-Length` and streams the body, stopping at
  5 MB; its cache drops expired pages and keeps at most 100. Marketplace URLs are canonical (lower-case host, no
  default port, no `/v0` or `/v0.1`, no trailing slash; a bare `?` or `#` is refused), so a built-in written
  differently counts as a duplicate. Load More sends the query of the results shown, is disabled while in flight,
  skips names already shown and keeps the cursor after an error. Install names the detail snapshot it was shown
  from; the host keeps only that one and clears its results and links when the panel closes.

## #159 — MCP servers: Manage MCP Servers tab and Session Info list (PR B) ✅

Branch: `feature/159-mcp-manager` off `main` (after PR A, #282). Decisions: #159 comment of 2026-12-17.

- **Catalog** (`src/mcp/mcpServerCatalog.ts`, pure): form ↔ entry (`formFromEntry` tolerates invalid entries,
  `entryFromForm`), `formProblems` (name, command or http(s) URL, variable and header names, secret literals unless
  carried over unchanged, the same rule in every scope), the rows (`configuredServers`: managed, workspace, user, with
  `replacedBy` and `removes`), `.mcp.json` and harness read-only rows, `renameInPresets`, `unsupportedBy`.
- **Host** (`src/views/McpManager.ts`, `sunbeam.manageMcpServers`): writes are serialized; managed servers through
  `ManagedMcpServers.set`/`replace` (new: a rename that keeps the position); settings scopes keep key order. A rename
  updates the user and workspace presets only when the renamed entry wins (managed > workspace > user); a name taken
  in the same scope is refused. The Workspace scope needs a trusted workspace with a folder. Remove confirms and
  removes only an unchanged entry. `.mcp.json` approval is read with the new `McpJsonApprovals.decision` (never asks).
  `.mcp.json` files are not watched: read again when the panel becomes visible and on Refresh.
- **Transport notes:** the harness probe now records the agent's MCP capabilities (`HarnessProbeResult.mcp`), so a
  server whose transport an enabled harness cannot take says "Not passed to …".
- **Entry points:** the command (Command Palette, AI Sessions `…` menu after Manage Presets) and a
  "Manage MCP Servers…" button in the shared MCP picker (New Session, Manage Presets).
- **Session Info:** `SessionService.mcpServersFor` returns what it sent (name, transport, source) and skipped; kept on
  `SessionLive.mcpSetup` (memory only) and shown in a collapsed "MCP Servers" section; before the first setup in this
  window the section shows the selection. Plugin-provided servers wait for #90.
- **Review fixes (committee of 2026-12-17, 16 findings):** URLs with a user name or password are refused and shown
  as `•••@`; `${…}` templates in URLs validate (a placeholder stands in); `url` wins over `command` in the form as in
  the parser; rows carry the stored key (names with spaces around them) and a revision, so a form opened on an older
  entry cannot save; writes go through `serializedSettingsWrite`; workspace rows are read-only and Remove refuses in
  an untrusted workspace; a workspace rename changes only workspace presets; a rename onto a higher scope's name is
  refused; a failed preset write undoes the rename; panel states are numbered (an older one is dropped) and errors
  stay until the next action; Remove says which server takes over; values with line breaks survive an edit; a
  skipped command shows as configured (never expanded); the checkbox and picker button layout. Tests: VS Code can
  still bring back an older `globalState` value after a quick run of writes (#184, after `ConsistentMemento` has
  confirmed the write), so the MCP manager suite clears managed servers until they stay empty and the Manage Presets
  MCP test starts from none.
- **Tests:** unit `mcpServerCatalog.test.ts`, a Session Info case in `mcpServers.test.ts`, probe tests; integration
  `mcpManager.test.ts` (add managed through the form, secret refused, rename into presets, default toggle, Remove
  with confirmation, workspace `null` entry).

## #159 — MCP servers: managed scope, default set, Default/Custom in presets and New Session (PR A) ✅

Branch: `feature/159-mcp-servers` off `main`. #159 is split into stacked PRs: **A** (this one) the server model and
the Default/Custom selection in Manage Presets and New Session; **B** the Manage MCP Servers tab (Add Custom Server…,
Edit, default-set toggle, Remove, Session Info list); **C** MCP marketplaces. Decisions are on #159 (2026-12-17).

- **Managed servers** (`src/mcp/ManagedMcpServers.ts`): `globalState` key `sunbeam.managedMcpServers`, the
  `sunbeam.mcpServers` entry shape plus `default`. `set` refuses invalid entries, the name `sunbeam` and secret-looking
  literals (the #158 checks: `mapProblems`, `argsProblems`, `textProblems`); `setDefault`, `remove`, `onDidChange`.
  Nothing adds them from the UI yet (PR B); tests use the store directly.
- **Default set:** a `default` field on every entry (absent or `true` = in; anything else is warned about and counts
  as in), so existing settings stay in. `parseMcpServers` carries it as `inDefault`; it is never sent to the agent.
- **Precedence:** `layerManagedServers` puts managed over the user/workspace layering (`layerMcpServerSettings`), each
  as a whole entry. `selectMcpServers` then keeps the default set or the Custom names; `null` entries are kept (they
  still remove a `.mcp.json` server). Resolution order: `.mcp.json` < selection < harness entries, as before.
- **Missing names:** a Custom name no server has is reported as skipped ("no MCP server of this name is configured")
  through the existing once-per-harness-and-server warning, unless `.mcp.json` or the harness supplies it.
- **Presets:** `mcpServers` on a preset: `"default"`/absent = Default, an array of names = Custom (trimmed, no
  duplicates; anything else is warned about and means Default). Only presets have it, not `startOptions`.
  `presetToRaw` writes it, so Manage Presets and Save as Start Option save it; `set_start_preset` keeps it (it keeps
  every key it is not given).
- **Sessions:** `startSession`/`createSession` take `mcpServers` (`McpSelection`: `'default'` or names); undefined
  means the preset's list, else Default. A Custom list is stored as `startMcpServers`; Default stores nothing, and
  every setup asks for the default set as it is then. Reconnect, fresh start (#152), reset (#178) and New Session from
  This One pass the record's choice explicitly, so a Default session stays Default even if its preset is Custom now.
- **UI:** one picker (`src/chat/webview/mcpServerPicker.ts`) for both webviews: Default / Custom radios, a checkbox
  per server with its scope, transport and "not in the default set", names no server has at the end, and Reset.
  Choosing Custom starts from the default set as it is now. Manage Presets: a new "MCP servers" section; Reset checks
  the current default set. New Session: an "MCP servers" row after the preset's values; the model keeps an override
  only when it differs from the preset's value (so Reset, which posts the preset's value, clears it). Both follow
  `McpServerSettings.onDidChangeChoices` (settings or managed servers changed).
- **#158 tools:** `list_mcp_servers` adds a read-only `managed` section and `inDefaultSet` per server;
  `set_mcp_server` keeps `default: false` when it changes a server and notes a managed server of the same name in
  the confirmation. Writing the managed scope from the tools is #279.
- **Tests:** unit `mcpServers.test.ts` (default field, managed precedence, Default/Custom selection, resolution with
  all layers, sessions storing and re-sending the selection over a reconnect with the mock agent),
  `managedMcpServers.test.ts` (store, secret refusals, preset parsing, record parsing), `configMcp.test.ts` (managed
  listing, default flag kept), `newSessionForm.test.ts` (preset value, override, Reset, preset change, Save as Start
  Option, New Session from This One), `presetSettings.test.ts`; integration `presetManager.test.ts` (Custom list saved
  as names, Reset to the current default set, managed server not in settings, New Session override stored on the
  record while the preset stays).
- **Not in PR A:** Manage MCP Servers tab and its entry points, scope choice on Add/Install (Managed by default),
  Session Info's active server list, marketplaces, and the `AGENTS.md` / overview allowed-webview update (PR B).
- **Review committee fixes (2026-12-17):** the managed store keeps only the parsed fields (no unchecked `env` on an
  http entry), trims names, ignores `Object.prototype` keys and queues its writes; the picker choices are layered
  exactly as session setup layers them; the picker updates checkboxes in place (focus stays) and Manage Presets
  disables Reset while Default is chosen; the dirty check ignores list order; New Session compares its override with
  the preset each time; start-option summaries name a Custom MCP list; `list_mcp_servers` gives harness servers no
  default-set flag. The same diff base (stale local `main`) also covered merged browser and chat work, fixed here
  too: screenshots anchor to their `screenshot_page` call, are dropped by a replay that lacks it and lose their data
  in the transcript cache; failed opens close a stray tab only when it is certainly theirs (and only when the page
  list was understood); more VS Code 1.151 failure texts are errors, and its remote-forwarding note (`Note: … was
  rewritten to …`, found in the bundle after all) is not; an interrupted run keeps its deferred id, and Sunbeam's own
  timeout (now 150 s, above the largest `timeoutMs`) no longer ends a run; uploads must be files; resolved-root
  `file:` paths are accepted; pages closed with a dialog open are closed after dismissing it; plus the smaller
  cleanups (thumbnail eviction, `mkdtemp` retry, closed
  chat tabs, log URL shortening, token disposal, deferred-run ownership). The Markdown media tags, media preview
  choice and media cache check were fixed on `main` by #278 meanwhile; its versions were kept.

## #278 — Quota panel: hide unavailable pools ✅

Branch: `feat/278-hide-unavailable-quota-pools`. Reported by the user ("unavailable · Disabled by your organization"
in the Quota panel); decisions are recorded on #278.

- `quotaPresentation.ts`: `shownPools` leaves out pools whose state is `unavailable` or unknown (the RFD maps unknown
  states to unavailable; user decision: hide them too). `quotaPools` and the refresh after a reset
  (`QuotaView.refreshAfterReset`) use only shown pools; the status bar tags (`meterTags`) only the meters shown, so
  the first shown pool gets no prefix.
- `quotaHarnessListed`: a harness is listed when it has a pool to show, or when every pool was left out and at least
  one of them as unavailable (user decision); one whose pools were all left out for meters without a percent is still
  skipped (#186). The panel
  shows "No quota data." for a listed harness without pools (`RenderedQuota.harnesses[].empty`).
- The mock `quota` scenario's "Extra usage" pool is now `available` (it was `_paused`, which is now hidden) and gains
  an unavailable and an unknown-state pool that the integration test expects to be left out; a new
  `quota-unavailable` scenario covers the "No quota data." harness.
- `meterSeverity` still judges unavailable pools severe; it is no longer reached for them by the view.

Review committee (Claude · Opus 5.5, Antigravity · Neon 4, Codex · Astra 6.3) over the branch since `a692dfad00ef`,
which includes the merged #188, #189 and #260 work. Fixed:

- `fileCards.ts` `editorChoice` (moved there from `fileActions.ts` so it is unit-tested): a file VS Code's media
  previews take by name opens with `vscode.open`; other media opens in the audio or video preview by editor id when
  its type plays there (`clip.m4a` typed `audio/mpeg`, `clip.mov` typed `video/mp4`); anything else, video included
  (`.mov` typed `video/quicktime`), gets the "VS Code cannot play" message instead of a binary text editor.
- `markdown.ts`: `audio`, `video`, `source` and `track` are forbidden in agent Markdown; `media-src data:` (#188) is
  only for the file cards' players.
- `audioType` / `videoType` return nothing for `text/*` types, and `sourceAudio` / `sourceVideo` for embedded text
  without data; such text keeps its own name (no media extension added) and gets no Open in Default App.
- `SessionStore`: session messages merge by message id, chunks and full messages alike. Sender and recipient that
  arrive after the text fill in the existing entry, so #260 collapses one card instead of showing an expanded
  "unknown session" card and an empty one. A full message with text replaces the entry's text.
- `images.ts` `isMediaResource` matches the cards: the URI's last segment decoded (`visit%2Emp3`), the block's
  `mimeType` when the resource has none, the type trimmed; such blobs leave the transcript cache too.
- Quota status bar tags are built from the meters shown: a pool with only a balance, or without meters, placed first
  no longer gives the first shown pool a prefix. `quotaHarnessListed`'s comment says what it does.
- A secret file (`.env`, `id_rsa`) labelled as audio or an image is never flagged "Too large to show".
- Not covered by a test: the Markdown media tags (no test hook reports rendered message HTML).

## #265 — Browser tools: fixes from the #145 review committee ✅

Branch: `fix/265-browser-review`. The #145 review committee's diff base was the stale local `main`, so it also
reviewed the browser tools of #71 (PR #264); these are its findings, fixed here (user, 2026-12-16).

- **Verified in VS Code 1.151's bundle (2026-12-16):** the Playwright tools (`click_element`, `drag_element`,
  `hover_element`, `navigate_page`, `type_in_page`, `run_playwright_code`) answer `Result: <json>` (when there is
  one), the error, the deferred note `[deferredResultId=<id>] The code has not finished executing yet. …` and the page
  summary, each its own part, summary last. `open_browser_page` creates the tab, then waits for the page
  (`waitForPageAndGetSummary`, 5 s) with no cleanup when that fails. `list_browser_pages` lines are
  `- [id] Title (url) (resource-backed; navigation is limited to this resource) (active)`; a page the network filter
  blocks shows no URL.
- **Errors:** `errorOfParts` takes the tool; for the Playwright tools any part before the summary that is neither the
  result nor the deferred note is the error, so failures that come with a summary are tool errors again.
- **Deferred runs:** the id is read only from VS Code's exact note, in the part just before the summary (the result
  and the summary come from the page); `addDeferred` refuses an id another session or page has.
- **Logs:** `@browser` failures log the page URL's origin (`urlForLog`) and the error with URLs cut to their origin
  and known secret shapes redacted (`errorForLog`, `redactSecrets`).
- **Share Browser Page with Session:** offers only connected sessions with the Sunbeam MCP tools (`canUsePages`) and
  checks the target again after the pick (also when the command gets a session id).
- **`file:` URLs and uploads:** `realFileInRoots` resolves the path once, checks the resolved path against the
  resolved roots and returns it; navigation opens that file URL (query and fragment kept) and uploads send those paths,
  so a symlink changed after the check is not followed. Open and navigate check the target again after the user
  answered and refuse it if it changed.
- **Ownership:** `handle_dialog` checks the page owner again after its file checks, `run_playwright_code` after the
  JavaScript prompt and its grants (also an Always Allow), right before invoking.
- **Failed opens:** pages are listed before the open; when it fails, new pages at that URL that no session owns are
  closed. A redirect that changed the URL is not caught (no way to tell the tab from another).
- **Ports:** navigation hosts carry the effective port (`example.com:443`), so an allowed-hosts entry with the default
  port matches and Always Allow no longer covers every port. Entries without a port still match any port; grants
  saved before this change were saved without a port and keep that meaning.
- **Page list:** the `(resource-backed; …)` note is parsed; pages are forgotten by the ids listed (`listedPageIds`),
  so a line that does not parse no longer drops its page.
- **Tests:** unit `browserMcp.test.ts` (multi-part errors, deferred notes the page made up, resource-backed lines,
  ids of unparsed lines, ports, symlinks in and out of the roots, refused deferred takeover, log redaction, share
  eligibility, a failed open closing only its tab, an owner change during the JavaScript prompt). The fake answers in
  VS Code 1.151's formats.

## #145 — Chat images: follow-ups from the #59 review ✅

Branch: `fix/145-image-followups`. Decisions (user, 2026-12-16) recorded in #145.

- **Opening an image (security):** inline images used to be written to a fixed `<tmpdir>/sunbeam-images/<hash>.<ext>`
  with `writeFile`, which follows symlinks: on Linux another local user could pre-create the folder or plant
  symlinks. `openImage` now goes through `writeChatImage` (`src/chat/fileCards.ts`), which uses `writeEmbedded` from
  #187: an owner-only `mkdtemp` folder per window, removed on shutdown. Review: `writeEmbedded` now writes to an
  exclusive (`wx`) temp name and renames it into place, so opening the same content twice at once never shows a
  half-written file (before, the second `EEXIST` returned the path mid-write; this also covers #187 file actions).
- **Paste with text and an image (decision: option b):** a clipboard with non-empty `text/plain` pastes the text
  only (`clipboardHasText`). `text/html` alone does not count (review): the composer's textarea cannot insert it,
  and a browser's Copy Image puts the image with HTML only, so that paste still attaches the image.
  `Shift+Cmd+V` (macOS) / `Shift+Ctrl+V` attaches the clipboard's images instead (`isImagePasteKey`).
- **The shortcut:** verified in VS Code 1.151's webview host (`pre/index.html`): on Electron it cancels every
  Ctrl/Cmd(+Shift)+V keydown and dispatches a paste only for keys bound to Paste, so the shortcut fires no `paste`
  event by itself. The composer sets a one-shot flag and runs `document.execCommand('paste')`, as the host does for
  ordinary pastes; the `paste` handler then attaches `clipboardData.files` whatever text comes with them (a file
  copied in Finder arrives as a file, which the async Clipboard API does not expose). With no image file there, or
  when no `paste` event comes, it falls back to `navigator.clipboard.read()` for bitmaps (the webview iframe is
  granted `clipboard-read`); with nothing found it shows "The clipboard holds no image." Review: a held key pastes
  once (`e.repeat`), the keydown does not bubble on to VS Code's own shortcuts, and an agent without image support
  shows "This agent does not accept images." without reading the clipboard. Test-mode `testKey` now sets only the
  platform's modifier (Cmd on macOS, Ctrl elsewhere), like a real keyboard.
- **Image-only prompt to an agent without image support:** `prompt` and `steer` send nothing when the text is empty
  and every attachment was a skipped image (`nothingToSend`); the "not sent" notice says why, and `prompt` returns
  stop reason `cancelled` without starting a turn. Decision (user, review): the prompt is not handed back to the
  composer; its images could not be put back for this agent anyway, which only added a second notice.
- **Tests:** unit `fileCards.test.ts` (private folder, owner-only, same image reused, invalid input refused,
  concurrent writes complete with no temp files left), `images.test.ts` (text detection incl. HTML-only and blank
  text, shortcut per platform), `sessionService.test.ts` (prompt and steer send nothing, one notice each, no draft);
  integration `chatImages.test.ts` (text + image paste attaches nothing, HTML-only + image attaches; the shortcut on
  an agent without image support shows the notice). `testPaste` takes clipboard data by MIME type.
- **Not verified by eye:** `Shift+Cmd/Ctrl+V` with a real clipboard in a VS Code window (a screenshot, a file
  copied in Finder): tests cannot put data on the system clipboard, so whether `execCommand('paste')` fires from the
  composer and whether Electron grants `clipboard-read` without a prompt needs a manual check.

## #71 — Browser access for agents through VS Code's integrated browser ✅

Branch: `feat/71-browser`. Decision and requirements (user, 2026-12-16) recorded in #71: Option B, VS Code's own
integrated browser through the built-in MCP server; the Playwright fallback is #261.

- **Tools** (`src/mcp/browser/`): a `browser` group on the built-in `sunbeam` server with VS Code's tool names and
  inputs but Sunbeam's own schemas (`browserTools.ts`), passed to VS Code through `VscodeBrowser` (`vscode.lm.invokeTool`;
  text and image parts back as MCP text and image content). Attached only when `sunbeam.mcp.browser` is on, the
  workspace is trusted and every VS Code tool is listed (checked at each setup and MCP request; a change is logged once).
- **Pages** (`BrowserPages`, one registry for the window): a session acts only on pages it opened or the user shared
  with it; another session's page id is a tool error. `open_browser_page` always passes `forceNew: true` and requires
  a URL, so VS Code never reuses another session's page or asks the user to share one. `list_browser_pages` returns
  only the session's pages and forgets the ones VS Code no longer lists (tab closed). When the session's agent process
  ends, the pages it opened close (Playwright `page.close()` through `run_playwright_code`; VS Code then reports the
  page as gone); shared pages stay open. Delegates whose process stops between turns (`delegation.lifetime: turn`) and
  temporary sessions therefore lose their pages at the end of each turn; the next turn opens them again.
- **Prompts** (`Prompter.choose`, modal): open and navigate (URL, back, forward) ask unless the host is allowed for
  the session or in `sunbeam.browser.allowedHosts` (an entry without a port matches any port; Always Allow adds
  `host:port`), or all sites are allowed (Allow All Sites for This Session, or `*` from Always Allow All Sites;
  #269). Reload and navigation caused by clicks are not checked (user decision). `run_playwright_code` shows
  all of the code with a warning that page code can reach beyond the page; longer code (over 3,000 characters) is a
  tool error, and so is code naming `context`, `browser`, `goto`, `goBack`, `goForward`, `newPage`, `opener`,
  `waitForEvent` or `expose*`, or using `eval`, `Function(` or string property names (a speed bump, not a sandbox:
  Playwright's `page` reaches every page of the integrated browser). A `deferredResultId` continuation does not ask
  again, but only ids the session's own run returned for that page are accepted. Cancel denies.
- **Paths:** only http, https and `file:` URLs, files only inside the session's roots (symlinks resolved);
  `handle_dialog` uploads only from the roots. In a remote window (`vscode.env.remoteName` set) `file:` URLs and
  uploads are refused: Sunbeam checks the roots on the remote machine, the browser opens files on the local one.
- **Session end:** the host marks the binding ended when the agent disconnects; a call still waiting then gets a
  tool error, a page that finishes opening is closed, and a session or Always grant answered after the end is not
  kept. Pages agents opened are also closed when the extension deactivates (window reload or close; best effort).
- **VS Code's answers:** its browser tools report failures as ordinary results (the error flag does not reach
  extensions), so a single text part starting with one of its known error texts (`Code execution failed:`, `No browser
  page found`, …) becomes a tool error; a page is forgotten only when the error names the page the call was about.
  Calls race their timeout: VS Code does not always end a cancelled call, so Sunbeam stops waiting, and a page that
  opens after its call timed out is closed. `list_browser_pages` reads lines from the end (titles and URLs may hold
  parentheses) and forgets pages only when the answer parsed or says there are none.
- **Chat:** each screenshot is also shown in the transcript as an inline image card with a preview (`addSentFiles`
  with an ACP `image` block, #187); no file is written. `@browser` screenshots go through the webview's image
  preparation and the host's size and type checks, like dropped images. "Always Allow" host writes run one at a time.
- **User side** (`browserCommands.ts`): `@browser` is the first entry of the composer's `@` QuickPick when the tools
  work; it attaches the page's screenshot and a text block with title, URL and console errors (Playwright
  `page.consoleMessages()`, newest 20 errors; VS Code's own "Recent events" are reported once and then dropped, so
  they are not used). **Sunbeam: Share Browser Page with Session** gives one of the pages VS Code shares with agents
  to a session (QuickPick of pages, then of connected sessions).
- **Deviations found while building:**
  - VS Code opens a second browser page as a **preview tab**, and the next opened editor replaces it, closing the
    page under the session. Sunbeam pins every agent-opened page by opening `vscode-browser:/<pageId>` again with
    `preview: false, preserveFocus: true`; the page becomes the visible tab of its group, the keyboard focus stays.
  - `open_browser_page` without a URL (VS Code's share picker) works only from a Copilot chat request; from an
    extension it answers at once that the user declined. So the share command lists the pages the user already
    shared with VS Code's **Share with Agent** toolbar button (there is no command for it).
  - `open_browser_page` sometimes never answered (2 of about 12 probe runs, both while the new window was in the
    background); opens now give up after 60 s with an error asking to bring the window to the front. Other calls have a
    120 s limit.
- **Tests:** unit `browserMcp.test.ts` (parsing, host matching, URL checks, ownership, every prompt choice, deferred
  code runs, uploads, host attachment rules, `@browser` text); integration `mcpBrowser.test.ts` against VS Code's real
  integrated browser via the mock agent (`callSunbeamToolFromPrompt`; image results are echoed as `[image <mime>
  <bytes>]`): open/read/screenshot/click/code with prompts, deny, cross-session refusal, Always Allow, `@browser`,
  share, pages closing with the session, the setting off. The suite skips itself when VS Code has no browser tools.
- **Not checked:** remote windows (SSH, WSL, containers; only the `file:`/upload refusal is unit-tested), VS Code's
  agent network filter settings, and how real agents (Claude Agent, Codex, Antigravity) present the image results;
  see #9 for the manual run.
- **Review (2026-12-16):** a three-reviewer committee (Claude Agent, Antigravity, Codex) found 16 issues; all are
  fixed as described above. #262 (screenshot file cleanup) is moot because screenshots are no longer files.

## #133 — Prompt Library: small follow-ups from the #131 review ✅

Branch: `fix/133-prompt-library-followups`. Requirements recorded in #133.

- **IME:** Enter (and Cmd/Ctrl+S) in the editor's Name or Description field is ignored while `isComposing`, as in
  the chat composer. Test seam `testKey` dispatches a synthetic `keydown` with `isComposing`.
- **Hidden user prompt (user decision: allow after a confirmation):** saving a user-level prompt whose name
  matches an active repository prompt (case-insensitively) asks in a modal (`Prompter.confirm`); cancelling keeps
  the editor open and saves nothing. Asked only for a new clash (a new prompt or a rename), not when re-saving a
  prompt that already had the name; ignored repository prompts do not count (`repositoryReplacement` in
  `libraryModel.ts`). A second Save while asking is ignored; closing the editor while asking saves nothing.
- **Folder removal:** a second watcher on `{.sunbeam,.sunbeam/prompts}` (create/delete) reloads the library when
  the whole folder goes or comes back.
- **Tests:** unit `repositoryReplacement`; integration: composing Enter does not save, plain Enter does; the
  confirmation (declined, accepted, not asked on re-save); `fs.rm` of `.sunbeam/prompts` brings the built-in back.
  Both integration tests were checked to fail without their fix.
- **Review Branch Committee findings (Claude, Antigravity, Codex):** the folder watcher also reloads on change events
  (a quick delete and re-create can arrive as one); Save ignores a second Save while it asks or writes, checks the
  name again after the confirmation, and clears the earlier error line; renaming a required built-in to a repository
  prompt's name in an untrusted workspace asks nothing (the repository prompt is the one ignored there;
  `EffectiveLibrary.trusted`); both integration tests clean up in `finally`. Test seam: `ScriptedPrompter.confirmWith`.

## #243 — `send_file`: safe inline preview for HTML files ✅

Branch: `feat/243-html-preview`. Decisions (user, recorded in #243 on 2026-12-15): a sanitized static render (not a
sandboxed iframe, not card only); relative local images inlined when inside the roots and within the limit, counted
against the preview budget; capped like Markdown with "Show more". SVG previews and clickable links were not chosen:
SVG keeps only the card and links are inert text.

- **Host (`src/chat/fileCards.ts`):** `previewKind` returns `html` for `.html`/`.htm` and `text/html` (secret names
  still win); the text is read, cut and budgeted like a text preview. `htmlImageSources` finds `<img src>` values
  that are relative (no scheme, not `/` or `//`), decoding character references as the browser does;
  `localHtmlImages` resolves them next to the HTML file (query and fragment dropped, percent-decoded), keeps image
  types inside the roots within the limit, and maps `src` → thumbnail key (`FileCardView.htmlImages`), taking each
  image's base64 size from the preview budget; at most 16 (`HTML_PREVIEW_MAX_IMAGES`). `chatImageKeys` sends their
  data with the card's. Embedded HTML is previewed without images.
- **Webview (`src/chat/webview/htmlPreview.ts`, `render.ts`, `chat.css`):** DOMPurify with `WHOLE_DOCUMENT` and
  `RETURN_DOM` gives an inert document; `<style>` text is collected, URL and `style` attributes are removed there,
  then the body is imported into a shadow root and `<img>` gets the `data:` URI of its mapped image (else
  `data-missing`). Styles go through the CSSOM (`adoptedStyleSheets`, `style.cssText`), which the CSP allows, unlike
  inline `<style>`/`style=`; URL-valued declarations other than `data:` and `@font-face` rules are dropped after
  parsing (the CSSOM serializes CSS escapes away). The host element has `contain: paint`, so fixed or absolutely
  positioned page content stays inside the preview.
- **Implementation choices:** the preview is painted light (white, black text) unless the page sets its own colors,
  as a browser shows an unstyled page; `html`/`:root` selectors map to a `.html-doc` wrapper and `body` to the
  `.html-body` one. The chat CSP is unchanged. The cap uses the Markdown heuristic (20 lines or
  2,000 characters of source), not the rendered height. Parsing into the inert document reports inline-style CSP
  violations as the Markdown/Mermaid path already does (nothing there is applied).
- **Security review fixes (subagent review before the PR):** page rules aimed at the shadow host (`:host`,
  `::slotted`, `::part`) are dropped and the clipping (`position: relative; overflow: hidden; contain: paint`) is set
  on `.html-preview` from the chat's CSS: before, `html { contain: none !important; position: fixed !important }`
  overrode the host (inner `!important` beats outer rules), confirmed in the webview. URL filtering no longer parses
  `url(…)` lists with a regex: a value with `url(`, `image(`, `image-set(` or `src(` is kept only when it is exactly
  one quoted `data:` URL; custom properties with a backslash or `url`/`image`/`src` are dropped (their text is kept
  as written and `var()` could make a URL of it); every rule with declarations is filtered, including CSS nesting's
  nested declarations and keyframes. SVG attributes with a non-local `url(…)` are removed. The image map is looked
  up with `Object.hasOwn`. The chat's CSP blocked every load the reviewer built, so the URL issues were defense in
  depth only.
- **Branch review fixes:** `@scope` rules are dropped at any depth: `@scope (:host)` and a prelude-less `@scope` in
  a shadow root match the host with `:scope`, so their `!important` declarations undid the clipping again (confirmed
  in headless Chrome and by the integration test with the fix disabled). The host's image scan skips comments and
  the content of `<template>`, `<script>`, `<noscript>`, `<style>`, `<textarea>` and `<title>`, so hidden `<img>`
  tags no longer take budget or the 16-image cap. SVG and other attributes are kept only when every `url(` in them
  is a local `#` reference; a value with a backslash and a parenthesis (a possible CSS escape) is dropped unless it
  is `alt`, `title` or `aria-*`. A reported trim mismatch between host and webview `src` keys was not real:
  DOMPurify trims attribute values, so the host's trimmed keys already matched; the webview now trims too, so
  the match no longer depends on DOMPurify's behavior, and the test covers a padded `src`.
- **Review committee fixes (Claude, Codex and Antigravity reviewers):**
  - Image reads are bounded. An image takes one of the 16 places while its size is unknown, or once its base64
    size fits the budget, which is taken before its thumbnail is read. At most 64 paths are looked at per preview
    (`HTML_PREVIEW_MAX_LOOKUPS`), missing ones included. Before, a cold cache read every image of the page, and over
    2,000 references cleared the stat cache on every render, which rendered again, endlessly.
  - An image that does not fit takes nothing (`PreviewBudget.tryTake`, not sticky), so one large screenshot no
    longer hides later previews in the item or older ones in the chat.
  - The host's `<img>` scan reads tags whole (quoted values may hold `>`, `<!--` or `src=`), takes the first `src`
    as the browser does, and hidden elements need a real tag end, so `<style-guide>` hides nothing.
  - The page sheet keeps an allowlist of rule types: style, grouping but `@scope`, `@layer` statements, keyframes
    and nested declarations. `@property` and any other rule go. The `@property` attack (an `initial-value` URL used
    through `var()`) loaded nothing in this Chrome even with the filter off; a typed `syntax: "<image>"` cannot get
    through anyway, because DOMPurify drops a `<style>` whose text holds `<`. So this one is defense in depth.
  - A shorthand with `var()` is not split by the CSSOM (its longhands read as empty), so `background: var(--a)
    url(…)` got past the URL filter. When a block still has a URL or image function after filtering, its empty-valued
    longhands go too. Confirmed: the integration test fails with this off.
  - SVG and other attributes with `image-set(`, `image(` or `src(` go, like a non-local `url(`; `alt`, `title` and
    `aria-*` are exempt first.
  - `<style>` elements with a non-CSS `type`, or a `media` that does not match the screen (`matchMedia`), do not
    apply. `.html-doc` is `display: flow-root`, so the body's margin no longer leaves unpainted strips.
  - Prompt suggestions (#88 code, in this branch's diff): at most the agent's first 6 (`PROMPT_SUGGESTIONS_MAX`),
    in rows at most 25vh high that scroll.
- **Tests:** unit (`test/unit/fileCards.test.ts`: preview kinds, `<img>` source extraction, the image map inside and
  outside the roots, over the limit, the budget and the cap, embedded HTML); integration
  (`test/integration/chatFiles.test.ts`: a page with scripts, handlers, remote CSS/images/fonts, a form, an iframe,
  `<meta refresh>`, fixed positioning, host-aimed `!important` rules and the reviewer's URL bypasses previews with its
  text, its `body` color, its local image, the host's clipping intact, no URL or script left and no blocked load; the
  clipping check was confirmed to fail with the host-rule filter disabled).
- **Not done:** a manual F5 look at real-world pages in light and dark themes.

## #246 — VSIX missing `dist/presetManager.css` ✅

Branch: `fix/package-preset-css`. Installed builds showed Manage Presets (#237, #240) without any styles:
`.vscodeignore` is an allowlist and never listed `dist/presetManager.css`. `scripts/package-check.mjs` allowlisted it
but only rejected extra files. Now the file is packaged, and the check fails for any built `dist/*.js` or
`dist/*.css` that the VSIX leaves out (checked by removing the line: it names the file). `dist/presetManager.js` got
a 128 KB size budget. Tests run from `dist/` in the repository, so they never saw the gap.

## #240 — Manage Presets: master-detail redesign ✅

Branch: `manage-presets-redesign`. The #237 panel was a long page of rows with inline forms; it is now a list beside an
editor, following an approved mock-up. Decisions by the user on 2026-12-15, recorded on #240: switching away from
unsaved changes asks Save / Discard / Cancel; Start Session opens New Session filled in (never starts a session
directly); drag and drop to reorder presets is in scope (keyboard navigation beyond Tab and Duplicate are not);
narrow panels show the list or the editor with a Back button. The default preset only fills in New Session; Sunbeam
starting sessions with it is future work.

- **Host:** `PresetManager` sends rows in `startPresets` order with a `subtitle` (`presetSubtitle` in
  `presetsPresentation.ts`, replacing `groupByModel`) and `movable`, the pickers' `choices`, `defaultRef`, `reviews`,
  each harness's `harnessDefaultLabel`, and stale notes with a `clear` action. New messages: `move`
  (`withUserPresetMoved` in `presetSettings.ts`), `startSession` (`SessionsPanel.newSessionWithPreset`;
  `FormPrefill.folder` is now optional), `leave` (the Save / Discard / Cancel modal through the `Prompter`), and
  `saved` carries the id. `fields` replies list the config ids the preset sets (`setByPreset`).
- **Webview:** rewritten (`presetManager.ts`, own `presetManager.css`; no longer uses `harnessManager.css`). The editor
  keeps its DOM across state updates and is rebuilt only for another selection or when the preset changed and has no
  unsaved changes. Save sends the version the editor was built from (a newer one from the state would have let a save
  overwrite a change made elsewhere; caught by the integration test).
- **Own decisions:** only user presets that are not copies of built-in ones can be dragged, and only within their
  harness (New Session lists built-in presets first, then the user's own in their order). Designation checkboxes apply
  at once and are not part of Save. Delete is an icon button in the editor header instead of an overflow menu
  (Duplicate is out of scope, so the menu would hold one item). The harness's "harness defaults only" choice moved from
  a list row to the pickers ("Harness defaults" in the default, review and harness-default dropdowns). A conflict
  refusal now says to use Revert.
- **Review fixes:** a drop on the lower half of the row right above a preset no longer swaps them (`moveTarget` in
  `src/chat/webview/presetOrder.ts` works on the harness's full order and returns null for "stays where it is"); no
  dragging while a filter is active; Start Session asks before replacing an open New Session form, and is off for a
  disabled harness; designations of a disabled harness are refused by the host (`checkedRef(…, true)`) and their
  checkboxes can only clear; a new preset stays selected when a state sent before its save arrives
  (`awaitingSaved`); unsaved changes are reported to the host as a draft (`draft` / `restoreDraft`) and restored
  when the panel opens again in the same window (a webview cannot veto closing); each harness is a `group` with a
  `listbox` of only its presets.
- **Third review round:** the editor is a `fieldset` disabled while a save is in flight (no edit the save would
  drop); drafts are sent on every change, not debounced (a panel closed right after typing, Save or Revert leaves the
  host up to date); Start Session checks the effective registry (a workspace list that lacks the preset is refused,
  one that differs is confirmed); a preset deleted elsewhere with unsaved changes becomes a new preset in the editor
  (Save or Discard), a removed harness keeps the editor to discard, and a restored draft of a deleted preset comes
  back as a new one. The host tells the panel when the user confirmed a Delete (`deleting`), so only that removal
  drops the edits. The banners and designations scroll in a box of at most 40% of the height; the new preset's row
  opens its editor again (narrow layout).
- **Tests:** unit `managePresets.test.ts` (subtitle, reorder, drop position); integration `presetManager.test.ts`
  (13 tests: list, filter, add, edit, unsaved-changes prompt, drag and drop, designations from the editor and the top
  pickers, Start Session and its replace confirmation, the workspace harness list, disabled harness, restored and
  immediate drafts, delete, conflicts and review fixes, a preset deleted elsewhere).
- **Not done:** the manual F5 check in the Extension Development Host (also outstanding for #237); the narrow layout is
  checked only in a headless browser screenshot.

## #241 — `send_file`: image previews and content inline in the chat ✅

Branch: `feat/241-send-file-previews`. Decisions (user, recorded in #241 on 2026-12-15): `send_file` cards only (not
`resource_link` / `resource` blocks in messages and tool calls); a fixed maximum height, no setting; several files
stacked; expanded and capped by default, "Show more" not kept across a reload; text previews show ~20 lines; PDF and
HTML are follow-ups #242 and #243.

- **Host (`src/chat/fileCards.ts`):** `FileCardContext.preview` (set by `chatPresentation` for `files` items only).
  `previewKind` picks `image`, `markdown` or `text` (code extensions, `.txt`/`.log`/`.csv`/…, `text/*`, JSON). For
  text, `FileFacts.text` reads the file like a thumbnail: only after a stat, inside the roots with symlinks resolved
  (`isAllowedPath`), within the inline limit; cached by path, mtime, limit and roots (16 entries, the ones rendered in
  the last 10 s are kept). On a `send_file` card a text file over the limit is flagged "Too large to show" (#211
  extended to what such a card shows inline).
- **Webview (`render.ts`, `chat.css`):** `filePreview` renders Markdown or highlighted code with a Show more toggle
  kept in `ctx.open`; images get `file-preview-image` (max 400 px high). The rendered-state test hook reports
  `preview`, `previewText` and `previewMore` per card.
- **Implementation choices:** the host reads at most 256 KB of a text file (`PREVIEW_TEXT_MAX_BYTES`), not the whole
  inline limit (5 MB), because chat items are stringified on every render; a longer file says "Only the start of the
  file is shown". Binary text files (a NUL byte) and a leading BOM are dropped. HTML and SVG were not previewed even as
  source (HTML is now #243). Images are not scaled up past their size. Markdown is capped by a line or length
  heuristic (20 lines or 2,000 characters), not by measuring the rendered height.
- **Review fixes:** preview text is budgeted before it is read (`PreviewBudget`): one `send_file` item carries at
  most 512 KB (`PREVIEW_ITEM_MAX_CHARS`) and one chat at most 1 MB (`PREVIEW_CHAT_MAX_CHARS`), newest items first,
  by file size; cards past that get `previewOmitted` and a "Not previewed" note and are never read, since chat items
  are serialized on every update. Collapsed text previews are also cut at 4,000 characters, so a one-line minified
  file gets Show more. Secret-bearing files (`.env`, `*.env`, `.envrc`, `.npmrc`, `.pypirc`, `.netrc`, `.pgpass`,
  `credentials*`, `id_rsa`-style keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`) are never
  previewed, by the card's name and by the name a symlink resolves to; the resolved path is the one opened. The text
  cache key includes the size (a file replaced with its modification time kept is read again) and the cache is
  bounded: above 16 entries those not rendered in 10 s go, above 8 MB of text any go, and one evicted while in use
  is not re-rendered when read again (no re-render loop). Reads loop until the buffer is full or the file ends. A
  file that grew after its stat is read only up to the stat size and marked truncated. A truncated preview's copy
  button is titled "Copy shown text (the start of the file)". The new unit tests use platform paths.
- **Tests:** unit (`test/unit/fileCards.test.ts`: types, outside/over the limit/missing/unknown read nothing, scope to
  `send_file`, the cache on real files with truncation, binary and a symlink out of the roots); integration
  (`test/integration/chatFiles.test.ts`: a mock agent's `send_file` with a PNG, a Markdown and a TypeScript file shows
  all three previews without a click, and Show more shows the rest).

## #237 — Manage Presets: edit start presets, choose default and review presets ✅

Branch: `manage-presets`. Decisions by the user on 2026-12-15, recorded on #237: a webview editor tab (like Manage
Harnesses); both a global default (harness + preset) and a default preset per harness; review presets change Run
With… only (listed first, a single one used without asking), the Review button keeps reviewing in the session;
designations in new user settings (a map for the per-harness defaults); Save as Start Option stays; everything but
raw `_meta` is editable; settings are read-only until the harness probe has a result.

- **Pure logic:** `src/harness/presetDesignations.ts` (parse the three settings, `initialChoice`,
  `harnessDefaultPreset`, `reviewTargets`, `afterPresetRemoved`, the `with…` updates), `withoutUserPreset` in
  `presetSettings.ts`, `groupByModel` in `src/views/presetsPresentation.ts`. Reading and writing the settings:
  `src/harness/designationStore.ts`.
- **Panel:** `src/views/PresetManager.ts`, webview `src/chat/webview/presetManager.ts` (+ protocol, CSS; reuses
  `harnessManager.css`), bundle `dist/presetManager.js`. Settings fields come from `settingsFields` (#212), requested
  from the host as the model changes. Saves and deletes re-read the user list inside `serializedSettingsWrite`.
  `presetSecrets` moved from `configTools.ts` to `configSecrets.ts` so the panel and `set_start_preset` share it.
- **Using them:** `NewSessionFormModel.init` (the default's harness and preset, else the most recent harness with its
  default preset; a prefill keeps its own preset) and `change('harness')` (its default preset);
  `TemporaryRuns.pickTarget(…, { review: true })` with `runTargetItems(…, preferred)`.
- **Own decisions:**
  - Settings are `scope: application`, so a workspace cannot override them and the user's values are the only ones.
  - Presets without a model are grouped under "Agent's default model", first. Without a probe the `model` config id
    is used for grouping (the raw value as the label).
  - Saved config options follow New Session's start rule (values that differ from the agent's own, plus those the
    preset set), minus values equal to the harness defaults it did not set; nothing else is pinned, so editing a
    name does not freeze the agent's current defaults into the preset. Save as Start Option still pins (#222).
  - A harness without a user entry (custom or registry harness defined only in workspace settings) is read-only, as
    in Save as Start Option; built-ins get an entry. Writing while a workspace list shadows the user list is allowed,
    with the Manage Harnesses banner.
  - The global default's preset missing → that harness's default preset → harness defaults; its harness missing or
    disabled → no default (most recent harness). Stale designations are shown as warnings in the panel and left in
    the settings (the harness may come back); deleting a preset in the panel clears its designations.
  - Disabled harnesses are listed (dimmed) so their presets can still be edited, but cannot load settings.
  - No built-in presets exist today; one would show **Customize** (saves a user copy with its id) and no Delete.
- **Review fixes (PR #238):** an edit keeps the preset's own Remote Control command (`/remote-control laptop`, its
  re-run choice) and adds a bare one only when it had none; Save sends a setting whose fields reply has not come back
  yet; the defaults row's harness-default mark comes from the host, so a stale `harnessDefaultPresets` entry can be
  cleared; Delete refuses when the preset changed while the confirmation was open; a fields request without a probe
  result is answered with a note (the config options are kept).
- **Second review round:** startup commands are multi-line text fields (multi-line prompts keep their line breaks);
  the Remote Control command is listed in its place (locked to the checkbox), so a save keeps the order; Save sends
  the row's `version` (the user entry as JSON) and the host refuses when the preset changed since the form opened;
  Save is disabled until the host answers; a starred "Harness defaults only" row opens New Session with the
  defaults, not the harness's default preset; a `preset` given but not a non-blank string makes a designation
  invalid (warned, skipped).
- **Tests:** unit `managePresets.test.ts` (grouping, remove, designations and fallbacks), `newSessionForm.test.ts`
  (the default and harness default presets selected on open, fallbacks, prefill), `temporarySessions.test.ts`
  (review presets first); integration `presetManager.test.ts` (menu entry, add with probed settings, edit keeping
  `_meta` and unknown keys, secret refusal, designations in the settings, New Session and Run With…, delete with
  confirmation clearing the designations).

## #236 — Delegate sessions archive with their caller ✅

Branch: `fix/236-delegate-archive`. Found as a stuck "Review #182 worktree changes" row: a delegate whose caller had
been archived showed at the root (its caller's row was hidden), and delegate rows had no Archive or Delete, so it
could not be removed. Decisions (user, recorded on #236):

- **Cascade** (`DelegateSessions.onRecord`, on `SessionStore.onDidChangeRecord`): a caller going from unarchived to
  archived archives its unarchived delegates with `delegate.archivedWithCaller: true` (record only; the caller is
  closed, so `checkCallers` ends their processes as before). Unarchiving the caller restores only those. It watches
  the record rather than `SessionService.setArchived`, so the panel, the `archive_session` tool, "new session from
  this one" and Archive All Idle are all covered.
- **The user's own choice wins:** a delegate unarchived while its caller stays archived gets
  `archivedWithCaller: false` (a window load leaves it shown); one archived on its own stays archived when the caller
  comes back.
- **Load** (`DelegateSessions.restored()`, called after `SessionService.restore()`): delegates of archived callers
  without a mark are archived (this also fixes rows already stuck), and from then on a delegate whose caller is
  missing is forgotten. Before, only a caller seen in the same window lifetime took its delegates along
  (`seenCallers`, kept for the restore itself, where a delegate can arrive before its caller).
- **Panel:** `delegateContextValue` adds `archived`/`unarchived` and `deletable`; menus for Archive, Unarchive and
  Delete on delegate rows. An archived delegate shows under its caller only with the archived toggle on. No Rename.
- **MCP tools:** unchanged; `list_sessions` and `archive_session` still exclude delegates.
- Tests: `delegateSessions.test.ts` (row tokens; cascade and restore; the user's unarchive kept across a load;
  archive and forget on load).
- Review fixes:
  - **Worktree owners are kept:** a delegate whose caller is gone but which owns a worktree Sunbeam created
    (`createdWorktree`) is closed and archived instead of forgotten, in the window and on load. `forget` would drop
    the only proof of ownership, and Worktree Cleanup lists only recorded owners. Once its worktree is cleaned up
    (`createdWorktree` cleared), it is forgotten like any orphan.
  - **Archiving ends the turn:** a delegate that becomes archived while its turn runs (also while it still
    reconnects, not connected yet) has the turn ended as cancelled (`DelegateSessions.onRecord` → `end`), so it
    cannot run on out of sight. The panel's Archive also asks for confirmation when the delegate's turn is
    `running`, not only when the session reports running.
  - Tests: unit (orphan worktree owner archived, then forgotten after cleanup; archive while reconnecting cancels the
    turn before its prompt) and integration (`delegateSessions.test.ts`: an archived delegate shows under its caller
    only with the archived toggle on).
- Second review:
  - **`continue` refuses an archived delegate** (`DelegateSessions.continue` throws, so the tool answers with an
    error): the user archived it, and a resumed turn would run hidden. The caller can start a new delegate instead.
  - **A kept orphan can be unarchived:** unarchiving a delegate whose caller is gone (like one whose caller is
    archived) sets `archivedWithCaller: false`, and the caller checks no longer archive it again.
  - Tests: unit (`continue` on an archived delegate resumes nothing; an unarchived worktree owner stays shown through
    caller checks and a load).
- Third review:
  - **Delete Session with Remove Worktree** (all sessions, now reachable from delegate rows): accepting the removal
    closed the connection first, so `SessionService.delete` then failed and the session stayed while its worktree was
    gone. `WorktreeCleanup.deleteSession` asks first, lets the agent delete the session, then removes the worktree
    from the record kept from before (a failed delete leaves the worktree alone). Spec 07 §2 updated.
  - **Late launch:** a delegate whose `session/new` finishes after its caller was archived (so the cascade could not
    see it) is archived with `archivedWithCaller: true` and closed; `start` rejects with "was archived". A caller
    archived without having been connected is now caught too.
  - **Fresh start (#152):** `startFresh` copies group, archive state, titles and the delegate info from the record
    as it is after the new session was created, not from before, so archiving during the reconnect is kept.
  - Tests: unit (caller archived during launch; archive during a fresh start) and integration (`phase7.test.ts`:
    Delete Session with Remove Worktree deletes the session and removes the worktree).

## #170 — Flaky Git integration test: upstream commit from stale Git extension state ✅

Branch: `fix/170-upstream-from-git`. Follow-up to #109: after `git push` the test still saw the tracked `x.txt`. The
merge-base itself was computed by git, but its cache key took the upstream commit and ahead/behind from the Git
extension's `HEAD.upstream`. That state is refreshed only while the window has focus, and a push changes neither HEAD
nor index, so nothing dropped the cached pre-push merge-base. Both parts of the fix (user decision):

- The upstream name and commit come from git (`git rev-parse @{upstream} --abbrev-ref @{upstream}`, parsed by
  `parseUpstream` in `src/git/mergeBase.ts`) and key the merge-base cache. Read only while the session works directly
  on its base branch, the one case where the upstream is used (`resolveMergeBase` step 1); other sessions start no
  extra git process and leave the upstream out of the key. Exit code 128 (no upstream, a gone upstream, a detached
  HEAD) → no upstream, as before (the merge-base falls back to HEAD). Any other failure (timeout, git not starting)
  falls back to the Git extension's state, which is also used when git cannot run.
- Every opened repository also watches `refs/{heads,remotes}/**` (recursive below `refs/` only, so object writes
  are not reported) and `packed-refs` (non-recursive) in its common git dir (`commondir` of a linked worktree, via
  `commonDirOf`). A change fires `GitService.onDidChangeRefs` with the repository root, drops the repository's
  cached merge-bases and sends branch/change events to its sessions directly, so open views refresh after a push or
  fetch in a background window. `refs/heads` is included so a local upstream (user decision) is covered; a commit in
  any worktree of the repository therefore causes one debounced refresh.

The integration test now checks the empty list right after the push, without polling. It then checks the ref
watcher through `onDidChangeRefs`, which only that watcher fires: once for the push, and once for a ref-only change
(`git update-ref` of the remote-tracking ref, after the push's events have settled).
The extra `git rev-parse` makes the `/review-commit` question open a little later, which exposed a race in the #223
review test (#229): it waited for "any commit question so far" (already true from its first half), so `cancel()`
could run before the second question existed. It now waits for a new question, as the later step already did.

- **Gate (2026-12-14):** the Git suite passed 10 consecutive runs alone (`MOCHA_GREP="Git integration"`, window in
  the background); the Code review suite passed 3 runs after the #229 fix; `npm run check:full` passed (736 unit, 220
  integration, packaging gate and VSIX smoke).
- **Review fixes (2026-12-14):** upstream read only on the base branch, narrower ref watchers, exit-128 handling,
  ref-only test via `onDidChangeRefs`. Afterwards the Git suite again passed 10 consecutive runs, the Code review
  suite 3 runs, and `npm run check:full` passed (736 unit, 220 integration, packaging gate and VSIX smoke).

## #209 — File cards: no automatic stat of agent-supplied paths ✅

Branch: `fix/209-no-auto-stat-outside`. Decision (user, recorded in #209 on 2026-12-14): files outside the session's
folders are checked only after the user acts on the card.

- **Network locations (`src/chat/fileCards.ts`):** `localPath` refuses `file:` URIs whose host is not empty or
  `localhost`, and paths starting with two slashes or backslashes (UNC, `\\?\…`, `\\.\…`, `//host/…`), also
  after `fileURLToPath`. Their cards are `link` cards (Copy URI only). An `image` block without data that names any
  file reference goes the same way, so a host-named image is a link, not an embedded placeholder.
- **Outside the folders:** `fileCard` asks `FileFacts.stat` only for paths inside the roots or ones the user acted on
  (`FileFacts.checked`). `FileFactsCache.markChecked` records the path (bounded like the stat cache) and re-renders;
  `ChatPanel` calls it through the new `FileActionHost.checked` once an action goes ahead.
- **Actions (`src/chat/fileActions.ts`):** a path outside the roots by its text alone asks the once-per-card
  question before `fs.stat`; the symlink check (`isAllowedPath`, which resolves the path) runs only for paths inside
  the roots. Save As of an outside file still does not ask, but marks the path checked.
- **Small decisions (Claude):**
  - "Acted on" is per path and window, not per card: another card for the same file shows its size once the user
    opened one.
  - Copy Path is not "acting on" the file: it touches nothing.
  - Paths inside the roots are stat-ed as before, also when a symlink there leads elsewhere; the agent can reach
    such a target itself, and opening re-checks with symlinks resolved.
  - Tool-call title links (#24) already filter candidates to the roots before checking; unchanged.
- **Review fixes (same PR):**
  - `localPath` normalizes absolute paths (and converted `file:` URIs), and that path is the card's: the roots check
    normalized, but the file system walked a raw `/net/host/../../repo/x` through the network mount first.
  - Tests build local paths and `file:` URIs per platform (`path.resolve`, `pathToFileURL`); the mock agent has a
    `${cwdUri}` variable (the folder as a `file:` URI), used by the `files-v1` scenario instead of
    `file://${cwd}`, which is not a valid URI on Windows.
- **Tests:** unit `fileCards.test.ts` (URI and path classification incl. UNC, `file://host`, `file:////host`,
  `\\?\UNC`, a host-named image; no stat outside until marked; the cache's `markChecked`). Integration
  `chatFiles.test.ts`: the `files-v1` scenario adds `file://files-host.invalid/share/remote.png` (a Copy-only link)
  and an outside `away.txt` that does not exist, shown without Missing until the user opens it.

## #211 — File cards: "Too large to show" only for inline content ✅

Branch: `fix/211-too-large-flag`. `fileCard` sets `tooLarge` only when the limit withholds something the card would
show: for a local file, an image (by MIME type or extension) inside the session's folders that is not missing; for
embedded content, image data, or text that is not an image. A 10 MB PDF, zip or non-image blob is no longer flagged.
Implementation choices: a large image outside the folders or missing is not flagged either (it would get no thumbnail
anyway, and its own flag says why); while the stat is pending, the block's declared size still decides. Unit test in
`test/unit/fileCards.test.ts`.

## #223 — Prompt Library: slash-command prompts and fallback ✅

Branch: `feature/223-slash-command-prompts`. Decisions (user, recorded in #223 on 2026-12-14): rename built-in ids
to the command names and match by id or name slug; the fallback setting on by default; a `{{parameters}}` variable
(not `{{input}}`, which marks a transform and would hide the prompt from `//`), appended when unused; the issue's
candidate list of new prompts, all optional.

- **Ids (`src/prompts/builtins.ts`):** `review-uncommitted` → `review` (Codex `/review`); the other review ids
  already matched. `RENAMED_BUILTIN_IDS` maps old ids: `parseUserLibrary` reads them as the new ones, and
  `storedUserLibrary` writes the old ones back, so extension state keeps `review-uncommitted`. Display names are
  unchanged, so the view, its search and the Review actions (`REVIEW_PROMPT_IDS`) behave as before.
- **New built-ins (optional):** `code-review`, `ultrareview`, `security-review` (review turns: `{{findings}}`),
  `simplify`, `verify`, `debug`, `init` (writes `AGENTS.md`; a `claude-agent` override writes `CLAUDE.md`), `recap`
  (`{{transcript}}`), `deep-research`, `grill-me`, `learn`. Checked against the probe data in #223 (Claude Agent
  0.117.1, codex-acp 2.14.1, agy 1.5.29); no new probes were run for this change.
- **Fallback (`src/prompts/slashFallback.ts`, pure):** `parseSlashCommand` (names of word characters, `.`, `:`, `-`,
  so paths and `//` are not commands), `commandSlug` / `nameSlug`, `fallbackPrompt` (skips advertised commands,
  ignoring case, and transforms; built-in id first, then a name slug: repository, user, built-in) and
  `withParameters`. `ChatPanel.submit` (composer Send and Steer, prompt editor Send) asks `slashFallback` in
  `extension.ts`, which reads `sunbeam.prompts.slashCommandFallback` and resolves the prompt with `PromptRunner`
  (`parameters` in `PromptUseContext`). A cancelled question (commit pick, file dialog) sends nothing and puts the
  command back into an empty composer. The fallback is logged at info level.
- **Small decisions (Claude):**
  - An empty `{{parameters}}` collapses the run of blank lines it leaves, so `//Debug` reads cleanly.
  - Only the chat panel path uses the fallback; MCP `continue` / delegation prompts and startup commands are sent as
    given (they target the agent, not the user's typing).
  - Until the agent's first `available_commands_update` arrives, no command counts as advertised, so a command typed
    in that window may get the library prompt even where the agent would run it.
  - Settings Sync with an older Sunbeam: the renamed built-in stays stored under its old id, which every version
    knows, so an older Sunbeam neither drops the edit nor deletes it everywhere when it writes the library.
- **Review fixes (same PR):**
  - The renamed built-in is stored under its old id (see Ids); before, a Settings Sync round trip through an older
    Sunbeam could delete the user's edit.
  - The user's own prompt with an optional built-in's name replaces that built-in, as a repository prompt does
    (`shadowedBy`, `builtinId`; "User (replaces a built-in)", "replaced by your prompt"), so users whose prompts
    predate the new built-ins (Debug, Init, …) can still save them and reach them with `/debug`. `nameError` lets
    the user's own prompts take an optional built-in's name, never a required one's.
  - `ChatPanel.submit` takes the attachments before the fallback, gives them back with the command when its question
    is cancelled, and starts sends in the order they were made (`sendOrder`; only the fallback and the start of the
    send are chained, not the turn). The prompt editor's Send without a chat tab uses the fallback too.
  - Empty `{{parameters}}`: `dropEmptyParameterLines` removes lines holding only the placeholder (with the blank
    lines after them) from the body before the other variables are filled in; values such as `{{selection}}` and
    `{{transcript}}` keep their blank lines.
  - A unit test checks that every `RENAMED_BUILTIN_IDS` target is a built-in.
  - Second round:
    - A cancelled question gives the command and its attachments back through `restoreInput` (above a draft typed
      meanwhile, images checked again) instead of `setInput(…, onlyIfEmpty)`, which dropped the command but kept the
      chips for an unrelated draft.
    - `/clear`, `/reset` and `/new` never fall back to a prompt of that name: Sunbeam starts a new session for them
      (#178).
    - One send chain per session in `ChatPanels` (`sendInOrder`), used by the chat tab and by sends without one, so
      a send from a tab opened while a fallback question is open still goes second.
    - `{{transcript}}` is quoted without the findings format (`withoutFindingsFormat`): a quoted review prompt made
      Recap's prompt look like a review (`isReviewPrompt`), with finding cards on its answer.
    - A prompt picked with `//` is sent as resolved (`submit(…, { fallback: false })`): one whose text starts with
      `/debug` is not replaced by another prompt.
- **Tests:** unit `slashFallback.test.ts` (parsing, slugs, id and name matching, priorities, advertised commands,
  transforms and deleted built-ins, parameters, the built-ins' presence in `//`, the id migration);
  `promptLibrary.test.ts` narrowed to the review and transform built-ins. Integration `review.test.ts`: against the
  Codex-like mock (advertises `review`, `review-branch`, `review-commit`) `/review` runs natively, `/grill-me …` and
  `/review-file …` send the library prompts with their parameters, and with the setting off `/learn …` is sent as
  typed; against a mock without commands, a message sent while `/review-commit` asks for the commit goes after it
  and the chip goes with the command, a cancelled question gives back the command and chip, and the prompt
  editor's Send without a chat tab uses the fallback.

## #139 — Temporary sessions: review follow-ups ✅

Branch: `fix/139-temporary-review-followups`. Decisions (user, recorded in #139 on 2026-12-14) for the five P3
findings from the #134 review:

- **Improve:** the webview locks the editor on the click ("Improve…"), and `PromptEditor.improve` keeps it locked
  through the prompt and target QuickPicks and the run, unlocking it in `finally` (or at once when it can't improve),
  so text typed after the input was taken can't be replaced; a cancelled pick runs nothing.
- **`extractResult`:** markers on their own lines win: the first line that is just `<result>` to the last line that is
  just `</result>`, so neither a preamble that mentions the tag nor a result that contains the markers breaks it.
  Without such lines, the first `<result>` to the last `</result>`.
- **Cap:** `TemporarySessions.prune` also runs after `restore` / `markInterrupted` at startup, and `pruneSoon` runs it
  2 s after `sunbeam.temporarySessions.keep` last changed (the Settings editor saves the number while it is typed,
  and forgetting can't be undone). Calls are chained, so overlapping ones don't forget a session twice; a failed
  prune is logged and doesn't stop later ones.
- **Palette commands:** Rename and Archive resolve their session through `SessionsPanel.userSession`, which refuses a
  temporary one with an information message (any argument source). Close on a temporary session cancels a running
  run (an ended one is already closed); Delete runs `sunbeam.temporary.delete` (its own confirmation).
- **Elapsed time:** `temporaryDescription` shows `running` instead of the duration while the run is in progress.
- **Small decisions (Claude):** the lock label while the pickers are open is "Improve…"; Cancel shows then too but has
  no run to cancel (Escape on the QuickPick does). `ScriptedPrompter.pickWith` may return a promise, so a test can
  look at the UI while a QuickPick is open.
- **Review fixes (same PR):** the debounced setting prune, line-anchored result markers, the prune chain's catch,
  the webview's own lock on the click, and Close / Delete routed to the temporary row's Cancel / Delete. Second round:
  - A prune while `pruneSoon` waits (e.g. a run that ends while the cap is being typed) is left to that pending
    prune, so it never reads a value the user only passed through.
  - The Markdown formatting buttons and Cmd+B / Cmd+I are disabled while Improve has the editor locked, because
    `runAction` dispatches changes that read-only doesn't stop. Preview and Dictate keep their own rules.
  - `keep` is untrusted (user JSON): `isValidTemporaryKeep` accepts only integers from 0 to 100. Any other value is
    logged and nothing is pruned. Before, a string became `NaN` in `temporaryToForget`, which forgot every closed
    session.
- **Tests:** unit `temporarySessions.test.ts` (nested markers, a preamble that mentions the tag, the running
  description, a lowered cap applied by overlapping prunes, a run ending while the cap settles, malformed caps, a
  failed prune followed by a working one); integration `temporarySessions.test.ts` (the editor is locked during the
  target pick, with the formatting buttons disabled, and unlocked after a cancel; palette Rename and Archive leave a
  temporary session alone, Close leaves an ended one, Delete asks the temporary row's question).

## #222 — Save as Start Option; Remote Control checkbox in New Session ✅

Branch: `feature/save-start-option`. Decisions by the user on 2026-12-14, recorded on #222: the button sits next to
Cancel / Create; it saves every shown setting pinned; the Remote Control checkbox is a normal form field driven by a
harness field (`remoteControlCommand`, built in only for Claude Agent) and replaces the built-in preset; updating
one of the user's own presets is offered first; the base preset's `_meta` and other commands are copied; the button
is disabled without probe data; no "save as harness default".

- **Start options (`src/harness/startOptions.ts`):** `resolveStartOptions(harness, presetId, remoteControl)` turns
  the harness's command on (added with re-run on reconnect, or the preset's own form such as `/remote-control laptop`
  marked to re-run) or off (every form removed). `LEGACY_REMOTE_CONTROL_PRESET`: a session whose `startPresetId` is
  `remote-control` and no such preset exists now keeps Remote Control (`recordRemoteControl` for the form prefill).
- **Harnesses:** `BuiltinHarness.remoteControlCommand` (Claude Agent: `/remote-control`) replaces the built-in
  preset. Own decision: `sunbeam.harnesses[].remoteControlCommand` may set one for any harness (`""` clears a
  built-in's), so Codex can get the checkbox from settings before #87 decides on a built-in, and integration tests
  can use the mock agent.
- **Session start (`SessionService`):** `startSession(…, { remoteControl })` keeps the choice on the record
  (`startRemoteControl`); `runStartup`, reconnect `_meta`, the #152 fresh start and the Reset / new-in-place path
  pass it on. Delegates and temporary runs leave it undefined (as the preset has it).
- **Form:** `remoteControl` field (checkbox; `true`/`false` on the wire), placed after the settings. The model keeps
  the user's tick, cleared when the harness or preset changes. `startOptionDraft()` builds the saved preset:
  `pinnedOptions` (every shown value, then entries for options the probe never saw), the base preset's `_meta`, and
  its commands with the checkbox applied (not added when the harness defaults run the command already).
- **Saving (`NewSessionForms.saveStartOption`, `src/harness/presetSettings.ts`):** `presetToRaw`, `withUserPreset`
  (replace by id or add; creates the entry; refuses duplicate entries or presets), `presetIdFromLabel`. The MCP
  configuration tools share `idIndexes`, `isRecord` and the id pattern. The form waits until the registry offers the
  saved preset (10 s), then chooses it. Own decisions: no confirmation beyond the replace question (the user started
  it); refused when the workspace sets its own `sunbeam.harnesses` list (the user list would not show here) or the
  harness lives only in workspace settings; a new name equal to an existing preset label (case-insensitive) replaces
  that preset after asking; an updated preset keeps its description.
- **Tests:** unit tests in `startOptions.test.ts` (checkbox over presets, legacy id, settings command, record and
  reconnect), `newSessionForm.test.ts` (checkbox, prefill, draft, disabled button, chosen after saving) and
  `presetSettings.test.ts`. Integration test in `test/integration/startOptions.test.ts`: save with Remote Control,
  update it (Remote Control off), and start a session from it.
- Not verified with the real Claude Agent (as for #28: #9).
- Review fixes (branch review):
  - Saving re-reads `sunbeam.harnesses` after the questions, inside the write queue the MCP configuration tools use
    (`serializedSettingsWrite`, moved to `presetSettings.ts`), and puts only this preset into the current list.
    Changes made meanwhile (Manage Harnesses, an agent, another window) are kept; when this very preset changed
    meanwhile, nothing is written. Workspace and workspace-folder harness lists are both refused.
  - A save that changes nothing writes nothing and says so (no wait for a registry change that never comes); a
    failed write is reported to the user.
  - The checkbox no longer moves or changes a command the preset already has; it only adds the command (at the end,
    re-run on reconnect) or removes it.
  - `startRemoteControl` from storage counts only as a boolean (`storedRemoteControl`); the legacy `remote-control`
    prefill applies only when no preset of that id exists, as at session start.
  - New ids are unique among the harness's presets (`-2`, `-3`, …); only the same name replaces a start option.
- Review fixes, second round:
  - After saving with the box cleared over harness defaults that run the command, the form keeps the cleared choice
    for the session it creates (`presetSaved`); the warning also shows when the start option was already saved.
  - A custom or registry harness whose User settings entry is gone (removed while the name was asked, or defined
    elsewhere) gets no new entry with only an id and presets: the save is refused. Built-ins may get a new entry.
  - The legacy `remote-control` fallback applies to Claude Agent sessions only, at start, on reconnect and in the
    prefill (`resolveStartOptions` takes the harness id; `recordRemoteControl` the record's).

## #213 — Harness probe checked with real agents ✅

Branch: `feature/213-real-agent-probe`. Decisions by the user on 2026-12-14, recorded on #213: an opt-in suite run
by `npm run test:real-agent`; agent settings files backed up before each run, compared and restored if changed; reset
the model before closing only if switching models has a lasting effect; leftover probe sessions worked around in code,
and the test removes only the ones it created (by session id). After the first run: delete Antigravity's leftover
conversation file, and fix the mode drift in #213.

- **Suite (`test/integration/realAgentProbe.test.ts`):** one test per built-in harness. It backs up the settings
  files (`~/.claude/settings.json`, `~/.codex/config.toml`, `~/.gemini/antigravity-acp/settings.json`,
  `~/.gemini/config/config.json`; restored and reported when changed), lists the sessions (`session/list`, own
  process) before and after, runs `HarnessProbes` with an instrumented connector (launch, `session/new`, every
  `set_config_option`, close; one launch only), and looks for new files naming the probe session in the agents'
  session folders. It prints the models and the effort / mode choices per model. One agent:
  `MOCHA_GREP="harness probe codex" SUNBEAM_REAL_AGENT=1 node scripts/run-integration.mjs` after `npm run build`.
- **Findings (2026-12-14):**

  | Agent | Models | Settings changed | In `session/list` | Files left | Probe, launch to close |
  | --- | --- | --- | --- | --- | --- |
  | Claude Agent 0.117.1 (ACP v1) | 14 | no | no | none | ~10.2 s (switches to full `claude-*` IDs 0.5–1.8 s each) |
  | Codex 2.15.0 (`codex-acp`) | 9 | no | no | none | ~2.4 s (`session/new` 0.6 s) |
  | Antigravity `agy` 1.5.29 | 8 | no | no | `conversations/<id>.db` (~416 KB) → fixed | ~2.0 s |

  With the review fixes (drift reset, waiting for the agent to exit): ~10.4 s, ~2.6 s and ~2.7 s.

  - Switching models has no lasting effect for any of them, so the model is not reset before closing (the issue's
    workaround was not needed). `session/close` works everywhere; Antigravity offers no `session/delete`.
  - The lists match what a session offers: they come from the probe's own `session/new` and each model switch.
    Effort differs per model (Claude Opus 4.6 / Sonnet 4.6 lack `xhigh`; Claude Haiku 4.5 has no effort or fast
    mode; Codex `persistent` only on gpt-6.3-astra; Antigravity orchestrator models have no thought level).
  - Downloads: none in these runs (the `npx` packages were cached); `initialize` took 60–450 ms.
- **Fix: Antigravity leftovers.** `LocalCli.probeLeftovers` (`src/harness/builtins.ts`) names the files the CLI keeps
  per session, relative to home with `{sessionId}`; `buildHarnessDefinitions` carries it onto the definition only
  when the local CLI is launched (the registry binary left nothing in `~/.gemini/antigravity-acp`).
  `HarnessProbes` has an `afterClose(harnessId, sessionId)` hook. It runs once the agent process has exited
  (`AcpConnection.waitForExit`, 3 s limit, logged when it runs out), so an agent still shutting down cannot write the
  files again. `activate` wires it to `removeProbeLeftovers` (`src/harness/probeLeftovers.ts`), which deletes exactly
  those files and only for a plain session id (letters, digits, `-`, `_`). The patterns include the SQLite `-wal` and
  `-shm` files. What was deleted and what was missing go in one log line; a failure is logged.
- **Fix: Claude mode drift.** Switching the probe to `claude-haiku-4-5` drops the mode from `auto` to `default`, and
  every later model recorded `default`. `gather` (`src/model/harnessProbe.ts`) now switches to every model from the
  default session: when an option other than the model differs from its value after `session/new`, it first switches
  back to the default model, then sets those options back (only to values the agent offers; any it cannot set back
  are logged). Each recorded value is the agent's own answer, independent of the order. On the real agents this
  costs one extra round for Claude Agent (after `claude-haiku-4-5`) and one for Antigravity (`thought_level` after
  `claude-opus-5-5`). The result's legacy modes are the ones `session/new` reported (a switch can send
  `current_mode_update`). A first version guessed instead (an option the switch did not change took the default's
  value); review showed it recorded different values for models that behave the same.
- Own decisions: leftover patterns live on the built-in's `localCli` (verified for `agy acp` only); cleanup runs for
  any harness whose definition has patterns, also after a failed or timed-out probe that got a session id.
- Cleanup: the run's one leftover Antigravity file (from before the fix) was deleted. A first run looped (the
  suite's fake fingerprint never matched the launch's, so the probe ran ~57 times against Claude Agent in 9 minutes);
  nothing was left behind (`settings.json` unchanged, no transcripts). The suite now uses the real fingerprint and
  fails on a second launch.
- Follow-up: #220 (Codex's `collaboration_mode` category is logged on every option update, 17 times per probe).
- **Tests:** unit tests for the drift (mock `probe-drift`: `keepOnModelSwitch`, `driftByModel`), `afterClose` (only
  after the agent process exited, with the mock's `MOCK_AGENT_EXIT_DELAY_MS`; a failure does not fail the probe),
  `probeLeftovers.test.ts` (exact files, unsafe ids, missing files, errors) and the resolver (patterns only for the
  local CLI). Both new tests fail without their fix. The real-agent suite passes for all three agents.

## #212 — Harness probe at startup; Model / Effort / Mode in New Session ✅

Branch: `feature/212-harness-probe`. Decisions by the user on 2026-12-14, recorded on #212: probe every enabled
harness at startup and when a harness changes; probe every model for its effort and mode lists; first workspace
folder (else home); cache in `globalState`, used until a new probe succeeds; a preset prefills the fields and the
user can override them; on failure use the cache, else hide the fields with a Retry note; downloads allowed; also
speed / model config / other options and the agent's name and version in Manage Harnesses.

- **Probe (`src/model/harnessProbe.ts`):** `HarnessProbes` runs one probe per harness at a time (a Retry or change
  while one runs probes once more afterwards), 3 harnesses at once, 2-minute limit (the agent is ended on timeout,
  also when it connects late). `gather` subscribes to updates before `session/new`, applies the setup through the
  protocol adapter, then sets each model of the agent's model option and records the answer (or the
  `config_option_update` that follows, 150 ms settle) per model. It closes the session (`session/close`, else
  `session/delete`, 2 s limit) and disposes the connection. `sync(ids)` probes the harnesses whose launch fingerprint
  (`launchFingerprint` in `src/harness/resolve.ts`) changed and forgets cached results of harnesses no longer
  enabled. The fingerprint is read again after connecting, so the registry load during the first probe does not
  cause a second one.
- **Connections (`src/acp/ConnectionManager.ts`, `TrafficLog`):** `connect(…, { probe: true })` uses the probe auth
  handler (`rememberedOnlyAuthHandler`: the remembered #13 method only; without one, or when it fails, the probe fails
  instead of prompting, and the remembered method is kept) and logs to one pooled `ACP: <harness> (probe)` channel per
  harness.
- **Activation (`src/extension.ts`):** probes start right away, on a trust grant, and 1 s after harness changes
  (registry load, settings edits). Not in test mode: integration tests call `api.harnessProbes` themselves, since the
  built-in harnesses would launch real agents.
- **New Session form:** `settingsFields.ts` builds the fields (model first, then effort, mode, speed, model config,
  other; legacy modes stand in for a missing mode option) and `chosenOptions` the plan's `configOptions`.
  `NewSessionFormModel` keeps the user's choices, cleared when the harness or preset changes; the view has
  `settings` and `settingsNote`. The form re-renders when a probe starts or ends.
- **Session start (`SessionService`):** `startSession(…, { configOptions })`: the form's list is complete and
  replaces the defaults' and preset's config options (`withChosenOptions`; `_meta` and commands stay). A legacy mode
  is never sent in `session/new` (nor a preset `mode` next to it); it is set with `session/set_mode` after creation.
  The choice is kept on the record (`startConfigOptions`) for the #152 fresh start.
- **Manage Harnesses:** the row shows `· <agent title> <version>` from the last probe.
- Own decisions:
  - Probe sessions get no MCP servers and no agent instructions (fast, no side effects).
  - No setting to turn probing off; it follows workspace trust like reconnecting.
  - A value equal to the agent's own is not sent, unless the harness defaults or the preset set that option (then
    it is sent, so it replaces the preset's).
  - A cached result shows with a note ("Settings from `<date>`; checking again failed: …") and Retry.
- Not verified with real agents: Claude Agent, Codex and Antigravity model lists, per-model effort, and whether
  switching models on the probe session has side effects (e.g. writing a default model) → #213.
- Review fixes (PR #214):
  - Retry in the form no longer waits for the probe inside the form's message queue (it blocked Create and Cancel).
  - Probes sign in with the remembered method (agents such as Antigravity ask for `authenticate` on every process).
  - On timeout the agent is ended at once, also when it connects later, and the probe stops before its next request.
  - Per-model options are kept in a `Map` and looked up as own properties only (`constructor`, `__proto__`).
  - A model is recorded only when the agent reported options for it (their model value is the chosen one); else the
    form uses the default options for it.
  - Cached results are validated in depth (options, choices, per-model lists, modes, agent info).
- Review fixes, second round (PR #214):
  - Cancellation reaches the launch: `ConnectionManager.connect(…, { signal })` and `AcpConnection.start` end the
    agent process when aborted, also while it initializes (a timed-out probe no longer leaks an agent stuck in
    `initialize`); a disposed connection never spawns again (v2 → v1 retry).
  - `sync` records the enabled harnesses: a queued probe of a harness disabled meanwhile never launches, a running
    one is aborted and records nothing, and Retry for a disabled harness does nothing.
  - The fingerprint recorded is the one of the definition the launch used (`onLaunch`, read by `connect` before it
    prepares the launch); a change during the launch is probed again when the probe ends.
  - Everything about a removed harness is forgotten (also errors and fingerprints of harnesses that never succeeded),
    so enabling it again probes it.
  - Probes have their own broker (`ProbeInteractionBroker`): permission requests are cancelled and elicitations
    declined, logged, never shown.
  - The form's config list is complete: values the chosen model does not offer are left out (they could make an agent
    with initial options refuse the session); preset entries for options the probe never saw pass on. A chosen
    legacy mode drops the preset's `mode`.
  - "New session from this one" falls back to the record's `startConfigOptions` (`recordStartConfig`) for sessions
    restored disconnected, overlaid with live values.
- **Tests:** unit tests in `test/unit/harnessProbe.test.ts` (per-model options, close and process end, cache,
  failures, sign-in, fingerprint sync, Retry while running, timeout; fields and chosen options),
  `newSessionForm.test.ts` (settings, preset prefill, notes, replaced session) and `startOptions.test.ts` (chosen over
  preset, legacy mode, record). Mock agent: `configByModel` and the `probe-models` scenario. Integration test
  `test/integration/harnessProbe.test.ts`: no probe session in the store, per-model fields in the form, the session
  starts with them, Retry for a missing agent.

## #187 — File cards: images and files agents return, with actions ✅

Branch: `feature/187-file-cards`. Decisions by the user on 2026-12-12 and 2026-12-14 are recorded on #187: both ACP
blocks and a `send_file` MCP tool; preview in VS Code editor tabs (no lightbox); images and ordinary files only
(audio #188, video #189); cards point to the path and keep no copy; a `sunbeam.chat` inline limit; files outside the
session's folders get a card with a marker, no thumbnail, and a confirmation once per card before opening (per item
and path since #210); `send_file` items are standalone transcript items; cards sit inline where their block came.

- **Model:** `blocksText` (`src/model/adapters/common.ts`) no longer writes `[name](uri)` or embedded text for file
  blocks. Each file attachment gets `sunbeamOffset`, its position in the message text, and `MessageChunk` shifts it
  by the text already there. `textWithFileLinks` puts the links back for plain-text uses (`{{transcript}}`).
  Attachments cached before #187 have no offset and keep the old rendering (text links; agent images after the text).
- **Cards** (`src/chat/fileCards.ts`): `fileSource` reads a block into a local file / http(s) link / other link /
  embedded content. `fileCard` builds the view. `FileFactsCache` keeps `fs.stat` (size, missing) and thumbnails behind
  synchronous lookups and re-renders the chats when they change, like `FileExistenceCache` (#24). Thumbnails are read
  only inside the roots (symlinks resolved), within the limit, and go through the #59 image registry. Images in tool
  calls are now cards too; the user's own prompt images are unchanged.
- **Actions** (`src/chat/fileActions.ts`): the webview sends `fileAction` (item id, card index, action), validated
  in `webviewMessages.ts`. The host resolves the block from the transcript (`fileCardSource`), never from the
  webview. The outside-folders confirmation and the Save As dialog go through `Prompter` (new `saveFile`) so tests
  can script them. A "yes" is remembered by the chat manager for the window, so reopening the tab does not ask again.
- **`send_file`** (`src/mcp/ui/uiTools.ts`, `uiControl` group): existing files only (absolute, or relative to the
  session folder), at most 20, all or nothing. `SessionStore.addSentFiles` adds a `files` transcript item right after
  the caller's latest tool call whose title or input names `send_file` (else at the end). On a replay
  (`beginReconnect('replay')`) these items are set aside and go back after their tool call when it is replayed, or at
  the end when it is not. Search finds them by caption and path.
- Own decisions:
  - Preview vs Open: Preview opens Markdown in the Markdown preview and anything else with `vscode.open` in a preview
    tab. Open and Open to the Side open a pinned tab. PDFs use `vscode.open` (VS Code has no built-in PDF viewer; a
    PDF extension takes over when installed).
  - Reveal in Explorer outside the workspace folders offers Reveal in File Manager instead (the Explorer cannot show
    the file).
  - The inline limit is in MB, measured as base64 like the #59 image limit (default 5, 0.1–50).
  - Embedded content opens from a private `<tmpdir>/sunbeam-files-XXXXXX/<hash>/<safe name>`; Save As defaults to
    the session folder.
  - Like other chat links, opening a file uses the active editor group, so it covers the chat tab.
- Not verified with a real agent: that Claude Agent and Codex title the MCP tool call so that it contains
  `send_file` (the card then goes after it; otherwise at the end of the transcript) → #205.
- Review fixes (PR #207):
  - `send_file` cards anchor only to a `send_file` call of the current turn that is pending or in progress and has
    no files yet, matched by the tool name (`send_file`, `…__send_file`) or title, not a mention in other input.
    Otherwise they go at the end.
  - The thumbnail cache is least recently used. Thumbnails a render used in the last 10 s are never dropped. A
    thumbnail read again after it was dropped re-renders only when its data was gone (`ImageRegistry.register`),
    which ends the endless reload with more than 64 image cards. Entries are keyed by file, modification time,
    session folders and limit.
  - Text-only consumers write files back in (`textWithFileLinks`, `blocksPlainText`): delegate and temporary-run
    replies (`lastReply`), session messages, compaction summaries. Embedded text resources come back as their text,
    as before #187.
  - Embedded content is written to a private `mkdtemp` folder with exclusive creates (`wx`), removed on shutdown,
    instead of a fixed shared temp path.
  - Cards split agent Markdown only at block boundaries (`blockBoundary`): after the paragraph or list the offset
    falls in, and never inside a code fence.
  - `send_file` refuses relative paths when the session has no folder.
- **Tests:** unit tests in `test/unit/fileCards.test.ts` (offsets, chunk shifts, links in plain text, sources, card
  flags, chat items, `fileCardSource`, `send_file` placement and replay, message validation, safe names), `send_file`
  in `uiControlMcp.test.ts`, updated `images.test.ts`. Integration test `test/integration/chatFiles.test.ts` with the
  new `files-v1` mock scenario: cards in order, flags and actions, Preview, Open, Copy Path, Save As, and the
  outside-folders confirmation. `chatImages.test.ts` now expects the agent's image to open from `sunbeam-files-*`.

## #182 — Startup reconnect waits for initial ACP Registry load ✅

Branch: `fix/182-startup-reconnect-registry`. Decisions by the user on 2026-12-14; recorded on #182.

- **Cache-first hydration (`src/harness/registryCache.ts`, `src/harness/HarnessRegistry.ts`):** `RegistryCache` gains
  `readCached(url)` (reads the on-disk cache immediately, even when stale, only when its URL matches `url`) and
  `clearMemory()`. `RegistryCache.get(url)` likewise falls back to the cached copy on fetch error only when its URL
  matches `url`. `HarnessRegistry.refresh()` hydrates from a matching on-disk cache right away before the network
  fetch finishes and runs local CLI detection (`detectLocalCommands`) independently, so a slow network fetch never
  blocks cached registry harnesses or local CLIs.
- **Readiness wait (`src/harness/resolve.ts`, `src/harness/HarnessRegistry.ts`, `src/acp/ConnectionManager.ts`,
  `src/model/SessionService.ts`):** `needsLocalCliDetection` and `needsRegistryLoad` identify harnesses whose launch
  still depends on local CLI probing or the ACP Registry (custom harnesses and settings `command` overrides skip the
  wait). `HarnessRegistry.ensureReady(harnessId, variant)` waits for in-flight local CLI detection (including on
  workspace trust grants) and for the first registry load up to a 5 s bound while letting the background fetch keep
  running up to its 15 s timeout. Called from `ConnectionManager.connect` and from `SessionService.reconnect` before
  acquiring a reconnect concurrency slot so non-registry sessions never queue behind a slow fetch.
- **Tests:** unit tests in `test/unit/harness.test.ts` (`needsRegistryLoad`, `needsLocalCliDetection`, `readCached`,
  mismatched-URL handling, `RegistryLoadGate` wait/timeout/supersede/clear) and `test/unit/phase8.test.ts` (waiting
  sessions do not hold reconnect concurrency slots and wait once via `skipReadyWait`); integration test in
  `test/integration/phase8.test.ts` covering stale on-disk cache while the HTTP fetch is still pending, cold-start
  single bounded wait at concurrency 1 with a non-registry session not waiting, changed `sunbeam.registryUrl`, and
  offline error message (`simulateReload({ resetRegistry: true })`).
- **Review fixes:** `SessionService.doReconnect` passes `{ skipReadyWait: true }` to `ConnectionManager.connect`
  on the initial variant (already awaited outside the concurrency limiter) so cold-start timeouts never wait a
  second time or hold a slot; `HarnessRegistry` tracks `localDetectionTrusted` so a workspace trust grant re-runs
  probing if an untrusted probe was finishing, skips waiting on background local-CLI refreshes once detected for
  the current trust state, and delegates load coordination to `RegistryLoadGate`.

## #203 — Session Info: Environment and Settings sections (config moves out of the Sessions panel) ✅

Branch: `feature/203-session-info-settings`. Decisions by the user on 2026-12-14; recorded on #203.

- **Environment (`src/views/InfoTreeProvider.ts`, `infoPresentation.directoryRow`):** replaces the Branch section and
  shows whenever the focused node has a working directory (effective roots, so subagents show inherited ones). Rows:
  branch (only when the folder exists and is in git), Working Directory, then one row per additional directory
  (description `additional`). A missing folder gets a `warning` icon and `not found` on its row; the old warning row
  above the sections is gone. Ids `<nodeId>/environment/{branch,cwd,dir/<path>}`.
- **Settings:** `fieldRows` without the cwd row, expanded, hidden when empty; ids `<nodeId>/settings/<field>` and
  `<nodeId>/settings/other/<optionId>`. `fieldRows` gained a `readOnly` flag; read-only rows use
  `sunbeam.readOnlyField.*` (was `sunbeam.subagentField.*`) and have no click. Read-only for subagents, delegate
  and temporary sessions (user decision: delegates and temporary sessions show the same sections, read-only);
  the section description says `read-only`.
- **Sessions panel:** the Config node and its field, option and agent-instructions elements are removed from
  `SessionsTreeProvider`.
- **Commands and menus:** `SessionsPanel` resolves Session Info elements (`nodeId`) as command targets, so Change
  Effort… works from the Model row; the working-directory commands act on a directory row's own path (a subagent's
  inherited folder included). Additional-directory rows use new `sunbeam.info.revealDirectory`,
  `openDirectoryInNewWindow` and `copyDirectoryPath` (neutral titles; hidden from the palette). Menus moved from
  `view == sunbeam.sessions` to `view == sunbeam.info`. The branch review actions now need the section
  `contextValue` `sunbeam.info.section.environment branch`, so they are not offered outside git.
  `CHANGE_SETTING` moved to `InfoTreeProvider.ts`; `InfoTreeProvider` takes the locale for the Context row.
- **Tests:** unit (`directoryRow`, read-only `fieldRows`); integration: `infoPanel` (layout, subagent settings,
  inherited cwd, new standalone suite for additional and missing directories and the copy commands), `sessionsPanel`
  (Settings rows in Session Info, the Model row's click), `chatSettings`, `delegateSessions` (read-only Settings,
  Environment), `phase8` (missing folder flagged on its row), `git` (branch row inside Environment). Shared helper
  `test/support/infoTree.ts`. The merge-base "empty list after push" git test failed once in a combined run and
  passed alone (timing flake, see #109).

- **Review fixes:** repeated additional directories (imported sessions, subagent updates) get one row, so tree item
  ids stay unique. A drilled-in subagent refreshes when an ancestor's change alters the roots it inherits (the
  provider remembers the focused node's effective roots from the last render; other ancestor changes still do not
  refresh). In read-only Settings the Agent Instructions row uses `sunbeam.readOnlyField.agentInstructions` and does
  not open the editable setting. Also fixed in `harnessIcons.ts` (#200): the archived SVG wrapper finds the root
  `<svg>` with a small scanner that skips the prolog (XML declaration, comments, processing instructions, doctype)
  and honours quoted attribute values, so an `<svg>` inside a leading comment no longer yields a malformed icon.
  Tests: integration (`infoPanel`: repeated path, inherited roots refresh, read-only Agent Instructions) and unit
  (`harnessIcons`: comment, doctype, quoted `>`, self-closing root).

## #200 — Crossed-out harness icon on archived chat tabs ✅

Branch: `feature/200-archived-tab-icon`. Decisions by the user on 2026-12-12; recorded on #200.

- **Archived icon variants (`src/harness/harnessIcons.ts`):** `HarnessIconCache.forHarness` and `forSource` accept
  `{ archived: true }` and generate cached `<key>-archived-light.svg` / `<key>-archived-dark.svg` files. Each wraps
  the harness icon (nested `<svg>` with a synthesized `viewBox` when needed, or a `data:image/png;base64,…` `<image>`
  for PNGs) in a 16×16 SVG dimmed to 55% opacity with a masked diagonal slash matching `src/chat/webview/customIcons.ts`
  and themed to light/dark icon foregrounds. Derived offline from the cached base icon when already on disk; `prune`
  and `keepAlive` include the archived files under the same key.
- **Tab updates (`src/chat/ChatPanels.ts`, `src/extension.ts`):** `tabIcon` passes `{ archived: root.record.archived }`
  for both sessions and subagents (`store.rootOf`), and `onDidChangeSession` refreshes the icon across
  `store.subtree(c.sessionId)` on `record` changes (skipping unrelated record updates via a per-tab key). Tab titles
  and the prompt editor tab stay unchanged.
- **Tests:** unit tests in `test/unit/harnessIcons.test.ts` (SVG/PNG generation, `viewBox` synthesis, fixed-color
  SVGs, offline derivation, `prune`, `keepAlive`); integration test in `test/integration/chat.test.ts` (archive,
  unarchive, open subagent tab, serializer restore while archived, unchanged titles).

## #162 — Answered permissions behave like tool calls ✅

Branch: `feature/162-permission-tool-cards`. The scope grew from "collapse answered permission cards" to
"treat them like tool cards". Decisions by the user on 2026-12-12 are recorded on #162.

- **Shown tool calls:** an answered permission (any outcome, including cancelled or "No answer recorded", #317) is a
  compact card in the tool-card style, collapsed by default. It takes one line: shield, title cut with an ellipsis
  (full title on hover) and outcome. It expands to the tool title, description and input summary (`collapsible`, key
  `<id>/details`). When there are no details it is a plain row without a chevron.
- **Hidden tool calls:** in `toolGroups.ts`, permission requests join the run and no longer split it. Answered ones
  fold whatever the outcome, and pending ones keep their card, like failed tool calls. The line counts them
  separately, and parts that are zero are left out.
- Own decisions: a pending permission stays visible inside its run and does not split it. When no tool call is
  running or pending, the group line shows the title of the pending permission with a shield icon instead of the
  spinner (rare, because the agent usually reports the tool call first). Test mode reports `expanded`, `oneLine`
  and `hidden` for permission items.
- Review fix: the outcome is the agent's option label and can be long. On one line it is cut with an ellipsis,
  takes at most half the line and shows in full on hover (and wraps when the card is open). The title keeps a
  3em minimum, so a long label can no longer squeeze it to nothing or push the outcome past the card's edge.
- Review fixes (second pass): check `outcome !== undefined` in both grouping and rendering with an `Answered`
  fallback when an agent's option name is empty; apply `min-width: 0` and `overflow-wrap: anywhere` to the expanded
  title and outcome so unbroken strings stay inside the card; render a non-interactive status line (no chevron,
  button role or toggle tooltip) when a group has no foldable cards (e.g. a pending-only permission run).
- **Tests:** unit tests in `toolGroups.test.ts`. The integration suite `chatToolCalls.test.ts` covers the
  pending card staying visible, the count, folding, the compact card, its style, expand/collapse and the open state
  surviving a re-render. `chat.test.ts` now expects the answered card in tool style and the pending one in
  widget style. The `chat-tool-groups` mock scenario gained `rawInput` and an agent message after the first run.

## #196 — Unit tests: mocha hangs after a failure (leaked handle) ✅

Branch: `feature/196-mocha-exit`. Follows #172, closed as environmental on 2026-12-12 (a stall of the whole mocha
process, which no test code can prevent; not reproducible with all 18 cores busy). The user decided the approach on
the same day (#172): name the leak, fix it, then add `--exit`.

- **Cause:** `close()` of the test MCP client (`test/support/mcpClient.ts`) waited for every request still in flight
  in the stdio bridge, with no bound. After a tool call that never answered, the teardown timed out before
  `loopback.dispose()`, and the loopback server and its sockets kept Node alive. Reproduced: the run was killed after
  120 s.
- **Fix:** `close()` aborts requests still in flight (the bridge's `fetch` gets an `AbortSignal`), so the call
  fails at once with "Sunbeam MCP unreachable". The configMcp, delegationMcp and uiControlMcp teardown hooks
  dispose the loopback server in a `finally`.
- **Smaller leak:** `AcpConnection.shutdown()` left its 2 s `session/close` timeout armed after the agent answered,
  which kept the process alive for up to 2 s. The timers are now cleared.
- **Open-handle report:** `test/support/openHandles.ts` is a mocha root hook (`--require`). After the run it waits up
  to 1 s for closing handles, then lists the resources opened since load (sockets with their peer, servers with
  their address, child processes with their command) on stderr. A clean run prints nothing. Mocha's own timer for
  the hook is not counted as a leak (#309).
- **`--exit`:** `test:unit` runs mocha with `--exit`, so a future leak shows up in the report instead of hanging
  the gate. The hook is built as its own esbuild entry (`scripts/build.mjs`) and is a Knip entry.
- **Tests:** a unit test checks that closing the client ends a tool call that never answers. Checked by hand: a
  stalled quota test with a leaked timer is reported, and the run exits right after the failure.

## #184 — Lost `globalState` writes (flaky Prompt Library test) ✅

Branch: `feature/184-prompt-library-lost-delete`. Decisions by the user on 2026-12-12; recorded on #184.

- **Cause (a VS Code bug, checked in 1.150's `ExtensionMemento`/`MainThreadStorage`):** `globalState.update` changes
  the extension host's copy and flushes it on a 0 ms timer. The main process sends every write back with the
  extension's whole state, and the copy is replaced by it. When the echo of an earlier write lands between a newer
  `update()` and its flush, the flush sends the old state: the newer write is lost. In the flaky run, the MCP UI-control
  suite's delete of "From agent" was lost, and the prompt showed up in the Prompt Library suite's `//` list. A repro
  that saves one prompt while deleting another lost the delete in 27 of 60 iterations.
- **Fix:** `src/util/consistentMemento.ts` wraps `context.globalState`, and every module writes through it (auth
  methods, `.mcp.json` approvals, Prompt Library, recent harnesses). Writes run one at a time. `get` returns a
  pending write's value. After each write the stored value is checked; a lost write is logged and written again (3
  attempts, then the write fails). `setKeysForSync` still goes to `context.globalState`.
- Review fix: the recent-harness write in `SessionsPanel` is not awaited, so a write that fails all 3 attempts is
  now caught and logged instead of becoming an unhandled rejection.
- **Isolation:** the Prompt Library suite starts with `PromptLibrary.clearUserLibrary()`.
- **Tests:** unit tests model VS Code's flush and echo: without the wrapper they lose a write, with it they keep all
  writes. An integration test overlaps saves and deletes 40 times; it failed without the fix.
- **Verification (user decision):** the MCP UI-control and Prompt Library suites passed 10 runs in a row together,
  plus one `check:full`. This replaces the issue's "10 full integration runs".
- Known limit: a Settings Sync change to the Prompt Library that arrives while a local write of it is being checked
  is overwritten by the local write. This is the same as before, where the later write won.

## #192 — Icon cache: no copies per reinstall, pruning ✅

Branch: `feature/icon-cache-dedupe`. Decisions by the user on 2026-12-12; recorded on #192.

- **Keying:** local icon files (the bundled fallback `media/sessions.svg` and harness `icon` paths) are keyed by a
  hash of their content, not path and mtime, so a reinstall or rebuild reuses the existing entry and an edited file
  gets a new one. Downloaded icons stay keyed by URL (offline after the first fetch).
- **Pruning:** `HarnessIconCache.prune` runs once per activation after the registry has loaded (`extension.ts`). It
  keeps the icons of all harnesses (`registry.getAll()`) and the fallback, and deletes every other file in the
  icon folder, stale `*.tmp` files included. It is skipped when no registry document loaded, so the registry icons'
  offline copies stay.
- Implementation choice: VS Code windows share the icon folder and a workspace may configure harnesses other windows
  do not know, so prune also keeps icons handed out in this session and files used in the last 24 hours (a cache hit
  refreshes the file's mtime). The stale copies from earlier installs are removed on the first activation that is
  at least a day after their last use.
- Review fixes: a window marks the files of every icon it handed out as used every 6 hours (`keepAlive`), so another
  window's prune keeps icons still shown in open tabs or the Quota panel. A successful download is no longer held in
  memory for the session: each request checks the disk again and fetches the icon again if another window removed it.
  The Quota panel asks for its icons again when its webview (re)loads. Temporary file names are unique per write, since
  two local files with the same content now share a key and may be stored at the same time.

## #191 — Quota panel logos, green bars ✅

Branch: `feature/quota-green-icons`. Reported and decided by the user on 2026-12-12; recorded on #191.

- **Bug:** the harness logos never loaded in the Quota panel; it showed a broken image. `context.globalStorageUri`
  uses the `vscode-userdata:` scheme in VS Code 1.150, and the webview root for the icon folder was that URI while the
  icon URLs are `file:` URIs. VS Code serves a resource only under a root of the same scheme. `extension.ts` now
  builds one `file:` URI for the icon folder and gives it to both the icon cache and the panel. Reality differs from
  what the code assumed: **any webview root under `globalStorageUri` must be converted with `Uri.file(...fsPath)`.**
- In test mode the panel reports each harness icon's load state (`codicon`, `loading`, `loaded`, `broken`); a new
  integration test loads a local SVG logo through the cache into the webview (it failed with `broken` before the fix).
- Normal bars are green (`charts.green`); the track is a neutral 15% tint of the text color for every state.
- Seen while debugging, not changed: the icon cache keeps a new copy of the bundled fallback icon each time the
  extension is reinstalled (keyed by path and mtime; 33 copies of 500 bytes on the user's machine) → #192 (fixed).

## #186 — Compact Quota meters ✅

Branch: `feature/compact-quota-layout`. Requested by the user; decisions are recorded on #186.

- Each meter is two lines around its bar (`quotaPanel.ts` `renderMeter`, `quotaPanel.css` `.meter-line`): the pool
  name left and the percent left right above it; the meter label left and the reset countdown right below it, in the
  smaller description color. The separate uppercase pool heading is removed; the pool name repeats on every meter.
- Meters without a percent are left out (user decision): a credit balance (Codex `credits/balance`) or an amount used
  without a limit. `quotaPools` drops them, and a pool they leave empty; the panel skips a harness with nothing left.
  `QuotaMeterView.amount` is gone and `usedPercent` is required. A pool that never had meters (only a state) stays.
- A stale "reset" meter keeps both lines without the bar. Long names truncate with an ellipsis;
  the percent and countdown never shrink. The bar's accessible label now includes the pool name.
- Not checked by hand yet: the layout in the running extension in light, dark and high-contrast themes.

## #183 — Quota view and status bar ✅

Branch: `feature/183-quota-panel`. Requested by the user; requirements and decisions are recorded on #183.

- **Real agents (checked 2026-12-12):** `@agentclientprotocol/claude-agent-acp` 0.117.1 and
  `@agentclientprotocol/codex-acp` 2.14.1 advertise `quota: {}` (v1 and v2) and answer `quota/status`; both push
  `quota/status_update`. Claude: pool `plan` (5-hour, weekly, weekly incl. overage), `seven_day_<model>` per model,
  `extra_usage` (monthly cap); percents and reset times. Codex: its rate-limit pools (primary / secondary windows) and
  `credits` (`balance` with only `remaining`, `spend_cap` with used / limit). Gemini CLI 0.73.0: none. Antigravity and
  GitHub Copilot CLI not checked.
- **Behavior (user decisions):** see overview §6.2a. Grouping harness → pools → meters; percent left everywhere
  (bar shows what is used); compact countdowns; one status bar item per meter for connected harnesses only, with the
  harness's codicon (status bar items cannot show images; the view shows the icon image); refresh after every turn
  and from the view's title action; greyed out after a disconnect; dropped when the harness is disabled; the percent
  is calculated from the limit when not reported and never invented; the Account Limits row is removed; the view
  sits in the existing Session Info container, which keeps its name.
- **Implementation:**
  - `model/QuotaTracker.ts`: the newest non-empty snapshot per harness (from any of its sessions; kept after the
    connection ends, while `SessionLive.quota` is still cleared), `connected` from the harness's connected sessions
    that advertise `quota`; `harnessesChanged()` drops disabled or removed harnesses (registry `onDidChange`).
  - `SessionService.noteTurn`: on a new `lastTurnEndedAt` (change events are batched, so a short turn may never
    show as running) a connected session with `quota` gets `quota/status`.
  - `chat/webview/quotaFormat.ts` (pure, shared by the webview and the host): `usedPercentOf` (the percent rule),
    `remainingPercent`, `formatCountdown`, `windowTag`, `meterTags`.
  - `views/quotaPresentation.ts`: the view model and the status bar entries (severity, tooltips, amounts; the #51
    helpers moved here). `views/QuotaView.ts`: the `WebviewViewProvider` (`sunbeam.quota`; icon images from the
    harness icon cache through `localResourceRoots`, `img-src` in the CSP), the status bar items
    (`statusBarItem.warningBackground` / `errorBackground`) and `sunbeam.quota.refresh` (replaces
    `sunbeam.refreshQuota`). Webview `chat/webview/quotaPanel.ts` + `.css`, bundle `dist/quotaPanel.js` (budget
    64 KiB). The bar's width is set through the CSSOM (the CSP blocks inline `style` attributes).
- **Small choices:** status bar items sit on the right, in the view's order. The countdown in the view redraws every
  30 s, the status bar tooltips every minute. "Refresh Quota" with no connected session of any listed harness says
  so. A snapshot without pools (Claude before its first usage read) never replaces a good one.
- **Tests:** unit `quota.test.ts` (parser and severity from #51; percent rule, countdowns, tags, view and status
  entries, tracker), `sessionService.test.ts` (`quota/status` after a turn), `sessionsPanel.test.ts` (no Account
  Limits row). Integration `quotaPanel.test.ts`: the view against the `quota` mock scenario (pools, meters, percent
  left, calculated spend-cap percent, countdown), status bar texts and tooltip, the update after a turn, greyed out
  after close, removed when disabled.
- **Own review:**
  - An empty snapshot after a non-empty one from the same connection (Claude after an account change, or once its
    windows reset) removes the harness's entry; only a connection's first empty snapshot is ignored.
  - A meter past its reset time shows "reset · waiting for new data" (no bar, neutral color) in the view and
    "reset" in the status bar. A connected harness is asked once per passed reset time for a fresh snapshot, so an
    agent that keeps reporting the ended window is not asked on every update.
  - Amounts say whether they are left or used ("3 used", not "3 used left").
  - Icons are asked for only once the harness is known, and again after the registry changes.
  - Agent-supplied labels are escaped in status bar texts (no `$(…)` icons).
  - When the set of status bar items changes, all are created again in display order (a priority is fixed at
    creation).
  - Tests: unit (empty snapshots, stale meters, used amounts, escaping) and integration (`quota-reset` scenario:
    reset display and one refresh).
- **Second review:**
  - The tracker is fed by the store's new immediate `onDidChangeQuotaSource` (quota set, connection up or down,
    top-level session removed), in order, instead of the batched session changes, which keep only the latest value:
    a first snapshot followed by a disconnect, a populated snapshot followed by an empty one, or a deleted or
    forgotten session (its pending changes are dropped) were lost between two flushes. The tracker coalesces its own
    `onDidChange` to one per task.
  - Refresh Quota asks one connected, quota-capable session of every enabled harness, also one without a shown
    snapshot (a failed first fetch, a cleared entry).
  - `toQuotaSnapshot` marks a snapshot without a `pools` list, or without a valid pool, as `malformed`; the tracker
    ignores it, so only an explicit `pools: []` clears what is shown.
- **Not checked by hand yet:** the view's look in light, dark and high-contrast themes (F5).

## #180 — Chat: Reset session button ✅

Branch: `feature/180-reset-session-button`. Requested by the user: a button below the composer that resets the
session with the `/clear` logic of #178.

- **Behavior (user decisions, #180):** a **Reset session** button (codicon `refresh`, as the refresh actions) right
  of Dictate. For all agents it replaces the session at once, no confirmation: same harness, folder, additional
  directories, preset, title, group and settings; old one closed and archived; tab, list place and selection follow.
  No prompt is sent. A running turn is stopped and the session reset; queued prompts move to the new session; the
  composer's draft (text and attachments) goes to the new session's composer.
- **Implementation:** webview message `resetSession` (with the draft text; `parseWebviewMessage` validates it,
  user-driven sessions only) → `ChatPanelDeps.resetSession` → `SessionsPanel.resetSession`, which runs the #178
  `replaceInPlace` under `SessionService.whileReplacing` with `stopTurn`. The draft is put into the new session's
  composer with `setInput` / `attach` (the old tab already shows the new session).
- **Small choices:** the running turn is cancelled only after the new session started, so a failed launch leaves
  the old session untouched (turn and queue). Queued prompts are taken before the cancel, which would otherwise hand
  them back to the old composer. Disabled while disconnected (with the composer); not shown for temporary and
  delegate sessions (no composer). Tooltip: "Reset session: a new session takes this one's place".
- **During the launch** (own review): `SessionLive.replacing` (set by `SessionService.whileReplacing`, also for a
  `/clear` replacement) disables the composer with the reason "Starting a new session in place of this one…", so
  nothing typed meanwhile is lost with the tab, and the Reset button cannot be clicked twice. The draft's
  attachments are read once the new session is up (IDE actions may add some meanwhile). The service's busy check
  reads the same flag.
- **Second review:** the hand-off is atomic. Once the new session is up, `SessionService.handOff(old, new)` moves
  the old queue over and redirects everything submitted or steered to the old session (a prompt editor still open
  on it) to the new one until the replacement ends; the moved prompts wait (`held`, counts as busy) until
  `releaseHandOff`, after the `/clear` replacement's startup, at once for a reset. A reset sends no startup commands
  (preset or harness) and no prompt; `/clear` still runs them, then its trailing text. A `/clear` redirected to the
  replacement is dropped. The webview freezes the input, toolbar and queue on the Reset click, before the host's
  `replacing` arrives; the queue's Edit and Remove are disabled (and ignored by the host) while `replacing`; after
  the reset the tab gets an update so a refused reset leaves nothing frozen (a disposed panel posts nothing).
- **Tests:** unit `chat.test.ts` (message parsing), `sessionService.test.ts` (the composer disabled, with its reason,
  while a replacement runs; `handOff` moves the queue and later input in order, held until released). Integration
  `chatReset.test.ts`: idle reset (title, harness, folder and model kept; old one closed; no prompt; draft in the new
  tab; old tab replaced) and busy reset (turn cancelled, checked by its stop request since the agent's cancel answer may
  not beat the close; queued prompt sent by the new session, pasted image in the new composer), and a preset's startup
  command not sent again; `chatComposer.test.ts` checks the button's place, icon and tooltip.

## #178 — `/clear` in Claude Agent starts a new session ✅

Branch: `fix/178-clear-new-session`. Reported by the user: every `/clear` in a Claude Agent session ended in an
error.

- **Cause (verified in the installed adapter):** `@agentclientprotocol/claude-agent-acp` 0.117.1 refuses a typed
  `/clear`, `/reset` or `/new` with JSON-RPC -32600 ("… would start a new conversation that this session can't
  follow. Start a new session to clear the context.", `dist/adapter-command.js`, upstream #906): Claude Code's
  `/clear` mounts a new conversation, but the ACP session ID still names the old one. It also drops `clear` from
  `available_commands`; a user command named `clear` still runs. 0.115.1 and 0.116.0 accepted `/clear`.
- **Behavior (user decisions, #178):** for an agent that refuses it, Sunbeam never sends the command. A new session
  with the same harness, folder, additional directories, start preset, title and settings (every select/boolean
  config option and the legacy mode) takes the old one's place as "New session from this one" (#33) does: the old
  one is closed and archived, an extension-created worktree moves to the new one. The text after the command is
  the new session's first prompt (after the preset's startup commands). The chat switches to the new session.
- **Which agents:** `commands.agentRefusesNewConversation`: `agentInfo.name` ending in `claude-agent-acp` or
  `claude-code-acp`, version 0.117.0 or later (or unknown), and no advertised command of the typed name. Any other
  agent that answers with the same refusal (`isNewConversationRefusal`, matched on the message) gets an information
  message with **Start New Session** instead of an error, and the turn ends with stop reason `refusal`.
- **Where:** `SessionService.prompt` with `userInput` (from `submit` and the queue drain), user sessions only (not
  temporary or delegate ones) and only without attachments (with them the command is not the message's last text
  block, so the adapter does not read it as a command). Startup commands and initial prompts (`runStartup`) are
  never intercepted, so a preset's `/clear` cannot replace sessions in a loop. `steer` sends such a command
  through `submit` instead of steering it (the adapter refuses a steered `/clear` too): it waits for the turn's end.
  The host hook `newConversation` is `SessionsPanel.startInPlaceOf`; `SessionService.copySettings` copies the
  settings.
- **During the replacement** (own review): `SessionService.whileReplacing` holds the old session busy until the
  replacement is done, so typed and queued prompts wait instead of starting a turn the close would stop; a second
  `/clear` meanwhile is ignored. Prompts still queued are taken before the old session closes
  (`takeQueuedPrompts`, without further `/clear`s) and queued for the new session after its startup and first
  prompt. `replaceSession(…, announce)` fires `onDidReplaceSession`, so the old chat tab, list place and selection
  follow the new session (as on a #152 fresh start). If the launch fails, the old session's queue drains normally.
- **Small choices:** 0.117.0 as the first refusing version is an assumption (only 0.116.0 and 0.117.1 were
  inspected); a miss falls back to the refusal path. Command matching follows Claude Code: no leading whitespace,
  case-sensitive. For the fallback (another agent), the v1 transcript keeps the local `/clear` message and Modified
  Files were already emptied, since the refusal arrives after the prompt was sent.
- **Tests:** unit `commands.test.ts` (command parsing, which agents refuse, refusal detection) and
  `sessionService.test.ts` (interception without a prompt, `/reset` via `submit`, the agent's own `/clear`,
  another agent's refusal, `copySettings`, no interception from `runStartup`, prompts waiting and a second
  `/clear` ignored during the replacement, the queue hand-over, a steered `/clear` queued), against the mock
  agent's new `refuseClear` scenario flag
  (`clear-refused`, `clear-refused-other`). Integration `clearCommand.test.ts`: `/clear now fix the tests` typed in
  the chat replaces the session (title, group, model, folder kept; old one archived and never prompted; the text
  sent as the first prompt; chat opened), prompts sent during the replacement reach the new session after the first
  prompt (one replacement for two `/clear`s; the old tab shows the new session), and `/reset` alone replaces it
  without a prompt.

## #160 — Registry harnesses and Manage Harnesses ✅

Branch: `feature/160-registry-harnesses`. Requirements and decisions: #160, its UI comment and the decisions comment
of 2026-12-11 (built-ins stay 3 with a Popular list: OpenCode, goose, GitHub Copilot, Gemini CLI; explicit
`registryId`; legacy and unavailable agents at the bottom, greyed; form fields plus JSON for presets and MCP
servers; `enabled: false`; user settings only; env values masked).

- **Resolution (`src/harness/resolve.ts`):** an entry with `registryId` resolves through `resolveRegistryLaunch`
  like a built-in (npx, then this platform's binary, then uvx) and takes the registry's name, version, description
  and icon URL (chat tabs use it). `command` replaces the launch; `args` replace and `env` merges, as for a
  built-in. A missing agent, no registry, or no distribution for this platform is a `launchError`, never an
  exception. `registryId` on a built-in is warned about and ignored; a non-string one too (the entry stays custom).
  New `HarnessDefinition.builtin` and `disabled`.
- **Disabled harnesses:** `HarnessRegistry.getEnabled()` feeds New Session, Run With…, Import Sessions, the MCP
  `start_session` form and delegation's `list_agents`; `SessionService.startSession` refuses a disabled harness
  (`startBlocked`), so every start path is covered. Reconnect, Show Harnesses, the Sessions filter and the Prompt
  Library's override tabs still list them.
- **Manage Harnesses (`src/views/HarnessManager.ts`, webview `src/chat/webview/harnessManager.ts`):** see overview
  §6.5. The pure parts (catalog order, legacy detection, list edits, form ↔ entry, validation) are in
  `src/harness/harnessCatalog.ts`. The panel re-renders on every registry or settings change but keeps an open form
  (typing is never lost). Presets are checked with `parseStartPresets`; its warnings block Save. Entry points: the
  command `sunbeam.manageHarnesses`, the AI Sessions `…` menu (`4_harnesses`) and a gear next to New Session's
  Harness selector. An open New Session form now follows the harness list (`NewSessionFormModel.setHarnesses`).
- **MCP config tools:** `HarnessView.builtin` now means "one of the three" (was "not custom"), so `remove_harness`
  removes a registry harness instead of calling it a reset.
- **Verified (2026-12-11):** the live registry lists 47 agents; `kimi` ("Archived by Moonshot AI") and `opencode-v2`
  ("OpenCode (legacy ID)") are the legacy ones; on darwin-aarch64 every agent has a distribution. `WebviewPanel.iconPath`
  takes no `ThemeIcon` in the 1.106 typings, so the tab has the default icon.
- **Small decisions (Claude):**
  - Legacy = the name says "legacy" or the description starts with "Archived"; legacy agents can still be added.
  - An added agent's harness id is the registry id, else the next free `-2`, `-3` …
  - Enable removes `enabled` and drops an entry left with only its id; Save drops an entry the form emptied.
  - Removing an added harness: its sessions stay listed and fail to reconnect ("Unknown harness") until it is
    added again; the confirmation says so.
  - The panel refreshes the registry when it opens (the daily cache applies); the refresh button forces a fetch.
  - `HarnessRegistry.useRegistryForTests` pins a registry for the integration tests (no network).
- **Review fixes (2026-12-11, 9 findings):**
  - Panel writes run one at a time and read the user list when they run; Add checks "already added" then, so a
    double click adds once. Reset/Remove read the entry again after the confirmation and remove it only if it is
    still what the user confirmed, else say it changed.
  - The rows, "Added as" and the id checks come from the **user** list (`HarnessRegistry.definitionsFor`), so a
    workspace list no longer hides what the panel edits; the banner stays.
  - Arguments: one field per argument, kept exactly (empty and space-padded ones too). For a built-in or registry
    harness "Replace the default arguments" decides between `args` and none; an explicit `[]` survives.
  - Settings `args` replace only the agent's arguments: an `npx`/`uvx` registry launch keeps `--yes <package>` /
    `<package>` (`LaunchSpec.runnerArgCount`). This applies to the built-ins too (Codex's `args` used to drop its
    package).
  - `cwdPolicy` reaches a registry binary (`BinaryInstall.cwdPolicy`), and the connection takes the working folder
    from the prepared launch spec.
  - Create mode is a flag of its own, so a harness with the id `new` is edited, not created again.
  - New Session: a select always shows the host's value after its options are rebuilt (the focus guard is for text
    fields only).
  - Registry records without a string id or name are left out (`parseRegistryDocument`, counted in `skipped` and
    logged); malformed `npx`/`uvx`/`binary` parts are dropped.
  - MCP servers in the form go through `parseMcpServers`: an entry sessions would leave out is a Save error.
- **Not verified by eye:** the panel's look in Light+, Dark+ and high contrast in the Extension Development Host.
- **Tests:** unit `harness.test.ts` (registry entries with overrides, a missing agent, no registry, no build for the
  platform, `enabled` on every kind and its warnings), `harnessCatalog.test.ts` (catalog order and states, ids,
  enable/remove, form round trip, emptied fields, validation) and `sessionService.test.ts` (the start guard);
  integration `harnessManager.test.ts` (browser groups and states, Add → user setting → open New Session form,
  Disable/Enable and the start guard, the edit form with masked env and a validation error, a custom harness,
  Remove with a declined and an accepted confirmation, the New Session gear).

## #175 — Modified Files: Source Control letters stay after a commit ✅

Branch: `fix/175-stale-status-letters`. Reported by the user: after the agent's changes were committed, the Modified
Files rows kept their letters.

- **Cause:** `InfoFileDecorations.set` found a node's previous letters with `key.endsWith('sunbeam=<id>')`, but the
  keys are `Uri.toString()` strings, which encode the query's `=` as `%3D`. Nothing was ever removed: a file that
  became clean kept its last letter (a changed letter was overwritten), and the all-branch-changes view's letters
  stayed after switching back. The refresh chain itself worked (Git state → `store.gitChanged` → tree → `set`).
- **Fix:** the provider keeps the decorated URIs per node and drops exactly those before setting the new letters.
- **Overlapping reads** (own review, P3): Modified Files reads are async and a commit fires several git changes, so an
  older read could finish last and put back letters from before the commit. `InfoTreeProvider` numbers each node's
  reads; only the newest sets the letters, and a read that finishes after its node was removed sets none.
- **Removed nodes** (own review, P3): letters of deleted sessions and subagents (also those dropped by a reconnect)
  stayed for the life of the window. On every store tree change the provider keeps only the letters (and read
  numbers) of nodes still in the store (`InfoFileDecorations.retain`).
- **Tests:** integration `git.test.ts`: a commit in a temporary repository clears the committed file's letter and
  keeps the untracked one's (fails on the old code with the letter left), and switching back from the branch view
  clears its letters. `infoPanel.test.ts` builds a provider on a stub git service whose reads the test finishes in
  order: an older read finishing last sets nothing, removing the session drops its letters, and a read finishing
  after the removal sets none (each check fails without its fix). No unit test: the provider needs the `vscode`
  API.

## #164 — Review cards: fix buttons, finding selection, Fix All / Fix Selected ✅

Branch: `feature/164-finding-fix-buttons`. Decisions (user, 2026-12-11) recorded in #164: same layout on delegated
reviews and same-session review answers; a checkbox in the title row, cleared once Fix Selected is sent; with one
finding only its own fix button (no checkbox, no footer); icon-only title button, footer "Fix All" /
"Fix Selected (N)"; plain-text reviews get neither.

- **Webview** (`render.ts`): `reviewParts` renders an item's review; with ≥ 2 fixable findings it adds the
  checkboxes and the footer. The selection is kept per item in `RenderContext.selectedFindings`, so in-place
  re-renders (e.g. a file-existence check turning a location into a link) keep it; a new webview (the chat tab was
  hidden, or a reload) starts empty. It is keyed by finding content (severity, title, location, occurrence among
  identical ones), not index, so a re-parse while the answer streams cannot move a tick to another finding; keys
  that no longer match a finding are dropped.
- **Host answer** (own review on PR #174): the host answers every `fixFindings` with `findingsSent` (`sent`
  true/false), before the prompt runs (`submit` lasts the whole turn). Until then the footer and checkboxes are
  disabled (`ctx.fixPending`). The selection clears only when `sent`; a refusal (unknown index, not a review,
  disconnected session) keeps it. A submit that fails after `sent` (the agent drops mid-call) still clears it: the
  error shows as usual.
- **Fingerprints** (review finding P2 on PR #174): indices alone could name another finding when the answer
  changed between the render and the click (still streaming). `ReviewPart.key` is a fingerprint of the finding's
  content (`findingFingerprint`: severity, title, body, path, lines; 16 base64url characters of SHA-256). `fixFinding`
  sends it, `fixFindings` sends one per index (Fix All: one per finding, in card order), and the host
  (`requestedFindings`) refuses the request unless every one still matches; for Fix All, a finding added since
  refuses it too. A refusal keeps the selection (the card re-renders with the new content), so the user clicks
  again. The webview's selection keys stay separate: they leave out the body, so a tick survives a growing body.
- **State of removed items** (review finding P2 on PR #174): `findingControls` held closures over a review's cards,
  so reviews removed by `/clear` or transcript trimming stayed in memory for the life of the webview.
  `applyOrder` (also run by a snapshot, after it replaced the elements) now drops every item-keyed piece of review
  state (`findingControls`, `selectedFindings`, `fixPending`, the test-mode answer counts) for ids no longer in the
  chat. Test mode reports the ids still holding such state (`findingState`). `ctx.open` (booleans by
  `<itemId>/<section>`, no DOM) is not pruned, as before.
- **One send per gesture** (review finding P1 on PR #174): the host can answer the first click of a double click
  before the second arrives; the button is then enabled and reads Fix All again. The footer and the per-card fix
  button ignore clicks with `event.detail > 1`. Test mode: `testClick` takes an optional click `detail`, and every
  test click reports the rendered state (a ticked checkbox changes nothing an update or resize would report).
- **Message** `fixFindings` (`itemId`, optional `indices`: none = all). Validation: 1–1000 non-negative integers.
  The host (`ChatPanels`) resolves the item's findings again (`reviewFindings`), dedupes and sorts the indices into
  card order, refuses the whole request on an unknown index or a disconnected session, and submits
  `fixFindingsPrompt` (queued while a turn runs). `fixFindings` is user-driven only: refused for temporary and
  delegate chats like `fixFinding`.
- **Prompt:** one finding → the existing "Fix this review finding:" prompt; several → "Fix these N review findings:"
  with a numbered list, each body indented under its headline.
- **Tests:** unit `review.test.ts` (prompt, `reviewFindings`, fingerprints and `requestedFindings`, message
  validation); integration `review.test.ts`
  (fix button, Fix Selected with one ticked card and the selection clearing, a double click whose first click is
  answered before the second sending once, Fix All, an unknown index, a valid index with another finding's
  fingerprint, a Fix All missing a finding and a stale single fix refused, a refusal on a closed session keeping
  the selection, review state dropped after `/clear`, one-finding review without checkbox or footer, native command
  cards) and `temporarySessions.test.ts` (delegated card controls and fix to the
  original agent; the temporary chat's own cards have no fix actions). Test mode reports each item's `findings`
  controls, whether they wait for the host and how many host answers the item got.

## #29 — Cross-harness delegation (PR B of 2: delegation tools) 🚧

Branch: `feature/29-delegation-tools` off `main` (after PR A, #171). Decisions are recorded on #29.

- **Tools** (`src/mcp/delegation/delegationTools.ts`, group `delegation` on the built-in `sunbeam` server):
  `list_agents`, `delegate`, `continue`, `get_delegate_result`, `end_delegate`. A port without VS Code API
  (`delegationControl.ts`) keeps the rules unit-testable; `VscodeDelegation.ts` implements it on
  `DelegateSessions`, the harness registry and the worktree code.
- **Rules:** a session still being created, or a delegate, gets a tool error; a caller sees and drives only its own
  delegates; unknown agent or preset, `continue` while a turn runs, and `sunbeam.delegation.maxRunning` reached
  are tool errors. `delegate`, `continue` and `get_delegate_result` wait up to `sunbeam.delegation.waitSeconds`
  (default 45) and then answer `state: running`, like `propose_prompt` (#158).
- **Depth 1:** `SessionService` tells the MCP host whether the session it attaches to is a delegate (new and
  reconnect); a delegate's server has no delegation tools, and the port refuses a delegate caller too.
- **Settings:** `sunbeam.mcp.delegation` (default on, never in untrusted workspaces, read at every MCP request),
  `sunbeam.delegation.waitSeconds`, `lifetime` (`turn` | `caller`), `maxRunning` (0: no limit),
  `turnTimeoutMinutes` (0: none), wired into `DelegateSessions`.
- **Implementation choices:**
  - Title: the caller's `title`, else the prompt's first line (60 characters at most), then "·" and the harness name.
  - `keepsDelegateAlive` in `list_agents` is learned from the harness's sessions in this window (an agent that
    can neither resume nor load); `null` until one has connected.
  - The delegate gets the caller's `additionalDirectories` too.
  - `worktree: true`: a branch `agent/<harness>-<time>` (`-2`, `-3`… when taken) off the caller's branch (its commit
    when detached), the folder per `sunbeam.worktrees.location`, and the caller's subfolder inside it. The record
    keeps `createdWorktree`/`createdBranch`, so Clean Up Session Worktrees offers it. For a delegate that fails to
    start, see the review fixes below.
  - `get_delegate_result` after a window reload answers the persisted turn state (`interrupted`: send it again).
  - The test API exposes the port as `delegation`.
- **Review fixes:**
  - Parallel `delegate` calls could all pass `sunbeam.delegation.maxRunning` (P2): a new delegate's turn is
    registered only after its launch. `VscodeDelegation.start` checks the cap and reserves a slot before anything
    is awaited (`runningFor` counts delegates still launching).
  - Two worktree delegates of one harness in the same minute picked the same branch (P2): branch names are
    reserved before `branchExists` is awaited, so a parallel call takes the next suffix.
  - A delegate started fresh on reconnect (#152) has a new id (P3): `DelegateSessions.currentId` follows it, the
    tools accept the old id, and a `running` answer gives the new one.
  - The caller's subfolder in a worktree used the recorded cwd against git's physical root (P3): the cwd is
    resolved first (a workspace opened through a symlink), and a folder the worktree lacks (untracked) falls back
    to the worktree's root.
  - The integration suite's teardown forgets callers and waits for their delegates instead of forgetting both (P3).
  - A worktree delegate that failed to launch left a worktree no record owned, which Clean Up Session Worktrees
    cannot list (P1). Like a failed New Session, the user is now asked whether to remove it (`Remove Worktree`:
    the worktree, never forced, and its branch, still at the source tip); the tool error says what happened. A
    delegate that started and was then closed (its caller closed meanwhile) keeps its record, so cleanup offers it.
    The rollback moved to `WorktreeService.rollBackNew`, shared with the New Session form.
  - A caller closed or archived while its delegate's worktree was created could still get the delegate (P1):
    `DelegateSessions.start` took the caller's state only after the worktree existed. `VscodeDelegation` takes it
    when the request comes in and passes it as `DelegateStart.callerConnected`; `start` refuses a caller that
    ended since, before launching, and the worktree goes through the same confirmed rollback.
  - `delegate` started its wait only once the launch (worktree, agent setup) was done, so a slow launch could use up
    the calling agent's MCP timeout before it had an id (P1). The wait budget now covers the whole call. A delegate
    still starting then is answered as `running` with `starting: true` and a `launch-N` id from a per-session
    `LaunchTracker` (`src/mcp/delegation/launches.ts`, like prompt proposals). `get_delegate_result` waits on it
    and then gives the delegate's own id; `continue` and `end_delegate` refuse it while starting and accept it
    after; a launch that failed meanwhile is reported by `get_delegate_result`.
  - Branch reservations were keyed by the checkout root, but linked worktrees of one repository have their own
    roots and share branch names (P2). They are keyed by the repository's common git directory
    (`WorktreeService.commonDir`), so callers in linked worktrees starting delegates in parallel get distinct
    branches.
  - `list_agents` reported a delegate's connection as `running` (P2): a `caller`-lifetime delegate between turns
    showed as running, a follow-up turn still reconnecting as idle. `running` now comes from the turn tracker
    (`DelegateSummary.turnRunning`), and `connected` reports the process separately.
- **Tests:** `test/unit/delegationMcp.test.ts` (tool rules on a fake port; a slow or failing launch and the shared
  wait budget; the group on the host, off at the next
  request and never for a delegate), `test/integration/delegateSessions.test.ts` (the port with the mock agent:
  in the caller's subfolder and in a new worktree, `keepsDelegateAlive`, `end`; parallel calls: the cap, distinct
  branches, an untracked folder; a failed launch with the worktree kept, then removed; the caller closed during
  worktree creation; callers in linked worktrees of one repository).

## #29 — Cross-harness delegation (PR A of 2: delegate sessions) 🚧

Branch: `feature/29-delegate-sessions` off `main`. Decisions are recorded on #29 (2026-12-11, two rounds). PR B adds
the `delegation` tool group on the built-in MCP server (`list_agents`, `delegate`, `continue`,
`get_delegate_result`, `end_delegate`), the settings (`sunbeam.mcp.delegation`, `sunbeam.delegation.waitSeconds`,
`lifetime`, `maxRunning`, `turnTimeoutMinutes`) and the worktree flag.

- **Model** (`src/model/DelegateSessions.ts`): `start` creates the delegate session (the caller's base ref; title
  from the request) and runs its first turn after the preset's startup commands; `continue` runs a follow-up turn,
  reconnecting first (a reconnect other than resumed/loaded fails the turn). A turn's result: state (`done`,
  `failed`, `cancelled`), the reply (`lastReply`), stop reason, error, files whose edit count grew (relative to the
  delegate's cwd), the cost difference of the agent's cumulative reports, and the duration. Lifetime `turn`
  (default) closes the process after each turn when the harness can resume or load
  (`SessionCapabilities.resume`); otherwise, and with `caller`, it stays alive. An optional turn timeout cancels
  the turn and says which setting did it.
- **Caller ends:** a caller that disconnects (closed, archived) cancels its delegates' running turns and closes live
  delegates; a caller that leaves the store (deleted, forgotten) takes its delegates with it, after a running turn
  settles. A delegate is forgotten only when a caller seen before is gone, since restore may add it first.
- **Reload:** `restore()` marks a running turn `interrupted` and never queues delegates for reconnecting;
  `reconnectAll` skips them. A caller that reconnects as a new session (#152) passes its delegates to the new id.
- **Panel and chat:** see the spec update above. Delegates are also left out of drag and drop, Archive All Idle,
  Close All, Run With… and the MCP `list_sessions` tool (so the UI control tools cannot rename or archive them).
  `DelegateSessions` is created at activation (defaults until PR B's settings) and exposed on the test API.
- **Fixes found on the way:**
  - `TranscriptCache.remove` now waits for a write already in progress; before, that write could finish after the
    delete and bring back a forgotten session's transcript file.
  - `SessionService.close` no longer writes the record back when the session was forgotten while its process
    stopped.
- **Review fixes:**
  - "Ask agent to fix" in a delegate's (or temporary session's) chat prompted it directly (P2). Findings there are
    not fixable now, and `ChatPanel.handle` refuses messages that prompt or reconfigure a session the user does
    not drive (`userDriven`: send, use prompt, fix finding, settings, mode, reconnect, archive): the webview is
    untrusted. The `sunbeam.changeSetting` command refuses them too, and their chat header settings are read-only.
  - Cancel Turn during a delegate's startup commands only ended that command; the rest and the caller's prompt still
    ran (P2). `SessionService.onDidRequestStop` (fired by `cancel` and `close`) marks the running turn cancelled,
    and `runStartup` takes a `shouldContinue` check. Close Session on a working delegate is reported as cancelled
    instead of failed (P3).
  - A delegate that never ran a prompt reconnected as a plain session (P3): `startFresh` keeps `delegate`, leaves
    the startup commands to the runner, and `DelegateSessions` moves the turn to the new id (the result carries it).
  - A delegate whose caller's row is hidden (archived toggle, filter) was hidden too (P3): it shows at the root now.
  - A follow-up turn on a resumed delegate sent the caller's prompt while the `rerunOnReconnect` startup commands
    (e.g. the Remote Control preset) still ran in the background (P1). `reconnect` takes `deferStartup`, and the
    runner awaits those commands with its cancellation check before the prompt.
  - A caller closed or deleted while its delegate launched left the delegate running its task (P1): the caller
    was already disconnected when the turn began, or never seen by the cleanup. `start` now records the caller and
    checks it again after the launch: the new delegate is closed (caller closed) or forgotten (caller gone), and
    `start` rejects before any startup command or prompt.
  - Ending a delegate (caller closed or deleted, `end`, turn timeout) waited for the agent to honour
    `session/cancel` without limit (P1). `DelegateSessions` now gives it a grace period (`cancelGraceMs`, 10 s by
    default, not a setting); then it shuts the process down and the turn settles as cancelled (the timeout keeps
    its message). The mock agent gained `ignoreCancel` and the `delegate-stuck` scenario.
  - Transcript cache writes of one session could overlap (P2): a second write replaced the first in `writing`, so
    `remove` waited only for the second and the first could recreate the file; both used the same `.tmp` path.
    Writes now form one chain per session, and `remove` and `flush` wait for all of it
    (`test/unit/modelParts.test.ts`).
  - A delegate reconnecting for a turn showed "working" without Cancel Turn (P2): the menu read the live ACP state.
    The row is `active` while its turn state is `running` too, and the panel's Cancel Turn on a delegate goes
    through `DelegateSessions.cancel`, which marks a turn cancelled before its session is connected. A turn
    cancelled during the reconnect ends the process that just started again.
- **Tests:** `test/unit/delegateSessions.test.ts` (mock agent: result fields, resume on `continue`, no-resume and
  caller lifetimes, caller close and delete, timeout, reload, cancel during startup, close mid-turn, fresh start,
  reconnect commands awaited before a follow-up, caller ending during launch, an agent that ignores the cancel,
  cancel while reconnecting; panel helpers), a delegate header case in `test/unit/chat.test.ts`, `test/integration/delegateSessions.test.ts`
  (tree nesting, menus, `reveal`, read-only chat, the host refusing a prompt from a delegate chat, caller close
  cancelling a turn). New mock scenarios `delegate-edit` and `delegate-no-resume`.

## #158 — Sunbeam MCP server: drive Sunbeam from chat (PR A of 2: UI control) 🚧

Branch: `feature/158-mcp-ui-control`. Decisions are recorded on #158 (2026-12-11, two rounds). PR B adds the
`sunbeam.mcp.configuration` group (MCP servers, harnesses and presets).

- **Tools** (`src/mcp/ui/uiTools.ts`; port `UiControlPort` in `uiControl.ts`, implemented by `VscodeUiControl`):
  - Prompt Library:
    - `list_prompts` (without text) and `get_prompt`.
    - `propose_prompt`: opens the Prompt Library editor prefilled. A new prompt needs a name and a body; a change
      keeps the fields it leaves out. `target` is `user` or `workspace`; the requested target is listed first.
      The call waits for Save (returns the id) or close (returns cancelled). If an editor for that prompt is already
      open, it answers with an error, so the user's unsaved edits are never replaced.
    - Closing the editor while Save is still writing (review finding P2) no longer reports cancelled: the panel keeps
      the in-flight save, and the proposal settles from its result (saved with the id, or cancelled when the write
      fails). Nothing is posted to a closed editor's webview.
    - Bounded wait (own review, P3): a call waits at most 45 seconds (`PROPOSAL_WAIT_MS`, below the common 60 s MCP
      client timeouts, e.g. Codex's default `tool_timeout_sec`). If the user has not decided by then, it answers
      `pending` with a `proposalId`; the editor stays open.
    - `get_prompt_proposal` waits up to 45 seconds again and reports saved, cancelled or still pending. A
      `ProposalTracker` per session registration (`src/mcp/ui/proposals.ts`) keeps open proposals and the last 20
      settled ones; a session only sees its own.
    - `delete_prompt`: always confirmed. A built-in is never deleted; an edited built-in is reset instead (also
      confirmed). Required prompts are refused.
  - Sessions (every top-level session in the window, not temporary ones):
    - `list_sessions`: archived sessions on request; the caller has `isCurrentSession`.
    - `rename_session` and `set_session_group`: this session by default.
    - `archive_session`: never the calling session (it would end the turn), and never the original of a calling
      temporary session (#134: closing the original cancels its runs; own review, P3). A running session or one
      waiting for input is archived only after confirmation, like the panel's Archive. Restoring asks nothing.
      Unlike the panel, no worktree cleanup is offered.
      Temporary runs count too (review finding P2): a session can be idle while a Run With… review or an Improve
      runs for it, and archiving it cancels them. `SessionInfo.temporaryRuns` comes from
      `TemporarySessions.runningFor`; `list_sessions` shows it as `runningTemporarySessions`, and the confirmation
      names the runs it cancels.
    - `open_session_chat` and `reveal_session` (Show in Session Info).
    - `start_session`: harness and preset are checked (an unknown one lists the choices). Then the New Session
      form opens with harness, preset, folder (default: the caller's), title and first prompt prefilled
      (`FormPrefill` gained `title` and `prompt`). The tool returns once the form is open; the user starts the
      session. A form the user already has open (being filled in, or creating a worktree) is never replaced: the
      tool answers with an error instead (own review, P2).
      The slot is reserved before the first await (review finding P1): building a form awaits file system and git
      lookups, so `isOpen` used to stay false meanwhile, and two concurrent opens could create two forms.
      `NewSessionForms` now marks an open as pending at once and gives each a generation. A newer open supersedes a
      pending one, which then shows nothing; a failed build releases the slot. Agents use `openIfNone`, which also
      refuses while a form is being built. A user's plain open waits for a form being built and reveals it.
  - Navigation, limited to the caller's roots (lexical check and `isAllowedPath` for symlinks): `open_file`
    (one-based line), `open_file_diff` (vs the caller's merge-base), `open_all_changes`, `open_branch_graph`.
    `open_all_changes` (review finding P1): git lists the whole repository's changes, so a session started in a
    subfolder would see its siblings. `LinkService.openAllChanges` takes a filter; the tool keeps a change only
    when its path, and for a rename also the original path, pass the same roots check. It reports how many
    changes it left out, and opens nothing when none remain.
    Navigation results say what opened (review finding P2). `LinkService.openFileDiff` returns `merge-base`,
    `agent-text`, `file` or `nothing`, and `openBranchGraph` / `openInBuiltInGraph` return `gitlens`, `builtin`,
    `unavailable` or `no-repository`. The tools answer with `opened` and a message, or a tool error when nothing
    opened. A file on neither side of the diff no longer opens two empty documents (a message says so, for the
    panels too). The "no commit graph" warning is no longer awaited, so the caller gets the outcome at once.
- **Calling session:** the host gets `caller()` per setup. Load and resume know the id; `session/new` fills it in
  when the answer arrives. Calls made before that get a "still starting" error.
- **Groups:** `BuiltinMcpHost` takes `groups()` (trust plus `sunbeam.mcp.ideContext` / `sunbeam.mcp.uiControl`). It
  reads them at every setup (no server is declared when all are off) and at every MCP request (the server is built
  per request), so turning a group off takes effect at the agent's next call. The UI port is bound late, because the
  views are created after the session service.
- **Tests:**
  - `test/unit/uiControlMcp.test.ts`: every tool against a fake port over the loopback server and stdio bridge,
    including the confirmation, cancel and refusal paths, and the groups read per request.
  - `test/integration/mcpUiControl.test.ts`: the mock agent (MCP over ACP, new step `callSunbeamToolFromPrompt`)
    proposes a prompt (editor prefilled, saved only on Save, cancelled on Cancel), deletes it (declined, then
    accepted), lists and renames sessions, opens a file inside and is refused outside the roots, and loses the
    tools when the setting is off.

## #158 — Sunbeam MCP server: drive Sunbeam from chat (PR B of 2: configuration) 🚧

Branch: `feature/158-mcp-configuration` off `main` (PR A merged as #166). Decisions are on #158; one was revised
2026-12-11: harness and preset changes go to user settings only, because VS Code replaces the whole
`sunbeam.harnesses` list per scope (a workspace write would hide every user harness there). MCP servers may also
go to workspace settings (`scope: "workspace"`, needs an open folder).

- **Tools** (`src/mcp/config/configTools.ts`; port `ConfigControlPort` in `configControl.ts`, implemented by
  `VscodeConfigControl` with `inspect` reads and Global/Workspace writes):
  - MCP servers: `list_mcp_servers` (user, workspace and per-harness servers; env and header names only, args and
    URLs through `redactSecrets`; `.mcp.json` servers are not listed or edited), `set_mcp_server` (add or change;
    when the transport stays the same, omitted fields keep their value; entries are validated with
    `parseMcpServers`; the name `sunbeam` is reserved), `remove_mcp_server` (a server in the other scope is named
    in the error).
  - Harnesses: `list_harnesses` (launch command, env names, presets, which have a user-settings entry),
    `set_harness` (a new Custom command harness needs an id and a command; a built-in is changed as an override;
    a harness defined only in workspace settings is refused), `remove_harness` (custom: gone; built-in: back to its
    defaults, listing what its entry held).
  - Start presets: `set_start_preset` (validated with `parseStartPresets`; one with a built-in preset's id replaces
    it), `remove_start_preset` (only presets in user settings; built-ins cannot be removed).
- **Confirmation:** every write and removal asks first (`Prompter.confirm`). The dialog shows everything the change
  sets: the command line (args quoted when needed) or URL, env and header values, a built-in harness's argument and
  env overrides, a preset's config options, startup commands and full `_meta`; for a change, also what is there now.
  Values cannot be hidden (review finding P1): new values have passed the secret checks, and a non-secret one can
  still run code (`NODE_OPTIONS`, `LD_PRELOAD`) or change agent options (`_meta`). Only secrets the user typed into
  the settings are masked (`shownValue`, `shownArgs`), in dialogs and listings.
  Preset dialogs (review finding P0) list each startup command with its reconnect behavior (sent once, or again
  after every reconnect) and show the full proposed `_meta` as JSON, never cut off. They no longer use the protocol
  log formatter, which masked every `env` and `headers` value inside `_meta` and truncated it. A string there, or
  in config options and startup commands, is masked only when it is unchanged from the user's settings.
 When the workspace sets its own
  `sunbeam.harnesses`, harness and preset dialogs say the change does not apply in this workspace. Declining answers
  `{ ok: false, cancelled: true }` and writes nothing; an unchanged value is reported without asking.
- **Workspace and user entries of one name** (review finding P1): VS Code merges object settings deeply
  (verified with VS Code 1.150 in the integration test), so a workspace server entry inherited the `args`, `env`
  and `headers` it did not set from the user entry of that name. The command then launched with values that no
  dialog had shown together. Sunbeam now reads both scopes with `inspect` and layers them by whole entry
  (`layerMcpServerSettings`; `McpServerSettings.resolve`), so the entry the dialog previews is the entry that runs.
  Dialogs also say when the other scope has the name: a workspace entry replaces the user one, removing it brings
  the user entry back (shown), or the workspace entry overrides (or turns off) a user change here. This changes
  behavior for hand-written settings that relied on the deep merge; they now need the full entry in the workspace.
- **Transport of an existing server** (review finding P1): a URL without `type` used to select http before the
  existing transport was considered, so a URL edit turned an sse server into http and dropped its headers. An
  existing server now keeps its transport unless `type` changes it; fields of the other kind (a `url` for a stdio
  server, a `command` for a remote one) without `type` are refused instead of guessed. Only a new server's transport
  is inferred (`url` → http, else stdio). Switching between http and sse keeps `url` and `headers`; switching between
  stdio and remote starts from the given fields only.
- **Duplicate ids** (review finding P2): the registry uses the last user entry with a trimmed id
  (`buildHarnessDefinitions`), and the last preset with an id (`mergePresets`), while the tools edited the first.
  So a write could succeed and change nothing that runs. The tools now look up the last entry, as the registry does,
  and refuse to change a harness or preset whose id appears more than once, before the dialog and again before
  writing. Editing only the last copy would leave the stale one behind, and removing it would bring that one back.
- **Concurrent changes** (review finding P2): writes from all sessions run one at a time, and each re-reads the
  setting after the confirmation. It writes only when the target entry is still what the user was shown (else a
  tool error asks the agent to read again), and replaces only that entry, so other entries changed meanwhile stay.
- **Secrets** (`src/mcp/config/configSecrets.ts`): in MCP server entries and harness launches, where Sunbeam expands
  `${env:NAME}`, a value under a secret-looking name (env, header, the argument after a `--token`-style flag) must
  be such a template, optionally after a scheme word (`Bearer …`); any other value or URL with a token shape or
  `name=secret` text is refused. Refusals name the field, never the value, and happen before the confirmation.
- **Presets hold no secrets** (review finding P1): `resolveStartOptions` passes `_meta`, config options and startup
  command text to the agent as stored; nothing expands `${env:…}` there, so the agent got the placeholder text. The
  checks used to require templates in those fields too. They now refuse any `${env:…}` template, any value under a
  secret-looking name, and secret-looking text in presets, and point to the harness's `env` (`set_harness`) instead.
  Expanding presets was not chosen: a startup command is sent as a prompt, so an expanded secret would be stored in
  the transcript, and config option values in the session state.
- **Hand-written templates are reported** (#168): the MCP setting tools refuse `${env:…}`, but a setting written by
  hand (or carried forward unchanged) was never checked. `parseStartOptions` now warns through the existing `warn`
  path for every `${env:…}` in `meta` (nested), `configOptions` and `startupCommands` (string or `{ text }`), naming
  the harness, the preset (if any) and the field, never the value, and pointing at the harness `env` setting. The
  value is still passed through unchanged — a warning, not a behavior change — and each settings change warns once.
  These warnings have their own callback (`warnKept`, by default `warn`): `set_start_preset` refuses invalid parts but
  not a template the user wrote, so such a preset can still be changed; new templates are refused as before. The
  Manage Harnesses form likewise saves presets that hold a template.
- **Protocol log:** `formatPayload` now runs `redactSecrets` over every string in the payload, so a token inside an
  argument, URL or prompt text is redacted in trace output too. It runs per string (review finding P3): over the
  serialized JSON, its `name: value` rule also redacted `idempotencyKey`. `redact()` also masks the array element
  after a `--token` style flag (`SECRET_FLAG`, now in `redact.ts`; review finding P2), which has no token shape.
- **Secrets already in the settings** (review finding P3): a secret the user typed themselves does not block changing
  something else in that entry. Each check takes the field's current settings value and skips only a value carried
  forward unchanged (same place, same text); every changed value is checked. The first version compared the
  problem messages instead, which name the field but not the value, so replacing a typed secret with another literal
  in the same field passed (review finding P0). A value that moved (an argument at another index) is checked again.
- **Workspace harness lists** (review finding P3): a user harness hidden from the registry by a workspace list is
  still found by `set_harness` (reported as a change) and `set_start_preset`.
- **Groups:** `groups()` gained `configuration` (trust plus `sunbeam.mcp.configuration`); the port is bound at
  activation (it needs only settings, the registry and the prompter).
- **Tests:** `test/unit/configSecrets.test.ts`; `test/unit/configMcp.test.ts` (every tool against a fake port:
  confirmation text, cancel, refusals, scopes, merge rules); `test/integration/mcpConfiguration.test.ts` (mock
  agent: declined then accepted `set_mcp_server` writing user settings, a refused token absent from the trace log,
  the group turned off). The MCP test client moved to `test/support/mcpClient.ts`.

## #66 — Built-in Sunbeam MCP server with IDE context tools (PR B of 2) 🚧

Branch: `feature/66-mcp-ide-server`, stacked on PR A (#161). Decisions are recorded on #66 (2026-12-11): all three
transports; all four tools; terminal runs scoped to session roots; output redacted, on with the group.

- **Verified 2026-12-11:** `@modelcontextprotocol/server` 2.5.0 (new dependency; the ACP SDK's optional peer
  `^2.4.0`) implements MCP 2026-07-28. Its `createMcpHandler` also serves 2025-era clients without sessions
  (`legacy: 'stateless'`). Modern HTTP requests must mirror the envelope in headers (`MCP-Protocol-Version`,
  `Mcp-Method`, `Mcp-Name`). The ACP SDK's MCP-over-ACP binding (`McpOverAcpProvider`, `fromMcpServer`) supports
  MCP 2026-07-28 only and exists for v1 only (unstable `mcpCapabilities.acp`); v2 in SDK 2.13.2 has no `acp`.
  The ACP SDK's `mcp-http` bridge is agent-side (it exposes ACP-declared servers over HTTP), so it is not used.
- **VS Code API:** terminal output is not readable on the stable API (`onDidWriteTerminalData` is proposed). Runs
  come from shell integration (`onDidStartTerminalShellExecution` + `execution.read()`), so only commands started
  after Sunbeam activated, in terminals with shell integration, are seen. The last 50 are kept, each with a
  20,000-character tail and escape sequences removed.
- **Tools** (`src/mcp/ide/`, all read-only, one-based positions):
  - `get_diagnostics`: `path`, `minSeverity` and `limit` (default 200); most severe first.
  - `get_active_editor`: path, language, dirty state, selections plus text (capped at 20,000 characters). While
    focus is in a webview (the Sunbeam chat), it falls back to the last focused text editor if that is still
    visible.
  - `get_open_editors`: tabs with a file in the roots.
  - `get_terminal_output`: `limit` (default 5, at most 20) newest runs whose cwd is in the roots; command line
    and output pass through `redactSecrets`.
  - Paths outside the session's roots are refused with a tool error.
- **Symlinks (review finding P0 on #163):** every tool result (diagnostic and editor paths, terminal cwds) must
  also pass `isAllowedPath` (`src/util/roots.ts`, the check `fs/*` requests use) before the lexical scoping.
  `isAllowedPath` resolves symlinks in the path and the roots, so a file opened through a symlink inside a root
  that points outside it is dropped. `keepInRealRoots` checks each distinct path once per tool call; a check
  that fails drops the item.
- **Names starting with two dots (review finding P3 on #163):** containment (`isWithinRoots`, which `fs/*`
  requests and `isAllowedPath` use, and the IDE tool scoping) now goes through `leavesBase` in `src/util/roots.ts`.
  Only `..`, `..` plus the platform separator, or an absolute path leave a root, so `..fixtures/a.ts` stays inside.
  The same pattern elsewhere in the extension is #165.
- **Terminal redaction (review finding P0 on #163):**
  - **Quoted values:** the shared `redactText` now handles quoted values: `TOKEN="…"`, `KEY='…'`,
    `password: "…"`, escaped quotes inside, values left unterminated by a cut, and JSON-escaped `\"` as in
    protocol log payloads. It keeps the quotes around the marker. This also improves the protocol log, stderr
    and transcripts.
    The closing quote is checked before escapes, so a JSON-escaped `\"` ends the value; only the value is
    replaced, not the rest of the log line (own review, P3).
  - **Private keys:** `redactSecrets` also catches private-key bodies whose `BEGIN` or `END` line is missing.
  - **Order:** the recorder keeps raw output (escapes included, 40,000 characters) trimmed only at line starts
    (`\n` or `\r`; an over-long single line is dropped). Each tool call removes escapes, redacts the whole
    text and only then cuts the 20,000-character tail, so a cut cannot separate a secret's name from its value.
- **Transport per setup** (`BuiltinMcpHost`): MCP over ACP when advertised, else loopback HTTP when `http` is
  advertised, else stdio (baseline on v1).
  - **MCP over ACP:** the v1 driver serves `mcp/message` (unstable, so it goes through the parser overload of
    `onRequest`).
  - **Loopback HTTP** (`LoopbackMcpServer`): one `127.0.0.1` listener per window on a random port. Each
    registration gets its own UUID route and a 256-bit bearer token, compared in constant time. Requests with a
    foreign `Host` or any `Origin` are refused.
  - **stdio bridge** (`dist/mcpBridge.js`, 2 KB): VS Code's runtime with `ELECTRON_RUN_AS_NODE=1` relays
    newline-delimited JSON-RPC to that endpoint. URL and token travel in `env`, so the protocol log redacts them.
    Headers (review finding P1 on #163): a 2026-07-28 message names its version in
    `params._meta["io.modelcontextprotocol/protocolVersion"]`; the bridge mirrors it into `MCP-Protocol-Version`,
    adds `Mcp-Method`, and `Mcp-Name` for `tools/call`, `prompts/get`, `resources/read` and `tasks/*` (Base64
    sentinel for values that are not plain visible ASCII). Any other message is 2025-era traffic and carries the
    version negotiated in `initialize`, as before. `Mcp-Param-*` headers are not derived: no Sunbeam tool declares
    `x-mcp-header`.
    A line that is valid JSON but no message (`null`, a number, a string) is answered with `-32600`, and a failing
    relay is caught, so one bad line cannot end the bridge (own review, P3).
- **Lifecycle and safety:**
  - A loopback listener that fails to start is not cached: the next setup tries again (own review, P3).
  - Registrations are disposed when the connection disconnects (one agent process per session). The host checks
    the connection again after subscribing: an agent that exits while the loopback listener binds has already
    fired its disconnect, so the route is disposed at once and no server is declared (review finding P2 on #163).
  - The host is skipped unless the workspace is trusted and `sunbeam.mcp.ideContext` is on, both read at every
    setup.
  - A configured server named `sunbeam` is dropped with a warning (names must be unique).
- **Implementation choices:**
  - Server name `sunbeam`; #29 and #158 add their groups to the same server.
  - The MCP SDK's CJS and ESM typings differ nominally; esbuild bundles one copy. One commented cast sits where
    the factory meets `fromMcpServer`, and one where the unstable `acp` declaration enters the stable v1 request
    type.
  - Bundle: production `dist/extension.js` 967 KB (budget 2 MB). New budget: `dist/mcpBridge.js` 32 KB.
    THIRD_PARTY_NOTICES regenerated (+ MCP core/server, `@opentelemetry/api`).
- **Tests:** `test/unit/builtinMcp.test.ts`:
  - scoping (paths, diagnostics, editors, terminal runs, redaction);
  - loopback auth (token, route, Host, Origin, dispose);
  - the bridge (2025-era initialize, and 2026-07-28 requests without it: tools/list and tools/call against the
    loopback server; the derived headers);
  - end to end: the mock agent calls `get_diagnostics` through `SessionService` over acp, http and stdio, the
    outside-roots refusal, tokens redacted in the protocol log, and nothing declared when off.

  The mock agent gained `mcp.acp` and a `callSunbeamTool` step.
- **Not verified with real agents yet:** Claude Agent ACP (MCP over ACP) and codex-acp (http/stdio). Opt-in
  check: `npm run test:real-agent` (#9).

## #66 — MCP servers on session setup (PR A of 2) 🚧

Branch: `feature/66-mcp-servers`. PR A passes configured MCP servers. PR B (built-in Sunbeam MCP server with IDE
context tools, shared host for #29 and #158) follows. Decisions are recorded on #66 (2026-12-11).

- **Verified 2026-12-11 (SDK 2.13.2):** v1 `McpServer` is stdio (no `type`; `args`, `env` required), `http`, `sse`
  (`headers` required), plus unstable `acp`. Capabilities are in `agentCapabilities.mcpCapabilities.{http,sse}`, and
  stdio is baseline. v2 has `stdio`/`http` only (each typed, `args`/`env`/`headers` optional, stdio `command` must be
  absolute) under `capabilities.session.mcp`, both opt-in. The SDK's MCP-over-ACP helper (`fromMcpServer`) needs the
  optional peer `@modelcontextprotocol/server`, which is not installed yet (PR B).
- **Sources and precedence:** `.mcp.json` in the session folder < `sunbeam.mcpServers` (user + workspace, merged
  by VS Code) < `sunbeam.harnesses[].mcpServers`. A `null` entry removes a name. `.mcp.json` is skipped for
  `claude-agent` (it loads it natively) unless `readMcpJson: true`, and `readMcpJson: false` turns it off for others.
- **Variables:** settings use the harness templates (`${env:NAME}`, `${userHome}`, `${workspaceFolder}`,
  `${cwd}`); `.mcp.json` uses Claude Code's `${VAR}` / `${VAR:-default}`. Values sent are redacted in the
  protocol log (the existing `env`/`headers` rule; covered end to end at `trace` level).
- **Absolute stdio commands:** ACP requires them. A bare name is looked up on PATH (fully qualified entries only, as
  for `agy`; Windows tries `.exe`, `.cmd`, `.bat`, so `npx` works). A path with a separator resolves against the
  session folder. A bare name that is not found skips the server. `findExecutable` gained `windowsExtensions`.
- **`.mcp.json` approval (review finding P0 on #161):** the file is part of the repository, and the session folder
  may lie outside the trusted VS Code workspace. Its servers are therefore passed only after the user approves that
  file's content.
  - A modal lists each server's command/args or URL, env and header keys, and the `${VAR}`s it would read
    (unexpanded).
  - The decision is kept in `globalState`, keyed by `.mcp.json` in the session folder's canonical path and the
    SHA-256 of the canonical JSON of its `mcpServers`, so any change asks again.
  - Only the folder is resolved, never the file (review finding P1 on #161): servers run from the session folder
    (relative commands, `npx` with the folder's `node_modules`), so a `.mcp.json` symlinked to a file approved in
    another folder is asked about again. A session folder reached through a symlink is the same folder.
  - Declining (or closing the dialog) is remembered until the content changes, and nothing from the file is used.
  - Concurrent setups (reconnects after a reload) share one question per file and content.
  - `Sunbeam: Reset MCP Server Approvals` forgets all decisions.
  - **User decisions (2026-12-11):** per file (not per server); remember declines; ask during automatic reconnects
    too.
  - Settings servers (`sunbeam.mcpServers`, harness entries) need no approval: user settings are the user's own,
    and workspace settings are covered by workspace trust.
- **Filtering:** `SessionService.mcpServersFor` drops servers whose transport the agent does not advertise. Each
  skip is logged as a warning, and `McpServerSettings` shows one notification per harness, server and reason per
  window (with Open Settings). Session start never fails because of MCP configuration.
- **Implementation choices:**
  - Servers are resolved again on every setup, so a reconnect sends the current configuration.
  - `.mcp.json` is read from the session's cwd, so a worktree session reads the worktree's copy.
  - Invalid entries are warned about once per window in the extension log and left out. They are not validated
    when settings change.
- **Tests:** `test/unit/mcpServers.test.ts` covers parsing, merging, variables, resolution (fake fs/PATH, Windows
  `.cmd`), v1/v2 wire shapes, and SessionService against the mock agent (v1 and v2: new and resume, skipped SSE,
  no capabilities, traffic-log redaction). The mock agent gained `mcp` capabilities, `-32602` validation of
  `mcpServers` and a `sayMcpServers` step.
- **Follow-ups:** UI (Add MCP Server QuickPick, per-session picker) → #159. Built-in server → #66 PR B.

## #150 — Antigravity: prefer the local `agy acp` ✅

Branch: `feature/150-agy-acp`. The ACP Registry's `antigravity-acp` is still 1.5.2 (`agy_acp_server.par`, 3 slash
commands, `authenticate` on every connection). The Antigravity CLI 1.5.26 ships `agy acp` with 13 commands and
skills, and reuses the CLI login (verified 2026-12-10: `initialize` + `session/new` without `authenticate`, v1).

- `BuiltinHarness.localCli` (data, overview D3): Antigravity → `agy`, args `acp`, probe `acp --help`, home dir
  `.local/bin`. `harness/localCli.ts` finds it (PATH, then the home dirs; `agy.exe` on Windows) and runs the probe.
  `HarnessRegistry.refresh` detects alongside the registry load (window load, Refresh Registry, registry URL
  change) and logs the CLI it uses; `rebuild` passes the result to `buildHarnessDefinitions`.
- **Probe deadline (review finding):** `probeCommand` spawns with `stdio: 'ignore'` and settles on `exit` or at a
  hard 5 s deadline, when the CLI is killed with SIGKILL and counts as failed. `execFile`'s timeout only sent
  SIGTERM and waited for the pipes to close, so a CLI that ignored it could stall the refresh indefinitely.
- A detected CLI gives the harness `source: 'local'` and is launched for new sessions instead of the registry; it also
  works offline and on platforms with no registry binary (Windows). The registry metadata stays, without
  `distributionKind`; Show Harnesses hides the registry version for a local harness.
- **Workspace Trust (review finding):** the probe runs an executable found on PATH, so detection is skipped in
  Restricted Mode (like every agent launch) and runs when trust is granted (`onDidGrantWorkspaceTrust` → rebuild).
  Only the newest detection's result is kept.
- **Fully qualified PATH entries only (review findings):** relative entries (`.`, `node_modules/.bin`) and, on
  Windows, drive-relative ones (`\tools`, `C:tools`) are skipped rather than resolved against the extension host's
  working directory: the probe and the agent launch run in different directories, and that directory may be the
  untrusted workspace. The stored command is always absolute.
- **Implementation choices:**
  - Detection runs per registry refresh (and trust grant), not per settings change; installing `agy` takes effect
    after a reload or Refresh Registry.
- **Per-session implementation (review finding):** `agy acp` and the registry binary keep separate session stores
  (`~/.gemini/antigravity-cli` vs `antigravity-acp`), so installing `agy` must not strand older sessions.
  - The resolved harness keeps the registry option as `registryFallback` next to the preferred local launch;
    `launchVariant` says which one `launch`/`install` start (`registry` for built-ins with a local CLI that is not
    installed). A settings `command` clears both and wins for every session; partial settings apply to both.
  - `ConnectionManager.connect(…, variant)` picks the implementation (`withLaunchVariant`) and the connection
    carries it; new sessions record it as `SessionRecord.launchVariant`, and reconnects ask for that one.
  - Older records (no `launchVariant`) reconnect with the preferred launch; if the local CLI refuses the
    resume/load (JSON-RPC error), the registry binary is tried once in the same attempt (installed first if needed)
    before #152 keeps the failure. A successful reconnect records the variant that worked.
  - If the recorded `local` CLI is no longer installed, the registry binary is launched; its refusal is kept (#152).
- **Gate (2026-12-10):** `npm run check:full` passed (467 unit, 161 integration, VSIX smoke).

## #152 — Codex session with no turns cannot be reconnected ✅

Branch: `feature/152-reconnect-empty-sessions`. A Codex session closed before its first prompt failed every reconnect
with `-32603 Internal error`, on every window load and Open Chat. codex-acp 2.13.0 writes its rollout
(`~/.codex/sessions/…/rollout-…-<id>.jsonl`) only at the first turn, so `session/resume` has nothing to load; the
real reason was only in `error.data.details` ("no rollout found for thread id …"), which Sunbeam did not log.

- **Error data:** `errorMessage` appends a short, redacted `data.details` / `data.message` (or a string `data`); the
  protocol log's one-line summary adds it in parentheses.
- **Never prompted:** `startSession` records `neverPrompted: true`; the first `prompt` clears it (startup commands
  go through `prompt`, so they count). `doReconnect` of such a session skips resume/load and runs `session/new` on
  the launched agent (`startFresh`). The new session takes the old one's title override, `fixedTitle`, agent title,
  group, archive state, preset, folders and origin (base ref, extension-created worktree); the old record and its
  cache are forgotten. `onDidReplaceSession` moves the chat tab, the Sessions panel position (manual order) and the
  selection to the new session. Outcome `startedFresh`.
- **Remembered failures:** a resume/load that fails with a JSON-RPC error code sets `reconnectFailed`. A launch
  failure or a crash (no code) is not remembered, since it may work next time. `restore` shows the failure at once
  and does not mark the session for reconnect on first Open Chat; `reconnectAll({ auto: true })` (window load,
  workspace trust) skips it; the Reconnect All command and Reconnect still try. A successful reconnect clears it.
  The banner says Sunbeam will not retry and adds Start new session here (`sunbeam.newSessionFromSession`) and Archive.
- **Implementation choices:**
  - Older records have no `neverPrompted` and count as prompted: a cache or transcript cannot tell an empty session
    from an imported one (a v1 resume replays nothing). Such a session (like the one reported) gets the banner
    with Start new session here instead of an automatic fresh start.
  - Config option values changed in the empty session (for example the model) are not persisted, so the fresh
    session starts with the preset's values.
- Mock agent: `resumeError` (codex-like `-32603` with `data.details`), scenario `reconnect-no-rollout`.
- **Gate (2026-12-10):** `npm run check:full` passed (460 unit, 161 integration, VSIX smoke).

## #109 — Flaky Git integration test: "an empty list after push" ✅

Branch: `feature/109-untracked-via-cli`. `GitService.branchChanges` took untracked files from the Git extension's
repository state. In VS Code 1.149 the Git extension re-reads the status after a file change only once the window
has focus (`whenIdleAndFocused`). It drops the change completely when one of its operations is running (`Skip running
git status because an operation is running`). `git push` touches neither HEAD nor index, so our `.git/{HEAD,index}`
watcher does not run a status either. In a background test window the deleted `on-base/new.txt` stayed listed as
`U`. Branch changes now read untracked files from git (`git ls-files -z --others --exclude-standard`, parsed by
`parseUntracked` in `src/git/mergeBase.ts`), as overview §5 describes. They fall back to the Git extension's state
only when git cannot run. They are listed whatever `git.untrackedChanges` says, including `"hidden"`, which now
controls only the Source Control view (user decision). The test now checks the list right after the delete, without
polling. Before the fix that check failed every time; the old wait passed or failed depending on focus.
Scope: the untracked list only. The merge-base still followed the Git extension's HEAD and upstream state; the
upstream now comes from git (#170).

- **Gate (2026-12-10):** the Git suite passed 10 consecutive runs alone (`MOCHA_GREP="Git integration"`);
  `npm run check:full` passed (456 unit, 160 integration).

## #143 — Flaky Search Sessions setup ✅

Branch: `feature/143-search-sessions-flake`. The `before all` hook timed out on "turn 1 finished" after 15 s, but a
`chat-scroll` turn streams in well under a second, so the timeout was not the limit: either the chat tab was hidden
(the webview is destroyed when hidden, `retainContextWhenHidden: false`, and `reloading()` clears the rendered report
until it is shown again) or the test click was dropped (`testClick` is acknowledged even when the click does
nothing). The setup only needs three turns in the transcript, so it now sends them with `api.sessions.prompt`, waits
for `idle` in the store, then opens the chat and waits until it renders the three replies (user decision). If a
setup wait times out, the error adds the session state, transcript size, whether the chat is open and visible, and
the rendered item count; each prompt has a 15 s deadline, so a stalled response reports the same.
Scope: this suite only; #39 keeps its composer-driven turns.

- **Gate (2026-12-10):** the suite passed 10 consecutive runs alone (`MOCHA_GREP="Search Sessions"`) with one
  `yes` process per CPU running (load average ~16); `npm run check:full` passed (455 unit, 160 integration).

## #146 — Prompt Library view grouped by source ✅

Branch: `feature/146-prompt-library-grouping`. Requirements and decisions (user, recorded in #146).

- **Decisions (user):** groups Built-in, User, Repository (the existing word for workspace prompts), then a separate
  Not used group for ignored repository files; empty groups hidden; grouped by default; one title-bar toggle,
  remembered per workspace (`workspaceState` key `sunbeam.prompts.grouped`, like the Sessions view's group-by).
- **Implementation choices:** grouping is pure (`promptGroups` in `src/prompts/presentation.ts`). The toggle is two
  commands, `sunbeam.prompts.groupBySource` (`list-tree`) and `sunbeam.prompts.showAsList` (`list-flat`), swapped by
  the context key `sunbeam.prompts.grouped`, as in VS Code's own tree/list toggles. Groups start expanded with stable
  ids (`group:<source>`) so VS Code keeps their collapse state; a group's description is its row count. Edited
  built-ins and shadowed user-level prompts stay in their own group; a repository prompt replacing a built-in is in
  Repository. Grouped rows drop the plain source tag (`edited` stays); the flat list is unchanged.
- **Tests:** unit (group order, hidden empty groups, shadowing, row tags); integration (default grouped, toggle both
  ways, persisted value, Not used group).

## #142 — Sessions panel requires_action test failed when run alone ✅

Branch: `feature/142-sessions-panel-requires-action`. The test was at fault, not the roll-up. `MOCHA_GREP="Sessions
panel"` also runs two infoPanel tests (their titles mention the Sessions panel), whose `basic-v1`/`basic-v2` sessions
announce a subagent `child-1`. The `panel-child` scenario used the same ID, so the store kept the infoPanel node
(disconnected → `unknown`) and ignored the new announcement, as designed for colliding ACP IDs (#20). Why the full
run usually passed was not pinned down (suites in between change the store); the cause is gone either way. The
scenario now uses `panel-child-1`, and the test also asserts that the subagent belongs to the new session.

- **Gate (2026-12-10):** the suite passed 4 consecutive runs alone (`MOCHA_GREP="Sessions panel"`). `npm run check:full`:
  455 unit passed, 159 of 160 integration passed (this test included); the one failure was the known git merge-base
  flake (#109), which passed when rerun alone.

## #59 — Chat: image paste, drag-and-drop and inline images ✅

Branch: `feature/59-image-attachments`. Requirements and decisions: #59 and its comment of 2026-12-10.

- **Decisions (user):** an agent without image support refuses images at attach time with a notice (nothing is
  dropped silently); resize to 2000 px, then a 5 MB cap, 10 images per prompt; the transcript cache stores
  placeholders (type and size), not image data; clicking an image opens it in VS Code's image preview; Explorer drops
  attach image files as images and other files as file references; sent prompts show their images as thumbnails.
- **Verified (2026-12-10) in `@agentclientprotocol/sdk`:** `ImageContent` is `{ data, mimeType, uri?, annotations? }`
  in v1 and v2 (v2 types `mimeType` as `MediaType`, a string). The drivers pass `PromptBlock`s through unchanged, so
  no adapter change was needed. The capability is v1 `promptCapabilities.image` / v2 `session.prompt.image` (already
  parsed as `promptImage`).
- **Model:** `PromptAttachment.image` (`{ data, mimeType }`, `uri` empty for a pasted image). `promptContent` (now
  exported and pure) turns it into an `image` block; if the agent does not accept images it leaves them out and a
  warning notice says so (fallback only: the composer refuses them first). `SessionCapabilities.images` carries the
  capability to the UI. Agent image blocks are message attachments without `[image]` text. `cacheSnapshot` drops the
  `data` of image blocks (also inside tool call `content` wrappers) and records `bytes`.
- **Size limit (review finding, 2026-12-10):** the 5 MB cap is measured on the base64 string, not the decoded bytes,
  so about 3.75 MB of image data fits (`MAX_IMAGE_BASE64`, `fitsImageLimit`). Verified in the vision docs
  (platform.claude.com, 2026-12-10): "The maximum size per image is 10 MB (base64-encoded) on the Claude API and
  Claude Models on Google Cloud (Google managed). 5 MB (base64-encoded) on Amazon Bedrock." Sunbeam does not know
  which backend an agent uses (Claude Agent can run on Bedrock), so it keeps the stricter 5 MB. Before, a 3.75–5 MB
  image passed every check and the agent's request failed.
- **Composer:** the webview decodes images with `createImageBitmap`, resizes on a canvas and sends `attachImage`; the
  host checks capability, count, type, base64 and size again (`imageAttachmentProblem`). Images already within limits
  are sent unchanged (a GIF keeps its animation; a resized GIF becomes PNG). Explorer and tab drags arrive as
  `application/vnd.code.uri-list` or `text/uri-list`: the host reads image files (refused over 40 MB before reading)
  and hands them back (`prepareImage`) for the same resize path. Notices show under the composer for 8 s.
- **Rendering:** chat items are compared as JSON on every update, so they carry `ImageView { mimeType, key?, bytes? }`
  instead of data. `ImageRegistry` (shared by all panels) keys image blocks by content (`img-<type>-<sha256 prefix>`,
  hashed once per block object) and holds them weakly. Each panel sends an image's data once (`images` message)
  before the items that show it; the same message lists keys no item shows any more (`drop`), and a snapshot resets
  the webview's image data (`reset`), so the webview holds one copy per distinct image the chat shows. A block
  without data, or of a type that is not accepted, shows a placeholder. Opening writes the image to
  `<tmpdir>/sunbeam-images/<sha256 prefix>.<ext>` and runs `vscode.open` (since #145: the private folder of #187).
- **Re-sent images (review finding, 2026-12-10):** keys used to follow block object identity, so a `tool_call_update`
  or v2 message upsert re-sending the same image got a new key, changed the item and sent the data again, and the
  webview never dropped old copies. Keys now follow the content and the webview prunes unused data; the v1 mock
  scenario re-sends its screenshot and the integration test checks one copy per distinct image.
- **Restored drafts (review finding, 2026-12-10):** queued prompts handed back to the composer (Stop, disconnect,
  Edit) put their images through `imageAttachmentProblem` like pasted ones: at most 10, and only if the agent still
  accepts images; the rest are dropped with a notice (`N images were not put back: …`). Capabilities survive a
  disconnect and drafts live only in memory, so the last known capability is always there.
- **Small decisions (Claude):** paste keeps the clipboard's text when it has both text and an image (e.g. copied
  from a browser) and attaches the image too. Replaced in #145: text only, `Shift+Cmd/Ctrl+V` for the images.
- **Not verified by eye:** dropping from Finder or the Explorer in a real window (VS Code may need Shift held to drop
  into a webview instead of opening the file); thumbnails and inline images in Light+, Dark+ and high contrast.
- **Tests:** unit `images.test.ts` (image blocks and capability fallback, base64 sizes, cache stripping, adapter
  attachments, validation, shared helpers, the registry, chat items with keys and placeholders, webview message
  parsing); integration `chatImages.test.ts` against new mock scenarios `images-v1`, `images-v2`, `images-none`:
  paste and drop make thumbnail chips, a 2500 px PNG arrives as 2000 px, the agent receives image blocks (mock step
  `sayPromptBlocks` reads PNG sizes from the header), images render inline and open in an editor, Explorer drops make
  an image block with its URI plus a resource link, an agent without image support shows the notice, and the v2
  `user_message` echo shows the image. Test-mode `testPaste` / `testDrop` dispatch real paste and drop events.
- **Gate (2026-12-10):** `npm run check`, all 447 unit tests, `package:check` and `package:smoke` pass. Two full
  `check:full` runs each had integration timeouts in different suites (2 and 4 of ~157), none in the image suite: the
  first time Search Sessions and shell changes, the second time git merge-base (#109), shell "setting off" (#137) and
  two Sessions panel tests. Each passed when rerun on its own or together with `chatImages`. The Sessions panel
  suite run alone fails "a child's requires_action shows on the parent row" on `main` too (#142); Search Sessions
  is #143.

## #140 — Badged prompt icons ✅

Branch: `feature/prompt-badge-icons`. Requirements and decisions: #140 and its comment of 2026-12-10.

- **Decisions (user):** a 4-point sparkle badge at the top right, Improve's base glyph `wand`; toolchain `paper` +
  `svgicons2svgfont` + `svg2ttf` + `ttf2woff` (devDependencies, build-time only), `opentype.js` for the tests; one
  `.woff` for both the native icons and the webviews; no extras (monochrome, tooltips unchanged); the Review
  QuickPick choices are badged too.
- **Generator:** `node scripts/gen-prompt-icons.mjs` reads the codicon SVGs from `@vscode/codicons`, unites each
  glyph's paths, cuts a gap around the badge, drops specks under 0.8 square units the cut leaves, adds the sparkle and
  writes the font plus the generated `promptIcons.ts` (codepoints) and `promptIcons.css` (`@font-face` and
  `.prompt-icon-<base>::before`). The output is deterministic (`svg2ttf` `ts: 0`), so a rerun without changes leaves
  the committed files identical. `--preview <dir>` also writes each glyph as SVG. Codepoints are Private Use Area
  `U+E000…` and append-only: a new icon gets the next one; never renumber. Font metrics follow the codicon font
  (ascent = em, descent 0), so a badged icon sits where its codicon would.
- **Node.js 22 (review finding, 2026-12-10):** `svgicons2svgfont` is pinned to `^15.0.1`. Version 16 and the
  `svg-pathdata` and `yerror` versions it pulls in declare `engines.node >=24.14.0`, so a clean `npm ci` with
  `engine-strict` failed on Node.js 22 although ordinary builds never run the generator. Version 15 (`>=20.11.1`)
  produces a byte-identical font. No package in the lockfile now excludes Node.js 22 (checked with
  `semver.intersects(range, '22.x')`). Check the engines before upgrading the font tools.
- **Regenerate** after a `@vscode/codicons` upgrade, a badge change or a new icon (add it to `ICONS`, then to
  `contributes.icons`); commit the three outputs.
- **Delivery:** esbuild's `file` loader copies the `.woff` imported by `promptIcons.css` to
  `dist/sunbeam-icons.woff` (`assetNames: '[name]'`), the path `contributes.icons` uses, so the VSIX holds one copy.
  The webview CSS loads it from `dist/`, already a `localResourceRoot`; the CSP needed no change (font-src
  `cspSource`). Glyphs are `::before` content, so no Private Use characters reach `textContent`. `.vscodeignore`
  and `package-check.mjs` allow `dist/sunbeam-icons.woff`.
- **Licensing:** the glyphs are modified codicons (CC BY 4.0); `third-party-notices.mjs` adds a "Modified" note to the
  `@vscode/codicons` entry naming the font. The font tools are not bundled and are not listed.
- **Verified (2026-12-10) in the VS Code source (1.106 engine):** `contributes.icons` takes
  `{description, default: {fontPath, fontCharacter}}`, ids need two segments, woff/woff2/ttf fonts inside the
  extension; the workbench generates `.codicon-<id>` rules for contributed icons, so `$(sunbeam-prompt-…)` also works
  in QuickPick labels. Command icons show only in toolbars and inline actions; context menus and the Command Palette
  show text, so natively the badge shows on Session Info's inline Review Uncommitted / Review Branch buttons.
- **Small decisions (Claude):** `opentype.js` has no types; `test/types/opentype.d.ts` declares the part the tests
  use. The prompt editor's report gained `improve.icon`.
- **Not verified by eye:** Light+, Dark+ and high contrast in the Extension Development Host. The glyphs were checked
  as rendered previews read back from the font.
- **Tests:** unit `promptIcons.test.ts` (every contributed icon points at the shipped font and a glyph with an outline,
  codepoints match `promptIcons.ts` and the CSS; the seven prompt commands and only those are badged, management
  commands are not; every `$(sunbeam-prompt-…)` used is contributed); integration: the composer's Review button, the
  Review picker labels and the prompt editor's Improve button render the badged glyphs.

## #134 — Temporary sessions (Run With…, Improve) ✅

Branch: `feature/134-temporary-sessions`. Requirements and decisions: the brainstorm recorded in #134, plus the three
answers in its comment of 2026-12-10 (origin closed → cancel; reload → interrupted; delete the agent's copy after the
turn).

- **Model (`src/model/`):** `SessionRecord.temporary` (`TemporaryInfo`, validated by `temporaryOf` since records are
  untrusted) and a `delegation` transcript item (`DelegationCard`) that `SessionStore.addDelegation` /
  `updateDelegation` add and patch in place (its chat item keeps its id). `TemporarySessions` (VS Code-free) runs one
  prompt: card → `startSession` in the original's `cwd`, additional directories, base ref and start commit (the
  preset's start options and startup commands apply) → `prompt` → `endTemporary` (`session/delete` when the agent
  advertises it, then `session/close` and stop) → outcome on the record and the card → prune to the cap. It watches
  the store: a temporary session's state or pending requests re-render the card; an original that disappears, or
  that was connected and no longer is, cancels its runs. `SessionService.restore` turns running temporary records
  into `interrupted`, `reconnect` refuses them, `reconnectAll` skips them; `forget` removes a session locally
  (record, store, transcript cache) without asking the agent. `transcriptText.ts` builds `{{transcript}}`;
  `redactSecrets` (`acp/redact.ts`) adds common token shapes (API keys, GitHub/GitLab/Slack tokens, AWS key ids,
  JWTs, private keys) to `redactText`.
- **Prompts:** `PromptRunner.resolve` takes `harnessId` (the target's body) and `input`; `isTransformPrompt` /
  `transformPrompts` (default body or any override uses `{{input}}`); `composerPrompts` leaves transforms out;
  `RESULT_INSTRUCTION` is appended by the coordinator and `extractResult` takes the last `<result>` block.
- **UI:** `views/temporaryPresentation.ts` (rows, group label, Run With… items); the tree puts temporary sessions
  only in the `temporary` group (last, collapsed, no children, not draggable, not a drop target); Archive All Idle and
  Close All skip them; `attentionModel` ignores them. `chat/temporaryRuns.ts` starts runs from the UI;
  `ReviewActions.runWith` (`sunbeam.review.runWith`); the prompt editor's Improve button, lock (CodeMirror
  `readOnly` + `editable` compartment), progress label, Cancel, and `replaceText` as one transaction
  (`sunbeam.promptEditor.improveWith` for the right-click). The chat renders `delegation` items as cards and resolves
  Ask agent to fix / open-location for findings on them (`reviewFinding`). A temporary session's chat has no composer
  and a "Temporary session for \<original>" banner instead of the disconnected banner.
- **Verified (2026-12-10):** `webview/context` in the VS Code 1.150 workbench used by the tests is a stable menu (no
  `proposed` flag); the menu command receives `{...data-vscode-context, webview: <viewType>}` (`getActionsContext`,
  `shouldForwardArgs`), each context entry is a context key next to `webviewId`, and `preventDefaultContextMenuItems`
  hides Cut/Copy/Paste. The menu has existed since VS Code 1.70, below the 1.106 engine minimum. The context names
  the session (`sessionId`), because the menu does not say which tab it came from.
- **Small decisions (Claude):**
  - A harness that cannot start (not installed, login, untrusted workspace) gives an error card **without** an Open
    link: no ACP session was created, so there is no temporary session to link to.
  - Run With… lists every configured harness, also those with a launch error (shown as a warning line); the run then
    fails with that message on the card.
  - The run's cost is copied to the record when it ends (`TemporaryInfo.cost`), so the row keeps it after a reload.
  - Tooltip results: "N findings" / "No findings recognized" for reviews, "Prompt replaced" or "Prompt editor closed;
    text not replaced" for transforms, else the error.
  - Closing the prompt editor while Improve runs does not cancel the run; the card keeps the answer.
  - Delete on a temporary row asks first (modal), cancels a running run, then forgets the session; the card in the
    original chat stays.
  - Done rows use `pass-filled` green (no "unseen" tracking for temporary sessions).
  - The row label uses the registry's display name; the tooltip's Harness line the agent's own title (§3.6).
- **Known limitation → #136:** run cards are chat-only transcript items, so a reconnect with a history replay
  rebuilds the original chat without them (like notices). The Temporary group keeps the sessions and their results.
- **Flaky test seen → #137:** one full run timed out in the shell tool calls suite (#112); it passes alone.
- **Not verified by eye:** the right-click menus, the card's and the Improve bar's look in the Extension Development
  Host (tests call the menu commands with the same argument and click the webview buttons).
- **Tests:** unit `temporarySessions.test.ts` (variables, transform detection, result extraction, `{{transcript}}`
  filtering, cap and redaction, the coordinator against the mock agent: review, transform with and without a
  marker, a harness that cannot start, cancel, closing the original, a permission request waiting for the user,
  the cap, a reload marking a run interrupted, panel rows and Run With… items); integration
  `temporarySessions.test.ts` against two mock harnesses (Run With… review with a preset and Ask agent to fix, the
  Temporary group and row, cancel from the card, an error card, Improve with Undo, Run With… Improve without a
  marker). New mock scenarios `temp-review`, `temp-improve`, `temp-no-marker`, `temp-slow`, `temp-permission`.

## #131 — Prompt Library ✅

Branch: `feature/131-prompt-library`. Requirements and decisions (user, recorded in #131): `//` as the first non-space
characters plus a composer button; the slash-command popup's layout; Enter sends, Tab inserts; prompts with a
name, description, default body and per-harness overrides; built-in variables; `{{findings}}` marks a review turn,
and so does a native review command; the Review actions always send the library prompt; required Review prompts
(uncommitted, branch, commit, file) and an optional Review project; edits to built-ins always win, Reset to Default
only in the editor; the user library in synced extension state plus a repository folder that may replace a
required prompt only in a trusted workspace; a TreeView and a form webview editor; Review File from the Explorer
and editor tab menus.

- **Model (`src/prompts/`, pure except `PromptLibrary.ts`):** `builtins.ts` (the five shipped prompts),
  `variables.ts` (`{{…}}` parsing, `FINDINGS_BLOCK`, moved here from `reviewCommands.ts`), `promptFile.ts` (the
  repository file format), `libraryModel.ts` (merging the three sources, name rules, edits of the user library) and
  `presentation.ts` (composer list entries, view rows). `PromptLibrary` keeps the user library in `globalState`
  (`sunbeam.promptLibrary`, `setKeysForSync`), reads and watches `.sunbeam/prompts/*.md` in every workspace folder
  and fires `onDidChange`.
- **Using a prompt (`src/chat/promptRunner.ts`):** picks the harness override or the default, fills the variables
  (git through `GitService`, the commit QuickPick and "Enter a SHA…" moved from `ReviewActions`, the file, the
  selection) and returns the text. `ReviewActions` now looks up its required prompt and sends that.
  `reviewCommands.ts` keeps only `isReviewPrompt`.
- **Composer:** `completionContext` has a `prompt` kind for `^\s*//`; the popup lists `composer.prompts`
  (`ChatContext.prompts`). Picking posts `usePrompt`; the host resolves the text, then empties the input and submits
  it with the attachments (Enter) or puts the text into the input (Tab). The typed text stays until then; a
  cancelled or failed question leaves it and the host posts `promptNotUsed`, which opens the list again (review
  fix: the next Enter used to send the literal `//…` text).
- **View and editor (`src/views/PromptLibraryPanel.ts`, `PromptLibraryEditors.ts`, webview
  `src/chat/webview/promptLibraryEditor.ts`, fourth webview bundle `dist/promptLibrary.js` + `.css`):** one editor
  tab per prompt (one for a new prompt); one CodeMirror state per tab, so each body keeps its own undo history.
  `Cmd/Ctrl+Z`, `Shift+Z`, `Y` and `S` are swallowed for this panel like the prompt editor's keys (#97).
- **Small decisions (Claude):**
  - `{{mergeBase}}` (short SHA) was added to the variables: the branch prompt needs the commit as well as the base
    branch. `{{base}}` falls back to the merge-base SHA when the merge-base was not computed against a branch.
  - `{{file}}` without a clicked or active file opens the native file dialog in the session's folder (not a
    QuickPick); the active editor is the last used text editor, because the chat tab is active while the composer
    is used. `{{selection}}` with nothing selected stops with a notice.
  - Repository files keep only `name` and `description` in the front matter; each override follows the default
    body after a `<!-- sunbeam:override <harness id> -->` line (no YAML parser needed; previews hide the lines).
  - New repository prompts go to the first workspace folder. Delete moves a repository prompt's file to the trash
    after a modal confirmation. Note: AGENTS.md says not to delete files the extension did not create; this is an
    explicit, confirmed delete of the file the user picked, and it is recoverable. Flagged for review in the PR.
  - A deleted optional built-in (Review project) stays deleted; there is no "restore built-ins" action.
  - Settings Sync updates the stored library without an event: the library is re-read when the window gets the
    focus.
  - The editor has no `WebviewPanelSerializer`: an open editor tab closes on a window reload and unsaved edits are
    lost.
  - The editor's buttons use native `title` tooltips like the prompt editor's (drawn tooltips there are #126).
  - The commit QuickPick is titled "Commit" (it serves any prompt now, not only Review Commit…).
- **Not verified by eye:** the editor's layout and the composer's book button in the Extension Development Host,
  and the swallowed `Cmd/Ctrl+S` / `Cmd/Ctrl+Z` in the editor (tests send synthetic keys, as for #97).
- **Tests:** unit `promptLibrary.test.ts` (variables, `{{findings}}` detection, built-ins, edits surviving a new
  default, reset, delete rules, stored-state validation, name rules, overrides, repository clashes and trust,
  ignored files, the file format) and `completion.test.ts` (`//` context); `review.test.ts` trimmed to detection.
  Integration `promptLibrary.test.ts` (the list and filtering, the button, Enter and Tab, a commit asked for and a
  cancel, the editor with an override, a name clash, edit and reset a built-in, the view's delete rules,
  repository prompts replacing a built-in and an ignored file) and `review.test.ts` (library prompts to Codex, a
  Codex override sending `/review-branch main` with cards, Review File from the Explorer, the QuickPick's four
  entries). The composer row test lists the new button.

`npm run check:full` passed: 413 unit tests, 151 integration tests, the packaging gate (`dist/promptLibrary.js`
325.3 KB of 512 KB) and the VSIX smoke test. Not tried by hand in the Extension Development Host.

Follow-ups from the review (P3, done): #133 (Enter during IME composition in the editor saves; a user prompt named
like a repository prompt is hidden; deleting the whole `.sunbeam/prompts` folder may not reload the library).

## #73 — Chat: per-turn walkthrough card ✅

Branch: `feature/73-turn-walkthrough`. Decisions (user, recorded in #73): derived only, so the agent instructions
are unchanged; a card for every ended turn (also cancelled or failed) that changed files, ran commands or completed
steps; cost difference plus context; files open the diff vs merge-base; the parent lists its own work plus links
to the subagents it started. Out of scope: the notification line (#113) and the Session Info row (#114).

- **Model** (`src/model/turnSummary.ts`, pure): `buildTurnSummary` takes the transcript items after the previous turn
  end or divider. Changed files reuse `ModifiedFilesTracker`'s evidence rules on a fresh map: diff content, `locations`
  of completed `edit` / `delete` / `move` calls, and `fs/write_text_file` writes during the turn. Commands are
  `execute` tool calls: the command comes from the terminal, then `rawInput.command` (string or argv), then the title.
  The outcome comes from the terminal exit status, then the tool status. Completed steps are checklist entries
  completed now but not at the turn start (keyed by plan id + content). Subagents are the `subagent` items in the
  turn. Usage is copied at the start and at the end.
- **Store**: a turn starts on `setPromptInFlight(true)` (v1), on a running / requires-action `state_update` (v2) or on
  a subagent's running state. Only the first start counts, so a steer or a v2 prompt + state update does not reset
  it. When the turn ends, the summary goes on the `turnEnd` item if the turn did work. Since the item is JSON, the
  transcript cache keeps it. Replayed history gets no snapshot and no summary.
  - Change: a subagent seen running now gets a `turnEnd` item when its `subagent_update` reports idle. Before, only
    `lastTurnEndedAt` was set, so its chat had no turn boundary. Cancelled or failed subagent turns now show the
    usual "Turn ended: …" line in their chat.
- **Chat** (`chatPresentation.ts`, `render.ts`): a `walkthrough` item (id `<turnEnd id>w`) before the turn-end status
  line. The tool card of each command is revealed through the webview's `scrollToItem`, which also finds hidden tool
  calls (#81) through their group line. File links post `openTurnFile` (item id + index, validated). The host
  resolves the path from the transcript and calls `LinkService.openFileDiff`.
- **Decisions**: the cost difference needs a cost at both ends in one currency. A session's first turn usually has no
  usage before it, so its cost shows `—`: the rule is never to show a guessed `$0`. The context difference is signed
  (`−70k` after compaction) and `±0` when unchanged. Commands show their first line, cut at 120 characters, with the
  full command (up to 2000 characters) as the tooltip. A walkthrough with more than 8 rows starts collapsed.
  Subagents alone don't make a turn "did work", since their own chats have their walkthroughs.
- **Found**: v1 client terminals never pass their command to the store (`TerminalState.command` stays empty), so
  their cards show the terminal ID and the walkthrough falls back to the tool title → #115 (fixed).
- **Tests**: unit `test/unit/turnSummary.test.ts` (turn range, command text and outcome, builder, v1 / v2 / subagent
  / replay store flows, steer, cost and context formatting, chat item, file resolution, message validation); the
  chat view-model test and the v1 golden store dump now include the walkthrough. Integration
  `test/integration/chatWalkthrough.test.ts` with scenario `walkthrough` (card content and order, diff link, reveal of
  the tool card).

`npm run check:full` passed: 374 unit tests, 128 integration tests, the packaging gate (VSIX 38 files) and the VSIX
smoke test.

## #69 — Chat: highlighted code, LaTeX and Mermaid ✅

Branch: `feature/69-chat-rich-markdown`. Decisions (user, recorded in #69): highlight.js with a curated language set;
Mermaid from a lazily loaded bundle without CSP changes; KaTeX with MathML output; `$$…$$` / `\[…\]` blocks,
`\(…\)` inline and `$…$` with the pandoc guard. The Focus View toggle was already done (user).

- **Renderer** (`src/chat/webview/markdownHtml.ts`, pure, unit-tested in Node): a `Marked` instance with block and
  inline math extensions and a `code` renderer. Shared by the chat and the prompt editor's preview.
- **Highlighting**: highlight.js core with 25 languages (bash, c, cpp, csharp, css, diff, dockerfile, go, ini/toml,
  java, javascript, json, kotlin, markdown, php, plaintext, python, ruby, rust, shell, sql, swift, typescript,
  xml/html, yaml) and their aliases. No auto-detection (slow, often wrong on short snippets): untagged and unknown
  fences stay plain. Webviews cannot read the editor's token colors, so `chat.css` maps the `hljs-*` classes to theme
  variables (`symbolIcon.*Foreground`, `debugTokenExpression.*`, `gitDecoration.*`, `descriptionForeground`).
- **Math**: KaTeX `output: 'mathml'`, rendered natively by Chromium: no fonts, no inline styles. DOMPurify drops
  `<semantics>` / `<annotation>` (and would leak the TeX as visible text), so the renderer removes them and keeps the
  source in `data-tex`. Invalid TeX shows as red code. A ```` ```math ```` fence is display math too (GitHub's
  convention). `$` follows the pandoc rule: the opening `$` not followed by a space, the closing one not preceded by a
  space nor followed by a digit, on one line, so "$5 and $10" stays text; `\$` stays a dollar. Review finding, fixed:
  the closing `$` is also not followed by an upper-case letter, `_` or `{`, so shell variables (`$HOME/$USER`,
  `${A}:${B}`) stay text while "the $n$th" still renders; and `\[…\]` is block-only, as decided, so escaped brackets
  in a paragraph (`\[WIP\]`) stay text (an early version also took them as inline display math). Display math inside a
  paragraph is a `<span>` with `display="block"` (a `<div>` would split the `<p>`).
- **Copy**: code, display math (`$$…$$`) and diagrams have a copy button with the source. Selecting and copying text
  that contains formulas puts their LaTeX (with delimiters) on the clipboard instead of MathML text, and drawn
  diagrams as their source. The text keeps the selection's line breaks (review finding, fixed: `textContent` joined
  paragraphs, code and display math into one line): the contents are laid out off-screen and read with `innerText`.
- **Mermaid** (`mermaidLoader.ts`, `mermaidChunk.ts` → `dist/mermaid.js`): the chat HTML names the bundle in
  `<meta name="sunbeam-mermaid">`; the first closed ```` ```mermaid ```` fence loads it with the page's nonce, so the
  CSP is unchanged. Fences still streaming in are not parsed. Renders run one at a time, results are cached by theme +
  source (re-rendering a message does not flash the source), and a source that fails stays a code block. Config:
  `securityLevel: 'strict'`, `htmlLabels: false`, theme `dark` / `default` from the body class (a theme change applies
  to diagrams rendered afterwards).
  - Mermaid's SVG carries a `<style>` element and `style` attributes, both blocked by the CSP. The loader takes them
    out before DOMPurify and re-applies them through the CSSOM (a constructable stylesheet, `element.style`). The SVG
    sits in a shadow root, so the diagram's CSS (which diagram sources can influence) cannot restyle the chat.
  - Mermaid lays diagrams out in the live page. While it renders, `setAttribute('style', …)` goes through
    `element.style` and new `<style>` elements get the page's nonce; otherwise the CSP blocks them and text
    measurement suffers.
  - Remaining CSP reports: parsing SVG markup (Mermaid's own DOMPurify pass, our `DOMParser` step) reports
    `style-src-attr` / `style-src-elem inline` violations, because inert documents inherit the page's CSP. Nothing
    there is applied; they appear only in the webview's devtools console.
  - The prompt editor has no meta tag, so its preview shows Mermaid fences as code.
- **Size**: `dist/webview.js` 128 KB → 508 KB (budget 1 MB). `dist/mermaid.js` is 5.3 MB minified (1.6 MB gzipped),
  more than the ~3 MB estimated when deciding: Mermaid 12 bundles elkjs (1.5 MB, the ELK layout) and cytoscape. It gets
  its own 6 MB budget. The prompt editor uses the same renderer, so `dist/promptEditor.js` went 418 → 799 KB; its
  budget rose from 512 KB to 1 MB. `THIRD_PARTY_NOTICES.md` now lists Mermaid's dependencies (74 packages).
- **Tests**: unit `test/unit/markdownHtml.test.ts` (highlighting and aliases, plain fallbacks, Copy text, Mermaid
  closed / streaming, math output and errors, every delimiter, prices, code spans, Markdown inside math);
  integration `test/integration/chatMarkdown.test.ts` with scenario `chat-markdown` (keyword colored unlike plain
  code, formulas laid out, a styled diagram in the shadow root and an invalid fence kept as code, copying a diagram's
  and a formula's source, a selection's copy text with its line breaks, no CSP violations besides the parsing
  reports above). The chat's test report gained `markdown`.

Review findings fixed after the first gate: copy line breaks, shell variables and escaped brackets (above), CSP
violations recorded only in test mode, and late Mermaid diagrams skipped once a newer render replaced their item.

`npm run check:full` passed after the review fixes: 361 unit tests, 126 integration tests, the packaging gate (VSIX
38 files) and the VSIX smoke test.

## #77 — Search Sessions: titles and chats of every session ✅

Branch: `feature/77-search-sessions`. Decisions (user, recorded in #77): no change to the Sessions view filter
(Filter ▸ Text… and Harness already cover title, folder, branch and harness); the search covers user and agent
messages, thoughts, tool-call titles and location paths, subagent messages, notices and compaction summaries; subagent
chats are searched (the result opens the subagent's read-only chat); matches before a node's last `/clear` are
skipped, since the chat cannot show them.

- **Command** `sunbeam.searchSessions` ("Search Sessions…", `$(search)` in the Sessions view title and the Command
  Palette). The work item named it `soliscodeAiCoder.searchSessions`, from before the rename.
- **Search** (`src/model/transcriptSearch.ts`, pure): over the store, which holds live transcripts and the cached
  ones of disconnected and archived sessions. Case-insensitive; every whitespace-separated word must occur in the same
  item; from 2 characters; at most 200 results. Sessions with the latest activity (`lastSeenAt`) first; per session its
  title match, then its own transcript and then each subagent's, newest first. `clearedFrom` moved here from
  `chatPresentation.ts` (shared by both).
- **Icon syntax** (review finding, fixed): VS Code draws `$(name)` in QuickPick labels, descriptions and details as an
  icon, so a shell `$(date)` in a tool title showed as a glyph. `escapeIcons` puts a backslash before icon-shaped
  `$(…)` in snippets, titles, harness names and the echoed query (VS Code's `iconNameExpression` /
  `iconModifierExpression`, checked in the 1.106 and 1.150 builds); `$(npm bin)` is not icon-shaped and stays as is.
- **QuickPick** (`Prompter.search`, `src/views/sessionSearch.ts`): results update as you type. Row: kind icon as
  label, a one-line snippet around the match beside it, `session › subagent · <kind> · <harness>` and `archived`
  below (layout changed by #110; it was snippet as label, `session › subagent · <kind>` beside it). Items are
  `alwaysShow`, so our matching (all words, anywhere), not VS Code's fuzzy label filter, decides what is listed.
- **Opening at the match**: `ChatPanels.open(id, { scrollToItem })` with a `TranscriptTarget` (`targetOf` / `findTarget`
  in `transcriptSearch.ts`). The chat finds the entry by object, else by `messageId` / `toolCallId` / `compactionId`,
  else among the entries with the same content by its position counted from the end (review finding, fixed: a repeated
  prompt such as "yes" or a repeated notice used to land on the latest copy, and new message IDs on replay found
  nothing). It counts from the end because the cache keeps only the last items while a replay brings the whole history;
  with fewer copies than counted it takes the earliest. Tool calls are matched by ID only. While it is not in the chat
  yet (tab still loading) the target stays pending and is retried after every update, for 30 s. Opening a restored
  session reconnects it (review finding, fixed): while the agent starts, the chat scrolls to the cached item; while the
  replay streams it waits (the chat below the item is still growing); once the session has settled it scrolls again if
  the replay rebuilt the item. The target is kept, and its 30 s restart, for as long as the reconnect runs. A hidden
  tool call scrolls to its run's line (#81). A title match opens the chat without scrolling.
- **Stored records without `lastSeenAt`** (review finding, fixed): `RecordPersistence` keeps any stored record with
  an `id`; one from an older version or edited by hand without `lastSeenAt` made the recency sort throw, so Search
  Sessions listed nothing (and the New Session recent folders had the same sort). Loading now fills it with
  `createdAt`, else `''` (sorts last).
- **Limits**: a disconnected session's search covers only its cache (`transcript.cacheItems`, last 500 items).
  Cached subagent transcripts are not restored (§3.5), so subagents
  of disconnected sessions are not searched.
- **Tests**: unit `test/unit/sessionSearch.test.ts` (query words, matching, snippets, `/clear`, every hit kind,
  archived / cached / subagent sessions and ordering, limit, QuickPick rows, finding the chat item after a replay);
  integration `test/integration/sessionSearch.test.ts` (mock agent: the picked match is highlighted and in view in an
  open chat, in a closed chat that reopens, and in a restored session whose `session/load` replay (scenario
  `search-replay`, new mock option `replayDelayMs`) replaces the cached chat; title and archived matches; the no-match
  row). The test fails without the fix. The scroll checks wait for settled item heights: right after a jump to the
  top, `content-visibility` placeholders can make the chat report "at the bottom", which made an early version of
  these tests flaky. The chat's test report
  gained `scroll.highlighted`.

VS Code re-sorted the QuickPick rows by label match, so the documented order was not what users saw: fixed by #110.

`npm run check:full` passed: 347 unit tests, 120 integration tests, the packaging gate and the VSIX smoke test. An
earlier run failed the #107 git merge-base test ("an empty list after push"), which is intermittent (it passed alone
and on `main`); tracked in #109.

## #108 — Hover tooltips on every button in the Sessions, Session Info and chat views ✅

Branch: `fix/button-tooltips`. User request (2026-12-09). Decisions (user, recorded in #108): the three panels
plus the prompt editor (not the New Session form); tooltips name the keyboard shortcut where one exists; every
button gets one, text buttons too; tree views: buttons only, row tooltips unchanged.

- Tree views: VS Code shows the command title on toolbar and inline buttons and adds the keybinding itself.
  Two titles were vague out of a menu: `sunbeam.info.back` is now "Back to Parent", `sunbeam.reconnectSession`
  "Reconnect Session" (also in the context menu and the Command Palette).
- Chat: the header Cancel says "Cancel the running turn (Esc)" (also on subagent tabs, where Escape cancels the
  subagent); Stop says "Stop the turn (Esc)"; permission options get a tooltip by ACP `kind`
  (allow/reject, once/always; unknown kinds a neutral one); elicitation Open link / Accept / Decline / Cancel got
  tooltips; the code block Copy button got an `aria-label`.
- Prompt editor: every button already had a tooltip. Its `Mod+Enter` sends, so Steer has no shortcut to show.
- Tests: the chat and prompt editor test-mode reports list `untitledButtons` (`dom.ts`); the integration tests
  assert it is empty with a pending permission card, a pending elicitation form and an open prompt editor. A unit
  test checks that every Sessions / Session Info toolbar and inline button has an icon and a title of two or
  more words.

`npm run check:full` passed: 331 unit tests, 116 integration tests, the packaging gate and the VSIX smoke test.

## #128 — Dictation through the operating system ✅

Branch: `feature/os-dictation`. Replaces the #89 bridge. User feedback after installing VS Code Speech: dictation
worked, but the extra editor "is not ok", and the text did not reach the composer (closing the scratch tab counted
as Cancel). Decisions (user, recorded in #128): the OS dictation; the mic button tries to start it (macOS through
Accessibility), else says how; remove the old bridge completely; both the composer and the prompt editor.

- **Verified:** VS Code still blocks the microphone in webviews (permissions policy, microsoft/vscode#250568).
  Neither VS Code nor Electron sets `NSDisabledDictationMenuItem` (code search, 2026-12-10), so AppKit's Start
  Dictation item should be in VS Code's Edit menu.
- **Host (`src/chat/osDictation.ts`, no `vscode` import):** macOS runs an AppleScript through `osascript` that clicks
  the frontmost process's menu item whose name starts with "Start Dictation" (any menu, so the menu's own name does
  not matter; independent of the user's shortcut). Errors -1719/-25211/-1743 or "not allowed" mean `permission`; no
  item means `noMenuItem`. Windows runs a windowless PowerShell `keybd_event` Win+H. Others: `unsupported`.
  `failureMessage` gives the notice and its settings link (`x-apple.systempreferences:` URLs).
- **`src/chat/dictation.ts`:** `Dictation.start()` runs the starter (test seam `starter`) and, on failure, shows the
  notice without awaiting it; `lastFailure` for tests. Removed: the scratch editor, `sunbeam.dictation.insert` /
  `.cancel` with their menus and the `sunbeam.dictating` context key, the `insertText` / `dictation` webview messages
  and the pressed-mic state, `PromptEditors.column/insertText/setDictating`.
- **Webviews:** the mic focuses the input (the composer's textarea, the prompt editor's CodeMirror content) before
  posting `dictate`, so the OS dictation types at the cursor; one shared tooltip (`DICTATE_TITLE` in `dom.ts`).
  Reports gain `inputFocused` (chat) and `focused` (prompt editor).
- **Review fix:** the composer's mic is disabled with the composer (`!composer.enabled`), like Attach and Edit; it
  used to stay enabled, and the OS dictation would have started with no input to type into.
- **Limits, not verified by eye:** only the English macOS item name is matched (other languages get the notice);
  Windows is untested (no Windows machine); whether macOS Dictation types into CodeMirror's content-editable as into
  the textarea is to be checked by hand.
- **Tests:** unit (`osDictation.test.ts`: error mapping, notices); integration (`dictation.test.ts`, fake starter):
  the mic focuses the input and starts once, no tab opens, the draft is not changed or sent; a failure is noted and
  the mic works again; the prompt editor's mic does the same; the hidden-chat draft test stays; last, a closed
  session disables the mic and a click starts nothing. The composer row test
  has the new tooltip.

`npm run check:full` passed: 397 unit tests, 140 integration tests, the packaging gate and the VSIX smoke test.

## #125 — Chat: drawn button tooltips ✅

Branch: `feature/125-chat-tooltips`. The user checked `main` after #120 (PR #121) and #122 (PR #123): no chat button
showed a tooltip, idle or streaming. #120 had already stopped the buttons from being rebuilt, so the cause is the
host: native `title` tooltips do not show inside VS Code's webview iframe (as in other embedded hosts; GitLens draws
its own in its webviews). Not proven from the source: integration tests cannot see native tooltips. Decisions (user,
recorded in #125): look and behave like VS Code's hovers; buttons only; mouse hover only; chat only (#126 for the New
Session form and prompt editor).

- **Module (`src/chat/webview/tooltip.ts`):** a `MutationObserver` on the body moves the `title` of every `button` /
  `[role="button"]` to `data-tooltip` when it is set or inserted, so the code that sets titles is unchanged and no
  native tooltip can double the drawn one. An icon-only button without an `aria-label` gets one from the tooltip.
  `tooltipOf` reads either, for in-place updates (`setIconButton`, group lines) and the test reports.
- **Behavior:** one fixed `div.tooltip` (`role="tooltip"`, `pointer-events: none`), shown after 500 ms of hover
  (`mouseover`/`mouseout`, captured), at once when moving between buttons; hidden on leave, `pointerdown`, click,
  wheel, Escape, window blur, a scroll of the container holding the button (not of the list for header and composer
  buttons, which the list's following would otherwise hide constantly), or the button leaving the DOM. A text
  change while shown moves the tooltip with it.
- **Style (`chat.css`):** `--vscode-editorHoverWidget-{background,foreground,border}`, `--vscode-widget-shadow`, max
  300 px, `white-space: pre-line`.
- **Not verified by eye:** please hover in the Extension Development Host. Disabled buttons rely on Chromium sending
  mouse events to disabled controls (it does in current versions).
- **Tests:** integration (`chatWalkthrough.test.ts`): no header or composer button keeps a native `title`; a test
  hover shows "Hide plans" below the plan toggle inside the window; a settings change keeps it up and its text
  follows ("Show plans"); Escape hides it; Send's tooltip goes above the button. `testHover` now also dispatches a
  bubbling `mouseover`. The report gains `tooltip` and each button's `nativeTitle`.
- **Report timing:** `tooltipOf` prefers a `title` still present over `data-tooltip`, because the observer moves a
  new title a microtask later and a report sent in between would read the old text (caught by the composer suite).

`npm run check:full` passed: 395 unit tests, 140 integration tests, the packaging gate and the VSIX smoke test.

## #122 — Chat: plan toggle, custom toggle icons, collapsed re-show ✅

Branch: `feature/120-122-chat-toggles` (named for #120 too; #120 had already been finished and merged by another
session in PR #121, so this branch holds #122 only). Decisions (user, recorded in #122): a walking stick man and the
same man crossed out for walkthroughs; a checklist and the same checklist crossed out for plans; inline 16×16 SVG in
`currentColor`; cards turned back on show collapsed, new ones keep their usual rule; the plan toggle works like the
walkthrough one, in the chat only.

- **Icons (`src/chat/webview/customIcons.ts`):** ids prefixed `sunbeam-` (`sunbeam-walk`, `sunbeam-walk-off`,
  `sunbeam-checklist`, `sunbeam-checklist-off`) are drawn as SVG with `createElementNS` (no `innerHTML`); `setIconButton`
  uses them in place of a codicon. The `-off` variants mask a gap around the slash so it reads at 16 px.
- **Plans:** `ChatView.showPlans` from `sunbeam.chat.showPlans`; webview message `togglePlans`; the same
  `toggleChatFlag` helper. Hidden plan cards get the `hidden` attribute; the store and Session Info are untouched.
- **Collapsed re-show:** `applyCardVisibility` remembers whether each kind was shown; on hidden → shown it closes every
  card of that kind and resets its kept open state. Cards that arrive later are not affected.
- **Hidden cards and tool call groups (review fix):** a hidden walkthrough or plan card no longer ends a run of
  hidden tool calls (`cardHidden` filters them out before `toolGroups`), so a plan that first arrives between two
  tool calls does not leave two group lines side by side. A v1 plan update reuses the plan's card where it first
  appeared, so only a new plan splits a run.
- **Tooltips:** the user still saw no tooltips in the header, composer and cards, but that report predates #120's
  fix (buttons kept across updates). Not redone here; to be checked by eye on the current build, with custom
  tooltips as the agreed fallback.
- **Tests:** unit (`togglePlans` parsing, the report's `planToggle`, the setting declared on by default);
  integration (`chatWalkthrough.test.ts`: walkthroughs shown again collapsed; plan toggle position, icons and
  titles, hiding without a placeholder while the store keeps the plan, every plan card collapsed when shown again);
  `chatPlanToggle.test.ts` with the new `chat-plan-split` scenario (read, plan, search): two group lines with plans
  shown, one "2 tool calls" line with plans hidden, the plan staying hidden when the run is expanded.

`npm run check:full` passed: 395 unit tests, 139 integration tests, the packaging gate and the VSIX smoke test.

## #120 — Chat: walkthrough toggle; button tooltips that show ✅

Branch: `feature/120-walkthrough-toggle-tooltips`. Decisions (user, recorded in #120): a setting and header toggle
like the tool-calls one; icon `checklist`; no placeholder when hidden; fix native tooltips before drawing custom
ones. The open question (where tooltips were missing) was skipped twice; scope taken from the acceptance: every
chat button, idle and while a turn streams (comment on #120).

- **Tooltips, cause:** the host sends an `update` every 30 ms while a turn streams (and on any change), and
  `renderHeader` rebuilt every header button each time; `renderSendButton` replaced the Send/Stop icon and
  `renderQueue` the queued prompts' buttons. A native tooltip needs the pointer to rest about a second on the same
  element, so it never appeared while anything changed. No CSS (`pointer-events`, overlays) was in the way.
- **Tooltips, fix (`src/chat/webview/main.ts`):** the header's rows and buttons are built once; `setIconButton`
  changes a button's codicon, title and `aria-label` in place; `renderKeyed` rebuilds a part (state pill, settings
  chips, usage, banner, queue) only when its content changes. Cards were already re-rendered only when their item
  changed; a running tool card's own buttons are still rebuilt with it (out of scope: cards have no buttons that need
  hovering while they stream).
- **Walkthroughs:** `ChatView.showWalkthroughs` from `sunbeam.chat.showWalkthroughs`; webview message
  `toggleWalkthroughs`; `ChatPanels` shares one flip-where-set helper (`toggleChatFlag`) for both settings. Hidden
  walkthroughs get the `hidden` attribute. Both header toggles now also get the `.pressed` highlight (the tool-call
  toggle had only `aria-pressed`).
- **Not verified by eye:** integration tests cannot see native tooltips; they check that every button keeps its
  element (a serial per element in the test report) and has a title across a whole turn. A hover in the Extension
  Development Host is left to review.
- **Tests:** unit (`toggleWalkthroughs` parsing, the report's new fields, the setting declared on by default);
  integration (`chatWalkthrough.test.ts`: toggle position, state and tooltip, hiding without a placeholder, Settings
  bringing them back, button serials and titles unchanged across a streamed turn).

`npm run check:full` passed: 395 unit tests, 137 integration tests, the packaging gate and the VSIX smoke test.

## #118 — Chat: hidden tool call groups expand to show their cards ✅

Branch: `feature/118-expandable-tool-groups`. Decisions (user, recorded in #118): full cards, compact and individually
openable; state like a card's open state; failed cards move inside an expanded run; expandable while running; chevron
and keyboard.

- `src/chat/webview/toolGroups.ts`: `foldedIds` (pure) decides which cards a group's line hides: all but failed ones,
  none in an expanded group. `staysVisible` became internal to it.
- `src/chat/webview/main.ts`: the line is a `role="button"` toggle (`tabindex`, Enter/Space, `aria-expanded`,
  chevron); its state lives in `ctx.open` under `toolGroup/<tool call id>`, beside the cards' states.
- **Review fix (spinner):** a toggle rebuilt the whole line, restarting a running group's spinner. Now only a
  text or state change rebuilds it; a toggle swaps the chevron's class and `aria-expanded`. The test report gained
  the chevron's direction and a rebuild count, which a toggle must leave unchanged.
- **Review fix (keys):** holding Enter or Space toggled the group on every auto-repeat. Now as on a native button
  (`groupKeyAction`, pure): Enter toggles on keydown, Space on keyup, repeats are ignored; Space never scrolls.
- **Review fix (state key):** keyed by the run's first tool call only, an open group closed when that changed (the
  store trims the oldest transcript items; runs can merge). A toggle now stores the state for the first tool call
  (which wins) and each render copies it to all of the run's tool calls (`groupState`); in a merge, open wins.
- **Review fix (scroll):** opening a group while the chat follows the bottom kept following, so a long run pushed
  the clicked line above the view. Now, when following the bottom would hide the line (`followingHides`), the chat
  stops following and keeps the line where it was; a run that fits keeps following (an unconditional unpin would stop
  a short chat from following new output, as no scroll event re-pins it).
- **Review fix (reveal):** revealing a tool card of a collapsed group (walkthrough command, search) only scrolled to
  the group's line, leaving the card hidden (first recorded as a deliberate choice). It now opens the group and
  scrolls to the card.
- **Tests:** unit (`foldedIds`); integration (`chatToolCalls.test.ts`: expanding a running line, one line at a time,
  a card opened inside, the failed card's placement). The `chat-tool-groups` scenario's "Read delta.txt" gained text
  content: opening a card without a body changes no size, so the chat sent no new render report to observe.

## #112 — Chat: shell tool calls show their changed files, description and highlighted command ✅

Branch: `feature/112-shell-tool-calls`. Decisions (user, recorded in #112): exact per-command diffs from snapshots;
credit everything to the command and flag overlaps; setting on by default; heredoc languages for Python, JS/TS,
Ruby/Perl, SQL and `cat > file.ext`.

- **Presentation** (`src/chat/shellCommand.ts`, pure): description or first command line as the title; the command
  split into language segments (`commandSegments`), rendered as one highlighted block (`highlightedCodeHtml`).
  Perl was added to the highlighter's languages.
- **Snapshots** (`src/git/snapshots.ts`): `git add --all` into a temporary copy of the index, then `write-tree`; the
  copy's stat cache keeps it fast (about 25 ms in a small repository). `git stash create` (the first idea) was not
  used: it leaves untracked files out. Only objects are written to the repository; `git gc` prunes the unreferenced
  ones later.
- **Tracker** (`src/git/ShellChangeTracker.ts`): starts on the first live update of an `execute` tool call (the
  store's new immediate `onDidUpdateToolCall`, not fired during replay) and measures when it completes or fails, or
  when the turn ends with it still open. Results are stored on the tool call (`ToolCall.shellChanges`, cached with
  it) and recorded through `SessionStore.recordShellChanges`. Measured after the turn ended, they are added to that
  turn's walkthrough.
- **Watcher fallback** (outside git): Node's recursive `fs.watch`, started with the command (before the git lookup
  for folders not known to be in a repository), then 500 ms for late events; each reported path is classified by a
  stat (gone → deleted, born after the command started → added, else modified; directories skipped). Chosen over
  VS Code's `createFileSystemWatcher`, which honors the user's `files.watcherExclude` (often build output, which
  commands do write) and reports directories as files.
- **#109** (git merge-base test, "an empty list after push") failed in every full run here, on `main` too; it is
  unrelated to this change.
- **Ignored folders:** a session folder that its repository ignores (`git check-ignore`) counts as outside git, as
  snapshots would never see its files. Found in the full integration run, where `ensureRepo` makes the test
  workspace a repository that ignores `.git-tests/`. Lookups that find no repository are not cached.
- **Test fix:** the #73 walkthrough test read the chat's items right after reopening it, while the recreated webview
  had not rendered yet; it now waits for them.
- **Implementation choice:** without a description (Codex, Antigravity), the title is the command's first line.
- **Known limits:** the before-snapshot starts when the tool call is first reported. Claude Agent reports it
  `pending` before running it; Codex reports it `in_progress` at exec start, so its first writes can race the
  snapshot. Changes the user or another process makes while the command runs are credited to the command (only
  overlapping commands are flagged). Outside git, a file created and deleted during the command shows as deleted, and
an existing file replaced by an atomic rename shows as added.
- **Tests:** unit (`shellCommand`, `snapshots` against temporary repos, chat presentation and store, highlighted
  HTML); integration (`shellChanges.test.ts`, scenario `shell-changes.json`: git diff tab, watcher fallback, setting
  off).

## #50 — Flaky chat scroll tests: a covered test window stops rendering ✅

Branch: `fix/flaky-chat-scroll`. Root cause, not a timeout: the chat webview sends its test reports (`rendered`)
from `requestAnimationFrame`, and its sizes settle through `ResizeObserver` and `content-visibility`. Chromium stops
all of these in a window that macOS reports as occluded. When another window covers the test VS Code (another test
run, for instance one started by a second agent session in this checkout, or any app on top), the reports stop. Every
wait on them then times out. The same layout-dependent waits failed in the captured run of 2026-12-09:
chatScroll `turn 1 settled`, `opened` ×2, `scrolled to the top`, and chatCompletion `stacked`.

- **Reproduced:** with a second test instance started alongside and brought to the front by PID (System Events),
  chatScroll failed 2 of 3 runs with exactly #50's errors (`turn 1 settled`, `opened`, `scrolled to the top`,
  `scrolling up stops following`). Hiding the test app outright failed every run.
- **Fix:** `scripts/run-integration.mjs` starts the test instance with Chromium's `--disable-renderer-backgrounding`,
  `--disable-backgrounding-occluded-windows` and `--disable-background-timer-throttling`. With them, the same
  covered-window setup passed 5 of 5.
- **Limit:** a test window that is hidden (`Cmd+H`) or minimized still gets no frames at all, so those suites fail.
  Leave the test window alone while the integration tests run.
- **Acceptance:** 10 consecutive full integration runs passed (116 tests each). Runs 6–10 ran with four busy CPU
  loops and a second test instance kept in front of the one under test.

## #107 — All Branch Changes on the base branch: compare against the upstream ✅

Branch: `fix/base-branch-upstream`. Bug (user, 2026-12-10): a session on `main` with everything committed, pushed
and merged still listed many files under All Branch Changes. Cause: on the base branch the merge-base was the
session's `startCommit`, so every commit since the session started counted. Decision (user, recorded in #107):
show unpushed + uncommitted changes.

- `resolveMergeBase` rule 1: on the base branch, merge-base with the branch's upstream (`source: 'upstream'`,
  `against` = e.g. `origin/main`); without an upstream, or when it no longer exists, `HEAD`. `startCommit` stays a
  later fallback for other branches.
- `GitService.mergeBase` takes the upstream from `HEAD.upstream` (`remote/name`; a `.` remote is a local branch). The
  cache key now includes the upstream, its commit and ahead/behind, so a push or fetch that leaves HEAD alone
  still recomputes it.
- Everything that uses the merge-base follows: file diffs, Open All Changes, the branch commit list, the Branch row
  (`main (base: origin/main)`) and Review Branch (an upstream base counts as a compared base).
- Tests: unit cases for upstream / no upstream / gone upstream / feature branches; the integration test pushes to
  a local bare remote and checks the list before and after the push.

`npm run check:full` passed: 329 unit tests, 116 integration tests, the packaging gate and the VSIX smoke test.

## #102 — Sessions panel: remove Pin / Unpin ✅

Branch: `feature/remove-pin`. User decision (2026-12-09), recorded in #102: since #98 the order is manual, so Pin
only added the word "pinned"; it is removed.

- `sunbeam.pinSession` / `sunbeam.unpinSession` are gone from `package.json` and `SessionsPanel`; rows have no
  `pinned` marker, no `pinned`/`unpinned` context-value token and no "Pinned: yes" tooltip line.
- `pinned` is removed from `SessionRecord`, `SessionService.setPinned` and the replacement patches ("New Session from
  This One" keeps the group only). The chat's scroll "pinned to bottom" state is unrelated and unchanged.
- Stored records that still have `pinned` load as before (records are untrusted input and only need an `id`); the
  field is ignored and stays in storage, harmless. Unit tests cover loading a legacy record from `workspaceState`
  and rendering it.
- The `store-v1` golden snapshot dropped `pinned: false`.

`npm run check:full` passed: 328 unit tests, 116 integration tests, the packaging gate and the VSIX smoke test.

## #61 — IDE actions: Fix with Sunbeam, Source Control Add to Chat, Fix Test, Resolve Merge Conflicts ✅

Branch: `feature/ide-actions`. Decisions (user, 2026-12-09) recorded in #61: attach and draft, never send; target
like Add Selection to Chat with a New Session… fallback; SCM attaches the diff; tests via diagnostics plus a Test
Explorer action; conflicts from the Merge Changes group, its files and the editor title; errors and warnings only.

- **Verified (VS Code 1.150's built-in Git extension):** Source Control group ids are `merge`, `index`,
  `workingTree`, `untracked` (`scmProvider == git`). Resource-state commands get the selected states as separate
  arguments; group commands get the groups (`id`, `resourceStates`). `testing/item/context` passes the `TestItem`
  and has the `testResultState` context key. `Repository.diffWithHEAD(path)` diffs the working tree against the
  index (`git diff -- path`), so `GitService.fileChange` uses `diffWith('HEAD', path)` for staged and unstaged
  changes.
- **Failing tests:** reading another extension's test results (`vscode.tests.testResults`) is proposed API, so
  the Test Explorer action sends the test's name and source only; failures that a test extension publishes as
  diagnostics get Fix with Sunbeam like any problem.
- **Draft:** `setInput(..., { onlyIfEmpty: true })`, so a draft being written is never replaced (chips still
  added). Attachments go through `ChatPanels.attach`, which opens the chat.
- **New Session…:** `sunbeam.newSession` now takes an optional folder; `FormPrefill.harnessId` and `replaces` became
  optional so the form can start on a folder without replacing a session (tree-item arguments from menus are
  ignored).
- **Session choice** uses `isWithinRoots` on each connected session's cwd and additional directories, so a session
  in a worktree of the same repository does not receive files of the main checkout.
- **Tests:** unit `test/unit/ideContext.test.ts` (problem, test, diff, new-file and conflict attachments, context
  lines at file edges, truncation, conflict-marker detection incl. CRLF). Integration
  `test/integration/ideActions.test.ts` against a temp repo with a real merge conflict: the quick fix via
  `vscode.executeCodeActionProvider` (error yes, hint no), SCM diff and new-file chips, conflicts from the group and
  the editor command, Fix Test, a draft being written is kept.

## #82 — Code review: review actions and finding cards for Codex, Claude Agent and Antigravity ✅

Branch: `feature/code-review`. Scope widened to Claude Agent and Antigravity (user, 2026-12-09); decisions recorded
in #82: parse known text formats into cards; Claude without an effort level, commit via the prompt; actions in
Session Info, the palette and a composer Review button; Review Commit… picks from the branch's commits.

- **Verified with a raw ACP probe** (temp repo with a planted off-by-one bug, 2026-12-09):
  - Codex (`codex-acp` 2.13.0) advertises `review`, `review-branch` (base branch), `review-commit` (sha). It sends
    **no `review` events** over ACP, contrary to the item's premise: the result is one `agent_message_chunk` with
    `- [P1] <title> — /abs/path:3-3` and an indented body.
  - Claude Agent (0.116.0) advertises `code-review` and `security-review`, no `/review`. `/code-review low` answered
    `math.ts:3 — important — <text>` as plain text; no `ReportFindings` tool call reached ACP.
    `/code-review <branch>` ran `git diff main...HEAD; git diff HEAD`: it compares with the default branch, not
    the session's base (`develop` in the probe), so Sunbeam uses it only for the uncommitted review (deviation
    from the planned branch → `/code-review <branch>`; the prompt names the exact merge-base instead).
  - Antigravity (1.5.2) advertises only `plan`, `logout`, `usage`: always the review prompt.
- **Command choice by advertised commands, not harness id** (`reviewCommands.ts`): Codex's commands only when all
  three are advertised (a lone `review`, like the `composer-row` mock's, is not trusted to review the working
  tree); `/review-branch <base>` only when the merge-base was computed against a branch (`merge-base` or
  `default-branch` source), else the prompt with the start commit.
- **Review turn detection:** a user prompt starting with `/review`, `/review-branch`, `/review-commit`,
  `/code-review` or `/security-review`, or containing the prompt's "Report each finding in exactly this format:"
  line. Stateless, so cards survive reloads and replays; the next user prompt ends the turn.
- **Paths:** relative locations resolve against the cwd; a link needs an existing file inside the roots
  (`FileExistenceCache`), and the host re-checks it on click. "Ask agent to fix" goes through
  `SessionService.submit` (queued while a turn runs).
- `GitService.branchCommits` (Git extension `log` with `<merge-base>..HEAD`, max 100) feeds Review Commit….
- **Tests:** unit `test/unit/review.test.ts` (command choice per harness, prompt detection, Codex and Claude
  output as captured, fences, fix prompt, chat items only in review turns, message parsing); integration
  `test/integration/review.test.ts` with mocks `review-codex` and `review-plain` (Codex commands from Session
  Info args and the palette, the composer QuickPick, cards, link opens at the line, missing file not linked,
  Ask agent to fix, fallback prompt with the merge-base, typed SHA, closed session refused).
- Follow-ups not done: inline review comments on diffs (#64). If an agent starts sending structured findings,
  normalize them into the same `ReviewFinding`.

## #89 — Chat: voice dictation into the composer and the prompt editor ✅

Branch: `feature/dictation`. Decisions (user, 2026-12-09) recorded in #89: VS Code Speech bridge (VS Code's Editor
Dictation into a scratch editor); privacy is VS Code's setup, and the UI and README say so; insert into the draft at
the cursor, never auto-send; mic in the chat composer and the prompt editor; finish with Insert / Cancel buttons.

- **Why a bridge:** webviews get no `media` permission (VS Code's main-process permission handler grants media only
  to `vscode-file` workbench origins), so `getUserMedia` in the chat is impossible. Editor Dictation works in any
  text editor, so `src/chat/dictation.ts` opens an untitled document "Sunbeam Dictation" in the chat's (or prompt
  editor's) group and runs `workbench.action.editorDictation.start` there.
- **Not awaited:** the start command's promise settles only when dictation ends (sometimes never), and it resolves
  without error even with no microphone or provider, so availability cannot be detected up front. Extensions cannot
  read `hasSpeechProvider`. The only pre-check: no `ms-vscode.vscode-speech` and `dictation.enabled` false → a
  notice with "Install VS Code Speech" / "Dictation Settings". A rejected start cleans up and shows the same notice.
- **Finish:** `sunbeam.dictation.insert` / `.cancel` in `editor/title` (`when`: `sunbeam.dictating`, untitled,
  `resourceFilename == 'Sunbeam Dictation'`) and the palette. Insert stops dictation, trims the text, empties the
  document with a WorkspaceEdit (so closing asks nothing), closes its tab and inserts at the cursor. Closing the tab
  cancels (`tabGroups.onDidChangeTabs`).
- **Host ↔ webview:** new messages `dictate` (webview → host), `insertText` and `dictation` (host → webview) in both
  protocols. A hidden chat webview is destroyed, so `insertText` queues (`pendingInserts`) until the next `ready`
  instead of going through `pendingInput`, which replaces the input.
- **Draft persistence (side fix):** the composer saved only `{sessionId}`, so hiding the chat lost the draft. It now
  saves the draft and selection in webview state and restores them for the same session.
- **Tests:** `test/integration/dictation.test.ts` (6, with a fake `EditorDictation` seam on `api.dictation`): mic
  placement, insert at the cursor, mic-again / Cancel / close, draft survives a hidden chat, failed start, prompt
  editor. Composer and prompt editor toolbar tests list the mic.

## #55 — Agent instructions: ask agents to keep a checklist via the system prompt ✅

Branch: `feature/agent-instructions`. Decisions (user, 2026-12-09) recorded in #55: one text setting with a
per-harness override; Session Info shows it under Other Settings only; the real-agent test is included; the
default wording was made emphatic after real-agent trials (below).

- **Protocol (verified 2026-12-09).** `@agentclientprotocol/sdk` 2.13.2 has `systemPrompt` in the *stable* v1 schema
  (no longer unstable) and in v2. Advertising `sessionCapabilities.systemPrompt` (v2 `session.systemPrompt`), even as
  `{}`, means `append` works; `mode.override` is the extra. So the #55 caveat about `claude-agent-acp` 0.115.1
  advertising only `override` no longer matters; 0.116.0 is current. No `_meta.systemPrompt` fallback.
- **Adapters.** `systemPromptField` (`src/acp/protocol/driver.ts`) builds `{ mode: 'append', content: [text] }`
  only when advertised and the text is non-blank; v1 and v2 use it on `session/new`, `session/load` and
  `session/resume`. `NormalizedAgentCapabilities.systemPrompt`. `loadSession`/`resumeSession` take `SetupExtras`
  (`meta`, `systemPrompt`) instead of a bare `meta`. No `session/fork` yet (not implemented in Sunbeam).
- **Resolution** (`src/harness/agentInstructions.ts`): the harness's `agentInstructions` wins over the global
  setting, even `""`; blank means off. A non-string per-harness value is warned and ignored. `SessionService` reads
  it at every setup, so a reconnect sends the current text (ACP: clients SHOULD send the same value on load and
  resume). Claude Agent keeps the prompt recorded with a resumed conversation until its next compaction.
- **State.** `SessionLive.agentInstructions` (`sent` / `unsupported` / `off`, plus the text), in memory, set at every
  setup. An agent without support is logged at info level (`… agent instructions not sent; the agent does not
  advertise systemPrompt support.`).
- **UI.** "Session Info → Other settings" from #55 is now the Sessions panel's Config → Other Settings (#103). The
  row counts toward Other Settings, which now also shows for sessions that only have this row; subagents have none.
  Clicking it opens the setting.
- **Wording.** The first choice ("For any task with 3 or more steps, create a checklist …") reached Claude Agent
  (it quoted it verbatim) but produced no checklist in 4 runs: chat-only poems and a read-only code-tracing task,
  also with a "load it with ToolSearch if deferred" hint. All its task tools are deferred. The emphatic default
  ("IMPORTANT: … your FIRST action must be to create a checklist …") worked on the code-tracing task twice.
  Chat-only writing never got a checklist with any wording.
- Tests: unit `test/unit/agentInstructions.test.ts` (resolution, package.json default in sync, harness setting
  validation, the row and Other Settings count; against the mock agent: v1/v2 advertised → appended on new and
  resume, v1 load, not advertised → not sent + info log + `unsupported`, off). The mock agent advertises
  `systemPrompt` per scenario, rejects it when not advertised, in non-`append` mode or empty (-32602), and echoes
  it (`saySystemPrompt` step). Real agent (`npm run test:real-agent`): a read-only code-tracing prompt on this repo
  that never mentions checklists produces ≥ 3 plan steps and a Plan section in Session Info.

## #106 — Sessions panel: Remove button for finished subagents ✅

Branch: `feature/remove-finished-subagents`. Decisions (user, 2026-12-09) recorded in #106: Remove only (no "Clear
Finished", no auto-hide); Remove hides the row but keeps the subagent in memory; subagents keep no Context row.

- **Finished** (`subagentFinished` in `src/views/sessionPresentation.ts`): the subtree's aggregate state is neither
  `running` nor `requires_action`, so `idle`, `unknown` and never reported count as finished. Using the aggregate
  keeps Remove off a subagent whose nested subagent still runs (Remove would hide it too).
- **Context value:** `sunbeam.subagent` + `worktree` + either `finished` or (still active and `capabilities.cancel`)
  `cancellable`. `sunbeam.removeSubagent` (`close`) shows inline and in the context menu (`2_session@2`) on
  `\bfinished\b`; it is hidden from the Command Palette like Cancel Subagent.
- **Hiding** is view state in `SessionsTreeProvider` (a set of removed ids, not persisted, like the subagents
  themselves). `isShown(id)` checks the node and its ancestors; the Subagents node and its count use the remaining
  children. On every store flush, removed ids that left the store are forgotten and ones whose subtree is active
  again are restored (their parent row refreshes), so a reappearing subagent stays until removed again.
- **Info Panel:** Remove prunes the drill stack with `isShown`, so it pops back to the nearest visible ancestor.
- Small decisions:
  - Remove on a running subagent (stale menu, command with an argument) does nothing.
  - `SessionsPanel.select` (the chat's "show info") on a removed subagent does not unhide it; the reveal fails
    quietly as for any missing row, and the Info Panel still drills in.
- Tests: unit (`subagentRow` context values: finished vs. cancellable, cancelled, unknown, waiting for input, a
  running nested subagent); integration (`infoPanel.test.ts`: Remove hides the row and the Subagents node, the Info
  Panel pops back, the chat still opens, Remove ignores a running subagent, it reappears when running and stays once
  finished again).

## #103 — Sessions panel: Config and Subagents nodes; subagents move out of the Session Info Panel ✅

Branch: `feature/sessions-subagents`. Request (user, 2026-12-09); decisions recorded in #103:

- **Session children:** Config (`settings-gear`, collapsed) holds all six former field rows unchanged; Subagents
  (`type-hierarchy-sub`, expanded, count as description) appears only when the session has subagents.
- **Subagent rows** mirror session rows: the colored status SVG, title, `worktree · <role>` description. Children:
  Config (the subagent's own Model / Mode / Context / Other settings, the working directory from `effectiveRoots`, and
  Account Limits from the root's quota; rows without data hidden) and Subagents (nested, any depth).
- **Read-only:** subagent field rows use `sunbeam.subagentField.*` context values (no Change… / Change Effort… /
  Refresh menus) and have no click command.
- **Click:** a single click opens or reveals the subagent's chat (focus kept) and drills the Info Panel in with the
  whole ancestor path (`SelectionService.focus`), so Back walks up one level; a double click focuses the chat.
  Selecting the row (keyboard, `reveal`) drills in too. Selecting a session or one of its rows resets the stack.
- **Menus** (`viewItem =~ /^sunbeam\.subagent\b/`): Open Chat, Show in Session Info (`sunbeam.showInSessionInfo`;
  inline for worktree subagents), Cancel Subagent (`sunbeam.cancelSubagent`; inline too, `cancellable` only), Copy
  Session ID. `sunbeam.openChat` and `sunbeam.copySessionId` now take subagents; without an argument (Enter on a
  row) they use the row the Info Panel shows.
- **Info Panel:** the Subagents section, its click / drill-in / Open Chat / Cancel / Copy commands
  (`sunbeam.info.click`, `.drillIn`, `.openChat`, `.cancelSubagent`, `.copySessionId`) and `DeferredClicks` are
  gone. Back and the breadcrumb stay. The chat's "show info" action selects the subagent row
  (`SessionsPanel.select` takes subagent ids).
- Small decisions:
  - Show in Session Info is also in every subagent's context menu (inline only for worktree subagents), because a
    click drills in without revealing the secondary side bar.
  - The Info Panel's subagent description used `$(git-branch)` and `—`, which tree descriptions show literally; the
    new rows use the word `worktree`, and the missing state is in the icon and tooltip only.
  - Drag and drop onto a row inside a session (Config, a subagent) counts as a drop on that session.
  - Changes to a subagent refresh its own row (and expanded children) instead of being dropped.
- Tests: unit (`subagentRow`, subagent field rows with inheritance and read-only context values,
  `SelectionService.focus`); integration (`infoPanel.test.ts`: Config / Subagents nodes and nesting in the Sessions
  tree, subagent settings, cancel, click → chat + drill-in, Back / re-click, grandchild path, select / reset /
  removal, an ACP v2 session's subagents; `sessionsPanel.test.ts`: the Config node and its rows).

## #95 — Chat: answered questions (elicitations) expand to show questions and answers ✅

Branch: `feature/elicitation-answers`. Decisions (user, 2026-12-09), recorded in #95:

- Answered cards start collapsed: the summary shows the question and the outcome badge.
- Declined, cancelled and cached cards without stored answers also expand; they list the questions with `—` and
  a note ("No answers (Declined)" / "Answers not recorded.").
- URL-mode cards expand to show the requested URL.
- Accepted answers persist in the transcript cache, like prompts and messages.

Implementation:

- `Interaction.answers` (`src/model/types.ts`) holds the accepted values by field name. `elicitationAnswers()` keeps
  only flat-schema values (string, finite number, boolean, string array) and drops anything else. It runs on the
  agent-facing answer and again when the cache loads, so a malformed cache entry loses only its answers.
- `TrackingBroker` passes the answers to `SessionStore.removePending(key, outcome, answers)`.
- `chatPresentation` adds `answers` (display text by field name) to the elicitation `ChatItem`: enum and
  multi-select values map to their option labels, booleans to Yes/No. An empty answer counts as not given.
- The webview renders answered cards with the shared `collapsible` (key `<item id>/answers`, so the open state
  lives in `RenderContext.open`) and a `<dl>` of questions and answers. Test mode reports `expanded` for
  elicitation cards.
- Tests: unit (broker stores and filters answers, declined has none, display labels; cache load validates
  answers); integration (live accept → collapsed → expand shows Q&A; cached accepted / declined / legacy /
  URL cards expand and stay open across a transcript update).

## #101 — Chat: icon-only Steer button with a steering wheel ✅

Branch: `feature/steer-icon`. Request (user, 2026-12-09), follow-up to #84; decisions recorded in #101:

- Both Steer buttons (chat composer and prompt editor) are icon-only, with the name in the tooltip and the
  accessible name "Steer".
- Codicons have no steering wheel, so `steeringWheelIcon()` in `src/chat/webview/dom.ts` draws one as SVG elements
  (16 px, `currentColor`, like a codicon; no inline styles, so the CSP holds). `data-icon="steering-wheel"` names it
  in the test-mode reports.

## #100 — Sessions panel: folder icon visible; detail rows line up across sessions ✅

Branch: `fix/sessions-panel-alignment`. User report (2026-12-09) after #99. Both causes checked in the VS Code 1.150
custom tree renderer:

- **No folder icon.** With a `resourceUri`, a ThemeIcon whose id is `file` or `folder` is drawn from the file icon
  theme, so `new ThemeIcon('folder')` behaved exactly like `ThemeIcon.Folder` (#99 did not fix it). Seti has no
  folder icons. The Working Directory row no longer sets `resourceUri`; nothing used it.
- **Rows out of line.** `alignIconWithTwisty`: under a parent with an icon, a leaf row's icon moves into the arrow
  column when a sibling that expands has no icon. Account Limits and Other Settings expand and had none, so a
  session with them indented differently. Every detail row now has a codicon: Account Limits `dashboard`, Other
  Settings `settings-gear` (they keep their names as labels).

## #84 — Chat: mid-turn steering (Steer) and Codex async questions ✅

Branch: `feature/mid-turn-steering`. Request (user, 2026-12-09): steer a running turn without cancelling it; the
Steer button sits below the composer, just left of Send / Stop. Requirements and decisions are recorded on #84.

**Live findings (adapter sources, 2026-12-09):**

- `claude-agent-acp` 0.116.0 (v1): `_session/steering` `{sessionId, prompt, _meta?}` →
  `{outcome: "injected" | "startedNewTurn" | "promptRequired"}`, advertised by `initialize._meta.steering.supported`.
  A steer aborts the current generation (or moves a foreground tool to the background) and the original
  `session/prompt` settles only after the steer is answered. The steered message is not echoed. With
  `_meta.steering.idleBehavior: "promptRequired"` an idle session starts nothing. Its v2 path has no
  `_session/steering`: a `session/prompt` during a turn is inserted at priority `now`.
- `codex-acp` 2.13.0: the same extension and fallback, on v1 and v2. On v2 it echoes the steer as a
  `user_message`. Async questions are form elicitations with `_meta.codex.delivery: "async"`; the adapter steers
  the answer into the turn (or starts one).
- `npm run test:real-agent` (new case): Claude Agent answered the steer in 2 ms, replied with exactly the steered
  text and ended the turn `end_turn`. #56's finding (a steered slash command ends the turn) still applies to
  commands.

**Decisions (user):** Steer button left of Send / Stop, `Cmd/Ctrl+Enter`, and the prompt editor; no "steer now" on
queued items. On `promptRequired`, send as a normal prompt. A "Steered" tag on the user message. On v2, Steer is
always offered (sends `session/prompt` at once). Codex async questions keep the session `running`, notify once the
turn ended with the question open, and stay open on Stop.

**What was built:**

- ACP: `NormalizedAgentCapabilities.steering` (v1 from `_meta.steering.supported`, v2 always),
  `ProtocolDriver.steer` / `AcpConnection.steer` returning `SteerOutcome`. v2's `steer` does not wait for the idle
  state (the running turn's own prompt does). `ElicitationRequest.async`; `ClientHandlers` tracks async questions
  apart, so a v1 `session/cancel` does not cancel them.
- Model: `SessionService.steer` falls back to `submit` when idle or unsupported, applies settings commands at once,
  queues with a warning notice when the agent rejects the steer, and on `promptRequired` sends normally. v1 shows
  the steered message before sending (v1 agents may answer before the steer response) and withdraws it on fallback;
  v2 tags the agent's `user_message` by `messageId` (`SessionStore.markSteered`, either order). `PendingRequest.async`;
  `deriveState` counts async questions only once the node is otherwise idle; new `turnActive` (busy for queueing,
  composer, prompt editor) ignores `requires_action` caused by async questions alone. Prompt content building moved
  to `promptContent`.
- Chat: `composer.canSteer`; Steer button (`compass` icon, "Steer"; icon-only steering wheel since #101) in a right-hand
  group with Send / Stop, disabled while nothing is typed; `Cmd/Ctrl+Enter`; placeholder mentions Steer; `send.steer`
  message; "Steered" tag on user messages. Prompt editor: `status.canSteer`, Steer button left of Send.
- Mock agent: `steering` / `steeringError` (v1 `_session/steering`), v2 mid-turn prompts are inserted, steps
  `waitForSteer` and `elicitAsync`; scenarios `steer`, `steer-error`, `steer-none`, `steer-chat`, `async-question`.
- Tests: unit (capability detection; v1/v2 steering with the queue untouched; `promptRequired`; rejected and
  unsupported steering; v1/v2 async questions; state table; `markSteered` order; presentation and message parsing),
  integration (`chatSteer.test.ts`: button position, Cmd/Ctrl+Enter, Enter queues, prompt editor Steer, async
  question across Stop; the composer row has no Steer without support), real agent (above).

**Small choices:** Steer shows only when it can act (a turn runs, the agent supports it). Without support,
`Cmd/Ctrl+Enter` behaves like Enter. An unknown v1 steering outcome is logged and treated as `injected`.

`npm run check:full` passed: 296 unit tests, 97 integration tests, the packaging gate and the VSIX smoke test.
The new real-agent steering case passed against Claude Agent (`npm run test:real-agent`, run with `MOCHA_GREP`).

## #99 — Sessions panel: robot icon on every Model row; folder icon on Working Directory ✅

Branch: `feature/sessions-panel-icons`. Request (user, 2026-12-09), follow-up to #98:

- The Model row uses the codicon `hubot` for every agent, for a consistent look; #98's agent-icon lookup is removed.
- Bug: the Working Directory row showed no icon. #98 used `ThemeIcon.Folder`, which the file icon theme draws, and
  Seti (VS Code's default) has no folder icons. All detail rows now use codicons (`folder`, `hubot`, `play`,
  `pie-chart`). The earlier test checked only the icon id, which is `folder` for both, so it now also checks that
  the icon is not `ThemeIcon.Folder`.

## #98 — Sessions panel: model with effort, icon rows, manual order, open the chat with one click ✅

Branch: `feature/sessions-panel-layout`. Request (user, 2026-12-09); decisions recorded in #98:

- **Session row:** the status icon stays; label = name; description = `<agent> · Model (Effort)`
  (`pinned` / `archived` markers first, as plain words: the old `$(pinned)` prefix rendered as literal text,
  because tree item descriptions do not render codicons).
- **Detail rows:** icons instead of names. Working Directory → `folder` + path; Model → the agent's icon (the chat
  tab's icon, `hubot` when the agent has none; #99 made it `hubot` for all) + `Model (Effort)`; Mode → `play` +
  mode; Context → `pie-chart` + usage. Account Limits and Other Settings are unchanged. The Thought Level row is
  gone; the Model row's context menu has **Change Effort…** (`sunbeam.changeEffort`, `viewItem` token `effort`).
  The names stay in the tooltip and the accessibility label.
- **Order:** fully manual (`src/views/sessionOrder.ts`, `workspaceState` key `sunbeam.sessionOrder`). Rows do not
  move while sessions run; new sessions go to the end (sessions not in the stored order follow in creation order);
  drag and drop (`TreeDragAndDropController`, MIME `application/vnd.sunbeam.sessions`) moves them: dragged down
  after the target, up before it, empty space or a group header to the end. Pinning no longer sorts.
- **Click:** a single click opens or reveals the chat with `preserveFocus: true`; a double click focuses it. VS Code
  expands a row with a command only on its expand arrow, so the click does not expand the details.
- Small decisions:
  - With an effort, a grouped model drops its provider group (`Opus (High)`, not `Opus (Anthropic) (High)`); the
    tooltip keeps it. Without an effort the label is unchanged.
  - Grouped by custom group, dropping on a row or header of another group moves the session into that group. In
    folder, agent and state grouping a drop across groups is ignored.
  - Tree refreshes: with stable rows a batch no longer changed the root, so it fired one event per busy session
    (620 in the 20-session performance test). Changed rows now go out as one event per batch (33).
- Tests: unit `sessionOrder.test.ts` and the updated field-row / description tests; integration: rows and icons,
  the model QuickPick, click opening without focus, the manual order (running, drag up/down/end, reload, custom
  group), `chatSettings` reading the merged Model row.

## #97 — Prompt editor panel: CodeMirror, Plain text / Markdown, next to the chat ✅

Branch: `feature/prompt-panel`. Request (user, 2026-12-09): replace #94's VS Code text editor, which was not user
friendly, with a Markdown editor built on CodeMirror 6 (option B). Decisions (in #97): a separate tab in the chat's
group, just right of the chat tab (this amends #32); Plain text and Markdown in a toolbar list, the last choice
remembered; a Preview toggle; Send and Cancel at the bottom; Cancel or closing the tab discards the text and does
not put it into the composer; #94's pieces removed and #96 closed as superseded.

- Webview `src/chat/webview/promptEditor.ts` (third bundle `dist/promptEditor.js` + `.css`, under the chat's
  webview rules and tsconfig):
  - CodeMirror 6 with `markdownLanguage` and `insertNewlineContinueMarkup` / `deleteMarkupBackward` only, not
    `markdown()`: that function adds HTML, CSS and JavaScript parsers for embedded code (600 KB → 426 KB minified).
    Highlighting uses `tagHighlighter` classes (`md-*`) colored in `promptEditor.css` with theme variables.
  - Toolbar actions are pure edits in `markdownEdits.ts` (unit-tested): wrapping toggles (`*` runs tell bold,
    italic and both apart), line prefixes for heading, quote and lists (a list replaces the other kind's marker), a
    fence for multi-line code, and a link with `url` selected.
  - State (`vscode.setState`: session, text, format) restores the text after a reload.
- Host `src/chat/promptEditor.ts` (`PromptEditors`): one `WebviewPanel` per session (`retainContextWhenHidden`, since
  it is small and its text must survive the chat being in front), `WebviewPanelSerializer`, status (Send allowed or
  `composerDisabledReason`) pushed on every store change, `sunbeam.chat.promptFormat` updated from the list.
  `ChatPanels.chatColumn()` places the panel; the chat tab is active when Edit is clicked, so VS Code opens the new
  tab right of it.
- **Keys:** VS Code's webview host forwards every key to the workbench, even when the page handled it (checked in
  `pre/index.html` of VS Code 1.150), and turns `Cmd/Ctrl+Z` into an `execCommand('undo')` that CodeMirror's history
  would not see. CodeMirror handles the shortcuts itself, and keybindings with
  `when: activeWebviewPanelId == 'sunbeam.promptEditor'` (the context key holds the panel's view type; checked in the
  workbench source) bind them to a no-op command (`sunbeam.promptEditor.handledInWebview`, hidden from the palette).
- CSP: the chat's strict policy (nonce, no `unsafe-inline`). CodeMirror's styles arrive as constructable style sheets,
  with `EditorView.cspNonce` as the fallback; a test checks they apply.
- Packaging: budget `dist/promptEditor.js` ≤ 512 KB; allowlist and `.vscodeignore` include `dist/promptEditor.css`.
  `scripts/third-party-notices.mjs` now counts only modules with code in an output, so tree-shaken packages are not
  listed (26 → 16 packages).
- Deviations from the item:
  - **Link has no shortcut.** `Cmd/Ctrl+K` is VS Code's chord prefix and would also reach the workbench.
  - **Search** uses VS Code's find widget (`enableFindWidget`), not `@codemirror/search` (VS Code turns `Cmd+F` in
    a webview into its own find anyway).
  - The panel tab has no icon: `WebviewPanel.iconPath` takes only image files.
- Not verified by the tests: tests send synthetic key events into the page, so the keybindings that swallow the
  forwarded keys are not exercised. Try `Cmd+B`, `Cmd+I` and `Cmd+Z` by hand; the side bar must not toggle.
- Tests:
  - unit (`markdownEdits.test.ts`): every action, toggling off, bold and italic together, list kinds, partial-line
    selections;
  - integration (`promptEditor.test.ts`, mock scenario `prompt-editor`): the tab's group and position, Markdown with
    highlighting, CodeMirror styles under the CSP, the toolbar and the bottom bar; Edit again reveals it and keeps the
    text; Bold button, `Cmd/Ctrl+I`, numbered list, Preview and its pressed state; Plain text hides the tools, keeps
    the text, ignores `Cmd/Ctrl+B` and is remembered; Send (`Cmd/Ctrl+Enter`) sends, empties the composer and shows
    the chat; Cancel and closing the tab discard, and the composer keeps its text after the chat reloaded; Send
    disabled with the reason while disconnected, Edit disabled.

`npm run check:full` passed: 284 unit tests, 93 integration tests, the packaging gate (`dist/promptEditor.js`
416.5 KB of 512 KB) and the VSIX smoke test. Not tried by hand in the Extension Development Host.

## #94 — Chat composer: rich prompt editor (Markdown) ✅

> Replaced by #97: the text editor, `sunbeam-prompt:` documents and the status bar item below are gone.

Branch: `feature/prompt-editor`. Request (user, 2026-12-09): an Edit button after History opens the prompt in an
editor panel that supports several formats (Markdown first, using VS Code's Markdown editing), with Send copying the
prompt to the composer, sending it and closing the editor; the composer's text goes into the editor. Decisions
(in #94): VS Code's own text editor, no webview (#32); Send as a status bar item plus `Cmd/Ctrl+Enter`; one editor per
session; it opens beside the chat; closing a changed editor uses VS Code's own Save / Don't Save / Cancel question
(an extension cannot suppress it or ask first), where Save keeps the text in the composer.

- `src/chat/promptPaths.ts` (pure): the scheme, `PromptFormat` (only `MARKDOWN` for now: more formats are another
  extension), file names ("Prompt - \<title>.md", unsafe characters replaced, cut at 60) and
  `/<session id>/<n>/<name>` paths. A new `n` for every opening means VS Code never reuses a stale cached document.
- `src/chat/promptEditor.ts`: `PromptEditors` registers an in-memory `FileSystemProvider` for `sunbeam-prompt:`, the
  status bar item, `sunbeam.sendPrompt` and tab tracking.
  - A save by VS Code (`writeFile`) is the user keeping the text: it replaces the composer's text.
  - Send writes the text to the provider, reverts the editor (so it is no longer dirty) and closes its tab, so no
    save question appears.
  - A tab closed without Send or Save restores the original text only if the composer is empty. (A hidden chat
    tab used to drop its typed text; since #89 the draft persists in webview state.)
  - A prompt editor restored after a window reload reads as empty while its session exists. Send and Save still
    work, from the session id in the path.
- `ChatPanels`: `sendPrompt()` sends with the composer's attachments through the same `submit()` as the composer
  and empties the composer; `setInput()` replaces the composer's text (new host message `setInput`, held until the
  webview is ready, or until the tab opens). New webview message `editPrompt`, top-level sessions only.
- `composerDisabledReason()` (`chatPresentation.ts`) is shared by the composer and Send, so Send refuses with the
  same reason (disconnected, reconnecting, read-only) and keeps the editor open.
- `package.json`: command `sunbeam.sendPrompt` (palette only in a prompt editor), keybinding `cmd+enter` /
  `ctrl+enter` when `editorTextFocus && resourceScheme == sunbeam-prompt`.
- Implementation choices: the composer keeps its text while the editor is open; Send needs text (attachments alone
  are not sent from the editor); the keybinding uses `resourceScheme` instead of a new context key.
- Tests:
  - unit (`promptPaths.test.ts`): file names, unsafe characters, long titles, the session id round trip, other paths;
  - integration (`promptEditor.test.ts`, mock scenario `prompt-editor`): the button; Markdown editor beside the chat
    with the composer's text and the status bar item; Edit again focuses the same editor; Send sends the edited text,
    empties the composer and closes the editor; Save keeps the text in the composer; closing unchanged or reverted
    leaves the composer, and brings back a dropped draft; Send refuses while disconnected and Edit is disabled. The
    button-row test lists the new button. VS Code's save dialog itself cannot be driven in tests: "Don't Save" is
    simulated by revert + close.

`npm run check:full` passed: 281 unit tests, 91 integration tests, the packaging gate and the VSIX smoke test. Two
earlier full runs on a busy machine (about 60 s instead of 35 s) timed out in the chat completion "stacked" test and
the chat scroll suite, which passed on their own and in the final run (known flakes under load, #39, #50). Not tried
by hand in the Extension Development Host or against the real agent.

## #93 — Extension icons: sun for the activity bar and a gold sun Marketplace icon ✅

Branch: `feature/sun-icon`. Request (user, 2026-12-09): replace `{AI}` (#45) with a sun that matches the name
Sunbeam. Decisions: outlined, 8 rays alternating long and short but close in length; add a Marketplace icon, the
same sun filled yellow/gold with a darker gold outline.

- `media/sessions.svg` (activity bar container, sessions view, default chat tab icon): 24×24,
  `stroke="currentColor"`, width 1.5, round caps and joins, no fill, like the built-in icons. Circle r 4.5 at the
  center; rays start at radius 7, the 4 straight ones end at 10.75 (with the caps 0.5 from the edge), the 4 diagonal
  ones at 10 (length 3 vs 3.75).
- Marketplace icon: `"icon": "media/icon.png"` (128×128 PNG; `vsce` does not accept SVG), rendered from the
  committed source `media/icon.svg` with `rsvg-convert -w 128 -h 128 media/icon.svg -o media/icon.png`. Same layout
  as capsule rays, fill `#FFC83D`, outline `#B07A00` (width 4), transparent background. Both files are under
  `media/`, which the VSIX allowlist already includes.
- Checked by rendering the activity bar icon at 24 px and 192 px with the light (`#424242`) and dark (`#C5C5C5`)
  foregrounds, and the Marketplace icon on white and `#1F1F1F`.
- `media/info.svg` (Session Info) is unchanged.

## #62 — Chat & navigation: keyboard shortcuts and composer prompt history ✅

Branch: `feature/keyboard-shortcuts`. Decisions (user, 2026-12-09, recorded in #62): history from the session
transcript; arrows recall on the first / last line; Shift+Tab only in the composer; the keyboard commands target the
last active chat tab, then the selected session.

- `package.json`: command `sunbeam.toggleChatFocus` ("Toggle Focus Between Editor and Chat") on
  `cmd+escape` (macOS) / `ctrl+escape`, with no `when` clause so it works from the editor, a chat tab or a panel;
  `alt+k` on `addSelectionToChat` when `editorTextFocus && editorHasSelection`. Users can rebind both.
- `ChatPanels`: `activeChat()` (the chat tab that is the active editor) and `lastActiveChat()` (tracked from
  `onDidChangeViewState`, kept after the tab closes while the node exists). `chatCommands.ts` remembers the last text
  editor to go back to. Add Selection uses the last active chat's root session if it is connected, else the selected
  session, else the old picker.
- Composer: `ChatView.composer.history` (`promptHistory()` in `chatPresentation.ts`: user messages of the whole
  transcript, before a `/clear` too, blank ones and repeats in a row dropped, last 100) and `canCycleMode`.
  `src/chat/webview/promptHistory.ts` (pure) does the browsing; the draft is kept until the text is sent or replaced.
  A recalled `/command` does not open the completion list.
- Shift+Tab posts a new `cycleMode` webview message; the host applies `nextMode()` (`model/config.ts`) through
  `SessionService.setConfig`. Without a mode to cycle it moves the focus back.
- Implementation choices: Escape is handled on the whole document, after the completion list has had it (it marks the
  event handled); it cancels whenever a turn runs and the header allows cancel, even with text typed. Editing a recalled
  prompt and then browsing again drops the edit.
- VS Code 1.150 defaults checked in the workbench bundle: `Ctrl+Esc` is also bound on Linux only, in comment widgets
  and in VS Code's own chat while a request runs; `Alt+K` in the Keybindings editor's search and accessibility help.
  None of these clash with ours in practice.
- History button (user request, same day; decisions in #62): newest first, filtered by the input, up to three lines
  per row, picking replaces the input without sending. It reuses the completion popup (`showSuggestions()` with kind
  `history`, class `.history`: full-width list, no details pane, `-webkit-line-clamp: 3`). `filterHistory()` in
  `promptHistory.ts` (pure) filters with `matchLabel()`. Implementation choices: "No matching prompts" when nothing
  matches, and Enter then only closes the list; slash-command completion waits while the list is open; opening it with
  text typed filters by that text.
- Test mode: `rendered.attachments` (chip labels); `testKey` takes `shift` and bubbles, so document listeners see it.
  `rendered.suggestions` also reports `empty`, `lines` per row and `detailsShown`.
- Tests:
  - unit (`keyboard.test.ts`): history browsing, draft, reset, entries arriving while browsing, first/last line,
    `promptHistory()`, `filterHistory()`, `nextMode()` with config options, legacy modes, unknown values and single choices;
  - integration (`chatKeyboard.test.ts`, mock scenario `keyboard`): recall and draft, Shift+Tab through legacy modes,
    Escape closing the list then cancelling (`cancelled`), the focus toggle both ways, Alt+K going to the last active
    chat with a second session connected and no picker; the history list's order, three-line rows, no details
    pane, filtering, the empty state, picking without sending and the button closing it. The button-row test lists
    the new button.

- Alt+K now falls back to the selected session when the last active chat is disconnected. With multiple
  connected sessions, this avoids an unnecessary picker. The focus shortcut still opens a disconnected chat.

`npm run check:full` passed: 276 unit tests, 85 integration tests, the packaging gate and the VSIX smoke test. Not
tried by hand in the Extension Development Host or against the real agent.

## #91 — Chat composer: button row under the input ✅

Branch: `feature/composer-button-row`. Request (user, 2026-12-09): line the composer's buttons up in a row under the
input; Send (paper plane) and Attach (now a paper clip); remove the "@" button; add a slash-command button. Decisions
(in #91): tools left and Send at the right end; the slash button shows "/" and replaces the typed text; Send becomes
Stop while a turn runs and the input is empty; typing `@` still opens the file picker.

- `main.ts`: the input takes the full width; below it a `.button-row` with a `.tools` toolbar (attach, slash) and the
  Send button. Send has a mode: Stop when the composer is running, the header allows cancel, and nothing is typed or
  attached (`stopMode()`); it is refreshed on every input change, attachment change and view update. The slash button
  is disabled while the composer is disabled or there are no commands.
- Implementation choice: the composer's separate Cancel button is removed; the header's Cancel button stays.
- Test mode: `rendered.composer` reports the row (buttons in order with action, icon, title, disabled), whether it
  is under the input, whether Send is at the right end, and any other button beside the input.
- Tests:
  - integration (`chatComposer.test.ts`, mock scenario `composer-row`): the row's order, icons and position; the
    slash button replacing a draft and listing every command; Send → Stop → Send while typing → Stop cancelling the
    turn (`cancelled`);
  - real agent: the slash button listed Claude Agent's 60 commands, and Stop cancelled a running turn (`cancelled`).

`npm run check:full` passed in a clean checkout: 264 unit tests, 79 integration tests, the packaging gate and the VSIX
smoke test. The new real-agent test passed.

## #81 — Chat: setting and header toggle to hide or show tool calls ✅

Branch: `feature/hide-tool-calls`. Request (user, 2026-12-09): a setting and a header button to hide tool calls; when
hidden, one line with the running tool, replaced by the next, then only the count. Decisions (in #81): a count per run
of consecutive tool calls; failed calls still show and are counted ("5 tool calls, 1 failure"); the line is not
clickable.

- Setting `sunbeam.chat.showToolCalls` (default `true`). `ChatPanels` adds it to the view and re-sends every
  open chat when it changes. The webview's `toggleToolCalls` message flips it in the scope where it is set (workspace
  folder, workspace, else user), so a workspace value is not hidden by a user-level change.
- Webview: grouping is pure (`src/chat/webview/toolGroups.ts`). `main.ts` hides the non-failed tool cards (CSS
  class) and keeps one line per run before its first tool call, updated in place so the spinner keeps turning. The
  running line is the newest tool call in progress, else the newest pending one. The header button sits before Show
  in Session Info.
- Group lines are always laid out (`content-visibility: visible`): with the items' `auto`, a new line measured its
  60px placeholder height.
- Test mode: `rendered` reports `hidden` per tool item, the group lines (`toolGroups`: text, running, one line,
  truncated, the item after it) and the button (`toolToggle`).
- Tests:
  - unit (`toolGroups.test.ts`): runs, the running line, counts with failures, which cards stay;
  - integration (`chatToolCalls.test.ts`, mock scenario `chat-tool-groups`): default shown; the button hides them,
    showing the running tool cut to one line while a permission request holds it; after the turn
    "2 tool calls", "4 tool calls, 1 failure", "1 tool call" with the failed card shown; turning it on in Settings
    brings every card back and updates the button;
  - real agent: a turn with several Read calls showed the running line ("Read File") and then "2 tool calls", with
    every card hidden.

`npm run check:full` passed in a clean checkout (264 unit tests, 76 integration tests, the packaging gate and the VSIX
smoke test). Here the untracked `skills/` folder fails `lint:md`; it is not part of the branch. The new real-agent
test passed.

## #58 — Session Info: a new checklist replaces the finished one ✅

Branch: `feature/new-checklist-replaces-old`. Report (user, 2026-12-09): a new checklist does not clear the old one
in Session Info. Decision (user): option 1 in #58, hide finished earlier checklists.

**Cause (claude-agent-acp 0.115.1 `dist/plans.js`):** the adapter maps Claude Code's checklist tools to one fixed
plan id and always sends the whole task list. With TaskCreate/TaskUpdate, finished tasks stay in the list and the
next checklist's tasks are appended. TodoWrite replaces the list, so it was not affected.

**What was built:**

- `nextChecklistStart(previous, next, start)` (`src/model/plans.ts`) decides where the shown checklist starts.
  - Entries added once every shown entry is completed, also in the same update, start a new checklist.
  - While the earlier entries are unchanged (same text and order), the start is kept.
  - A replaced or reordered list shows whole again.
- `SessionStore` keeps `checklistStart` with `currentChecklistId`, updated on live `PlanUpsert`. It is reset on
  `/clear`, on any reconnect and on removing the checklist. Replayed plans don't set it.
- `visiblePlans` shows the current checklist from `checklistStart`, so the rows and "n/m done" cover the new
  checklist only. `shownPlan` gives the tree items the same view. The chat's plan cards still show the plan as
  sent.
- Tests:
  - a unit test covers growing, finished, new, completed-and-added-in-one-update, replaced and `/clear` cases;
  - a real-agent case asks for TaskCreate/TaskUpdate, makes a checklist, finishes it and starts another. The agent
    sent alpha and beta (completed) plus delta and epsilon; Session Info showed only delta and epsilon.

`npm run check:full` passed: 250 unit tests, 66 integration tests, the packaging gate and the VSIX smoke test.
`npm run test:real-agent` passed (3 tests).

## #57 — Chat: tool call cards with the chat background and the panel-border outline ✅

Branch: `feature/tool-card-style`. Request (user, 2026-12-09): tool calls should have the chat window's background
and an outline in the theme's panel-border color.

- `chat.css`: `.card.tool` gets `background: var(--vscode-editor-background)` and a border color of
  `--vscode-panel-border`, falling back to `--vscode-widget-border`, then `--vscode-descriptionForeground`. Other
  `.card`s keep `editorWidget.background`. The expanded content (diffs, code, terminal output) is unchanged.
- In test mode, the webview's `rendered` report now includes each card's computed background and border color
  (`cardStyle`). It also includes the chat background and the computed `--vscode-panel-border` (`theme`, via a
  hidden probe element).
- Integration test (`chat.test.ts`): every tool card matches the chat background and the panel border, and the
  permission card keeps a different background. It fails without the CSS rule (checked).
- Not checked visually in light, dark and high-contrast themes yet.

`npm run check:full` passed: 249 unit tests, 66 integration tests, the packaging gate and the VSIX smoke test.

## #56 — Slash commands during a turn: settings apply at once ✅

Branch: `feature/immediate-settings-commands`. Request (user, 2026-12-09): slash commands typed during a turn should
run at once, as in Claude Code, not wait in the queue.

**Real-agent findings (claude-agent-acp 0.115.1, ACP v1):**

- A second `session/prompt` with a Claude Code command (`/model`, `/context`) during a turn is held by the adapter
  and runs after the turn ends. Skipping Sunbeam's queue gains nothing.
- An adapter command (`/remote-control`) during a turn is refused ("can't be changed while Claude is working").
- `_session/steering` (`_meta.steering.supported: true`) runs `/model`, `/context` and `/compact` within ~0.1 s,
  but ends the running turn: the reply stops mid-text and the turn ends `end_turn` after the command's output.

**Decision (user):** "Settings only". Commands that map to a config option apply at once without touching the
turn; every other slash command keeps queueing.

**What was built:**

- `settingsCommand(session, text)` (`src/model/commands.ts`) handles `/model`, `/effort`, `/mode` and `/fast` with a
  value. It requires that the agent advertises the command and has a config option of the matching category (legacy
  modes count). The value must be a choice value or name in any case, or on/off/true/false for a boolean option.
- `SessionService.submit`: when the session is busy, such a command goes to `setConfig` at once plus an info notice
  ("Model set to Sonnet"). Other prompts queue as before. Idle sessions still send these commands to the agent.
- **Fix found on the way:** `startSession` awaited the base-ref lookup (git) between the `session/new` response and
  attaching to the connection. Claude Agent's `available_commands_update`, sent ~2 ms after `session/new`, was lost,
  so new sessions had no slash commands until the agent sent them again. Updates are now buffered from the start of
  `session/new` and applied after the setup (`attach(connection, setup, early)`).
- Mock agent: scenario `afterNew` updates (sent right after `session/new`); scenarios `settings-busy` and
  `commands-after-new`.
- Tests:
  - unit tests for the parser and for the busy-session behavior (applied at once; unknown values, other commands
    and plain prompts queue);
  - a unit test for updates during a slow setup;
  - a real-agent case: `/model` mid-turn applies at once, and the turn still finishes its story (`end_turn`).

`npm run check:full` passed: 249 unit tests, 65 integration tests, the packaging gate and the VSIX smoke test.
`npm run test:real-agent` passed (2 tests).

## #54 — Sessions panel: colored status icon on the selected session; "AI Sessions" title ✅

Branch: `feature/session-icon-color`. Request (user, 2026-12-09): the session status icon is no longer colored, and
the Sessions tab title should be shorter ("AI Sessions").

**Cause (verified in VS Code 1.149.1's `workbench.desktop.main.css`):**
`.customview-tree .monaco-list-row.selected … .custom-view-tree-node-item-icon.codicon{color:currentColor!important}`.
A selected custom-tree row draws its codicon in the text color, which drops the `ThemeIcon` color. The current
session is always selected in the Sessions panel, so its status color never showed. Extensions can't override that
CSS. Image icons are drawn as a background image and keep their color.

**What was built:**

- `scripts/gen-status-icons.mjs` writes `media/status/<codicon>.<color>.<light|dark>.svg` for every icon/color pair
  `statusOf` returns (20 files, committed). They use the same `@vscode/codicons` glyphs, filled with VS Code's
  default Light/Dark Modern value of the theme color. `~spin` icons rotate with an SVG `animateTransform`.
- `statusIconFile(status)` (`sessionPresentation.ts`) names the files. `SessionsTreeProvider` sets session rows'
  `iconPath` to the light/dark pair; it falls back to the `ThemeIcon` when no extension URI is given.
  `StatusPresentation` is unchanged, so tooltips, the chat header and Session Info are unaffected.
- `package.json`: the activity-bar container title and the `sunbeam.sessions` view name are "AI Sessions".
  VS Code shows a single view whose name equals its container's title just once.
- Trade-off: high-contrast and custom themes get the default-theme shades, not their own `charts.*` values.
- Tests: a unit test checks that every status has both files, the right fill, and spin only for `~spin` icons. The
  integration test's `iconId` reads the codicon id from the SVG file name and checks the light/dark pair.
  `test/support/treeIcons.ts` (`codiconOf`) does the same for the phase 7/8 tests.
- Not checked visually yet (the colors in a real window, and the spin animation).

`npm run check:full` passed: 244 unit tests, 65 integration tests, the packaging gate and the VSIX smoke test. The
first two runs had chatScroll timeouts under load (#39); they passed alone and in the third full run.

## #53 — Claude Agent plan steps: enable Claude Code's todo tools, verified against the real agent ✅

Branch: `feature/claude-todo-tools`. Report (user, 2026-12-09): plan steps still never show for real Claude Agent
sessions, although the mock-agent tests pass. Needed: test against a real agent.

**Root cause (checked 2026-12-09 against the real agent):**

- Claude Agent ACP 0.115.1 runs Claude Code 2.1.337 through the Agent SDK. In that version, the TodoWrite and Task
  tools (TaskCreate, TaskUpdate, …) are off for models outside a fixed list of older models, including the whole
  Claude 5 family. They come back only when `CLAUDE_CODE_ENABLE_TODO_TOOLS` is true or the launch tool list names
  them (`bwe()` / `Q4e()` in the binary).
- Without those tools the agent never makes a checklist. The adapter then has nothing to map to ACP `plan`
  updates, so Session Info had no steps. The extension's own plan handling was correct.
- A standalone ACP client against the real adapter showed this. With the default env, the agent had no TodoWrite or
  TaskCreate tool and sent no `plan` updates. With `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, TaskCreate and TaskUpdate ran
  and `plan` updates with the checklist entries arrived.

**What was built:**

- `BuiltinHarness.env` (`src/harness/builtins.ts`): the default env for a built-in. Claude Agent's is
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`. `buildHarnessDefinitions` merges it over the registry env (npx launch or binary
  install). A `harnesses[].env` setting merges over it, and a settings `command` keeps it, so a user can still set
  the variable to `0`.
- Opt-in real-agent integration suite: `test/integration/realAgent.test.ts`, run with `npm run test:real-agent`. It
  launches the built-in Claude Agent from the ACP Registry with the developer's own Claude login, asks it to make a
  three-item checklist, and asserts that the steps show under Plan in Session Info. Permission requests are
  cancelled, never granted. The suite is skipped unless `SUNBEAM_REAL_AGENT=1`, which
  `scripts/run-integration.mjs` now passes through, so `npm test` and `check:full` never call a real agent.
- Unit tests: the Claude Agent default env, no default env for Codex, a settings command keeping it, and a settings
  env overriding it.

**Verified:** `npm run test:real-agent` passes with the fix; Session Info shows Plan → alpha, beta, gamma. With
the default env removed it fails, with no Plan section. `npm run check:full` passed: 242 unit tests, 65 integration
tests (the real-agent suite is skipped there), the packaging gate and the VSIX smoke test.

## #52 — Session Info: Subagents after Plan ✅

Branch: `feature/info-subagents-order`. Request (user, 2026-12-09): the Subagents section should come right after Plan
and before Modified Files.

- `InfoTreeProvider.sections()` pushes Subagents (still only when the focused node has children) before Modified
  Files. Order: Branch, Plan, Subagents, Modified Files. Drill-in uses the same order.
- The two section-order assertions in `test/integration/infoPanel.test.ts` were updated.
- Not checked visually yet.

`npm run check:full` passed: 241 unit tests, 65 integration tests, the packaging gate and the VSIX smoke test.

## #51 — Sessions panel: account limits from ACP `quota/status` ✅

Branch: `feature/quota-limits`. Request (user, 2026-12-08): get token limits and current usage through ACP.
Context-window usage (`usage_update`) was already shown; this adds account limits (5-hour and weekly windows,
credit balances, spend caps) from the unstable ACP quota API.

**Verified (2026-12-08):**

- ACP RFD "Quotas and Limits" (listed in `agentclientprotocol.com/llms.txt`): draft, landed as unstable on
  2026-12-07 (`unstable_quota`). Agent capability `quota: {}`, at the top level of v1 `agentCapabilities` and v2
  `capabilities`; no client capability. `quota/status` (no params) returns `{ pools }`; `quota/status_update`
  carries a full snapshot that replaces the previous one. Snapshots are connection-scoped and never replayed. The
  public v1/v2 schema pages do not list the quota types yet.
- `@agentclientprotocol/sdk` 2.13.2 has the types and methods in the v1 and v2 unstable entries. The stable v1
  method table has neither; the stable v1 client does not validate the `initialize` response, so `quota` survives.
- Real agents: none advertise `quota` yet. `claude-agent-acp` 0.115.1 only adds a `_meta.quota` token tally to
  prompt responses and reports `quota_exhausted` failures; `codex-acp` 2.13.0 has nothing. Antigravity (binary)
  was not checked. **Update (#183, 2026-12-12):** Claude Agent 0.117.1 and Codex ACP 2.14.1 now advertise it; the
  Account Limits row below was replaced by the Quota view and status bar items (#183).

**What was built:**

- **Protocol** (`src/acp/`):
  - `NormalizedAgentCapabilities.quota`.
  - `ProtocolDriver.quotaStatus()` and `DriverOptions.onQuota`.
  - `toQuotaSnapshot` (`protocol/driver.ts`) normalizes both versions and never throws. Pools and meters without
    an id are dropped with a warning; wrongly typed optional fields read as unreported; unknown enum strings are
    kept.
  - v1 receives `quota/status_update` in its `'*'` handler (no typed handler in the stable client).
  - `AcpConnection.onQuotaStatus` and `quotaStatus()`. The latter is not wrapped in `withAuth`, so a background
    refresh never starts a login.
- **Model:**
  - `SessionLive.quota` on the root session (one agent process per root).
  - `SessionStore.setQuota` with the change key `quota`.
  - `SessionService.listen` clears the snapshot, follows updates and asks `quota/status` once when the agent
    advertises `quota`; the disconnect clears it. `refreshQuota(id)` logs failures and returns `false`.
- **UI** (`sessionPresentation.ts`, `SessionsTreeProvider.ts`):
  - `Account Limits` field row after `Context`, collapsible, with one child per meter (a pool without meters gets
    one row).
  - The row shows the most constrained meter: highest severity, then highest `usedPercent`.
  - Severity: a reported status wins and an unknown status is neutral. Without a status, 80 % or more is a
    warning and 100 % or more is exceeded. A pool that is `exhausted`, `unavailable` or in an unknown state
    (treated as `unavailable`, per the RFD) makes its meters severe.
  - Values: only what was reported (`—` when nothing, never 0). ISO 4217 units are shown as money, other units as
    `<n> <unit>`. Windows such as `PT5H` read `5 hours`; the reset time reads `resets in 2h`, or
    `reset time passed` once it is over.
  - Command `sunbeam.refreshQuota` (Refresh Account Limits), inline on the row.
- **Mock agent:** `quota` and `quotaError` scenario fields and a `quotaUpdate` step; scenarios `quota` (v1 and v2)
  and `quota-error`.
- **Tests:** `quota.test.ts` (parser, severity, formatting, rows, store), `sessionService.test.ts` (v1 and v2
  fetch, update, refresh and disconnect; no capability; failing `quota/status`) and `sessionsPanel.test.ts`
  (integration: row, children, update, refresh command).

**Decisions:**

- The snapshot is in memory only and not persisted, because account data goes stale. It is not shown for
  subagents, and not in the chat header or Session Info yet.
- Relative reset times are computed when the row renders. They do not tick on their own; a quota update, any
  session change or Refresh renders them again.
- On v2 the SDK validates `quota/status_update` against its schema before our typed handler runs, so a
  notification with, for example, a meter without `meterId` may never reach us. The v1 `'*'` path and the
  responses go through `toQuotaSnapshot`, which drops only the broken entries.

`npm run check:full` passes: 240 unit tests, 65 integration tests, the packaging gate and the VSIX smoke test.
Still to do by a reviewer: F5 with a harness pointing at the mock scenario `quota`. No real agent advertises `quota`
yet.

## #49 — Session Info: plan steps and their status, not only the plan document ✅

Branch: `feature/plan-steps-in-info`. User report (2026-12-08): in plan mode, the Plan section showed only a link to
the plan document, never the steps or their status.

- **Cause (checked against Claude Agent ACP 0.115.1, `dist/exit-plan.js`, `dist/plans.js`):**
  - An approved plan-mode plan is a Markdown `plan_update` (`planId: "plan-mode"`), without steps or statuses.
  - Statuses come only in the checklist (`planId: "plan"`, from TodoWrite and the Task tools).
  - Session Info showed only the plan sent last (#43), and a Markdown plan as one document row.
- **User decisions:**
  - Show both plans: the plan document and the checklist with live statuses.
  - Steps come only from ACP. A first version parsed the numbered items of a Markdown plan as steps; it was removed
    before merging, because parsed steps never update and are not reliable.
- **Model:** `SessionLive.currentChecklistId` next to `currentPlanId`. `PlanUpsert` sets the one of the plan's kind
  (`items` → checklist). `/clear` and reconnects reset both.
- **Session Info** (`InfoTreeProvider`, `infoPresentation`):
  - `visiblePlans`: proposed plan, then the plan document, then the checklist.
  - The checklist lists its ACP entries (status icon, priority, tooltip). A Markdown plan (also the proposed plan)
    has its document row only.
  - With several plans: group rows "Proposed plan" / Markdown title / "Checklist" (was the first entry). The
    checklist's group row shows `planProgress` "n/m done".
- **Tests:**
  - `infoPanel.test.ts` (unit): both kinds shown and replaced per kind; `planProgress` counts checklist entries and
    nothing for a Markdown plan.
  - `planMode.test.ts`: after approval, the plan document plus the checklist with statuses. The mock scenario
    `plan-mode` now sends the checklist like the adapter.
  - `infoPanel.test.ts` (integration): updated for showing both plans; a Markdown plan with list items still shows
    only its document row.

`npm run check:full` passes (rebased on `main` with #51): 241 unit tests, 65 integration tests, the packaging
gate and the VSIX smoke test.
`chatScroll.test.ts` failed intermittently in slow (loaded) full runs, unrelated to this change; tracked in #50.

## #48 — Chat: collapsed tool calls take one line ✅

Branch: `feature/one-line-tool-calls`. Request (user, 2026-12-08): a collapsed tool call showed the whole command,
often several lines; it should take one line and show only what fits.

- **CSS** (`src/chat/webview/chat.css`):
  - Collapsed tool cards: the summary does not wrap, and `.tool-title` is cut off with an ellipsis (`nowrap`, so
    line breaks in multi-line commands become spaces).
  - The fold marker, kind icon and status icon never shrink, so the status stays visible.
  - Open cards wrap the full title and keep its line breaks (`pre-wrap`).
  - Plans and thoughts are unchanged.
- **Tooltip** (`render.ts`): the title span's `title` is the full title. Links in the title keep their own path
  tooltips.
- **Test hook:** rendered tool items report `oneLine` (summary less than two font sizes tall).
- **Test** (`chatScroll.test.ts`):
  - A collapsed long, multi-line command (new tool call `call-long` in the mock scenario `chat-scroll`) is one line
    and its text still holds the whole command; a short title is one line too.
  - Once opened, the card is more than one line.
  - Without the CSS change the test fails ("collapsed: one line").

`npm run check:full` passes: 232 unit tests, 64 integration tests, the packaging gate and the VSIX smoke test.

## #47 — Chat: type and queue prompts while the agent is working ✅

Branch: `feature/queue-prompts-while-running`. Request (user, 2026-12-08): the input did nothing while a session was
working; it should accept prompts and slash commands and queue them, like Claude Code.

- **Model** (`src/model/`):
  - `SessionLive.queuedPrompts` (in memory, not persisted) and `restoredDraft`; `PromptAttachment` moved to
    `types.ts`.
  - `SessionStore`: `enqueuePrompt`, `takeQueuedPrompt`, `restoreQueue`, `takeRestoredDraft`, change key `queue`.
  - `setConnected(false)` restores the queue, so nothing is sent to a reconnected agent unasked.
- **Service** (`SessionService`):
  - `submit()` sends at once when idle. While busy (`promptInFlight`, `running` or `requires_action`), or while
    prompts are already queued, it queues instead.
  - `drainQueue` runs on `state` / `queue` / `connection` changes. It sends the oldest queued prompt once the session
    is connected, not replaying and `idle`. `prompt()` marks the turn in flight before its first `await`, so only
    one prompt is sent per idle state.
  - `cancel()` on a top-level session restores the queue first. This covers the chat, Sessions panel and Session
    Info cancel paths.
- **Chat** (`ChatPanels`, `chatPresentation`, webview):
  - The composer stays enabled while connected; `composer.queued` lists the queued prompts.
  - The webview shows them above the input (clock icon, first line, file count, Edit / Remove).
  - Send's tooltip and the placeholder say "queue" while a turn runs.
  - New messages: `editQueued`, `removeQueued` (webview → host) and `restoreInput` (host → webview).
  - Restored text goes above what is already typed; restored attachments come back as chips.
  - A restored draft waits in the store until a chat panel for the session is ready.
- **Tests:**
  - `sessionService.test.ts`: queued prompts are sent in order after the turn. Cancel (while `requires_action`)
    restores instead of sending; removing one queued prompt works.
  - `chat.test.ts`: composer enabled while running and lists the queue; `restoreQueue` merges text and attachments;
    a disconnect restores; message validation.
  - `chatV2.test.ts`: the composer stays enabled through a v2 turn. A `/status` typed mid-turn is shown as queued and
    sent only after the idle `state_update` (`end_turn`). This replaces the old "enabled → disabled → enabled"
    assertion.
  - Mock scenario `chat-v2`: `commandReplies` for `/status`.
- **Note:** run integration tests with `ELECTRON_RUN_AS_NODE` unset. When it is set (as in a VS Code terminal), VS
  Code starts as plain Node and the run fails with `Cannot find module …/sunbeam-it-…`.

`npm run check:full` passes: 232 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.

## #46 — Chat: `/clear` after a reload neither shows nor clears ✅

Branch: `fix/clear-after-reload`. Report (user, 2026-12-08): `/clear` did not appear in the chat and the chat before
it stayed visible.

- Cause: v1 prompts are recorded locally as `local-<n>`, and the counter restarted with each activation. The restored
  transcript still held `local-1`, `local-2`, … from earlier windows, so a new prompt overwrote an old prompt with the
  same ID instead of being appended. `/clear` then sat at the old position and hid little or nothing. Any v1 prompt
  after a reload could overwrite an old one.
- Fix: `SessionService` adds a per-run ID: `local-<runId>-<n>`. The golden normalizer accepts both forms.
- Test: `v1: a prompt after a reload is added, not merged into a cached prompt…` (`test/unit/sessionService.test.ts`);
  it fails without the fix.
- Prompts already overwritten in cached transcripts stay as they are.

## #45 — Extension icon `{AI}` ✅

Branch: `feature/ai-icon`. Request (user, 2026-12-08): the extension icon should be the letters "AI" in curly braces,
in a clear modern font consistent with the built-in view icons.

- `media/sessions.svg` (activity bar container, default chat tab icon) now draws `{AI}` as strokes: 24×24,
  `stroke="currentColor"`, width 1.5, round caps and joins, no fill, like the built-in icons. No SVG text, so it does
  not depend on installed fonts. It uses the full width: braces at x 0.75–3.75 and 20.25–23.25 (y 4.5–19.5), the
  letters at x 6.25–16 (y 6–18). The `I` is 4.25 units from the right brace, more than the `A`'s foot from the left one,
  because a single stroke looks closer than the slanted `A` (adjusted after review).
- Checked by rendering at 24 px and 192 px with the light (`#424242`) and dark (`#C5C5C5`) foregrounds.
- `media/info.svg` (Session Info) is unchanged.

`npm run check:full` passed: 227 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.

## #44 — Session Info: the Branch row shows the base in use ✅

Branch: `fix/info-branch-refresh`. Report (user, 2026-12-08): the branch information in Session Info was not updating.
Clarified: the branch name updates; the base showed `feature/25-chat-v2-integration`, the session's recorded base,
which was merged and deleted long ago.

- `GitService.branchInfo` shows `shownBase(recorded base, branch, merge-base result)` (`src/git/mergeBase.ts`): the ref
  the merge-base was computed against (the recorded base, or the default branch once it is gone), or the recorded base
  while working directly on it. The row and the diffs now agree.
- The default branch candidate `origin/HEAD` is reported as the remote branch with the same commit (for example
  `origin/main`); `origin/HEAD` only when none matches.
- The recorded `baseRef` is unchanged; it is still tried first.
- Tests: `shown base: …` (`test/unit/git.test.ts`) and the deleted-base check in `test/integration/git.test.ts`.
- Not checked visually yet.

`npm run check:full` passed: 227 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.

## #43 — Session Info: the plan clears on `/clear`, reconnect and a new plan ✅

Branch: `feature/clear-session-plan`. Request (user, 2026-12-08): the plan in Session Info should be cleared when the
clear command runs, when the session reconnects, or when a new plan is created.

- `SessionNode.currentPlanId`: the plan the panel shows. A live `PlanUpsert` sets it, so a new plan replaces the old
  one and an update keeps it. Replayed updates and `hydrate` never set it. `plans` still holds every plan for the chat
  cards and plan links.
- `beginReconnect` (both modes) and `startNewConversation` (the `/clear` prompt, formerly `clearModifiedFiles`) reset
  `currentPlanId` and `hasHadPlan`, so the "No plan" placeholder is gone too.
- `visiblePlans`: the proposed plan (#31) first, then the current plan unless it is empty or removed. Removing the
  current plan shows "No plan"; an older plan does not come back.
- Decision: "a new plan" is any plan the agent sends or changes live under another `planId`. For Claude Agent, a
  plan-mode document is replaced by the TodoWrite checklist that follows it. The document stays in the chat.
- Tests: `the latest plan replaces the shown one…` and `a new conversation (/clear) and a reconnect clear the shown
  plan` (`test/unit/infoPanel.test.ts`), the cache test in `phase8.test.ts`, and the integration test in
  `test/integration/infoPanel.test.ts`, rewritten for one plan at a time.
- Not checked visually yet.

`npm run check:full` passed: 226 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.

## #42 — Chat tabs keep the harness icon ✅

Branch: `fix/chat-tab-icon-race`. Report (user, 2026-12-08): the chat tab no longer showed the Claude icon.

- Cause: a restored tab asks for its icon before the ACP Registry has loaded, gets the default icon, and asks again
  when the registry loads. The two answers were unordered, and the default one often arrived last. The icon cache
  showed it: the Claude icon was cached once, then a default copy was written at every window start.
- Fix: only a tab's newest icon request applies (`LatestRequest`, `src/util/latest.ts`, used by
  `ChatPanelManager.applyIcon`). Each harness still gets its own icon: the `icon` setting when it is a URL or path,
  else the registry icon (Claude Agent, Codex, Antigravity).
- Unit test: `only the newest request per key applies, whatever order the answers arrive in`
  (`test/unit/harnessIcons.test.ts`).
- Not checked visually yet: reload the window with chat tabs open and check their icons.

`npm run check:full` passed: 225 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.

## #41 — Session Info: this session's modified files with Source Control status ✅

Branch: `feature/session-modified-files`. Request (user, 2026-12-08): Modified Files should hold the files changed in
this session, be cleared by `/clear` and when the session restarts, and show the status letter Source Control shows.
Decisions (user): a file that is clean in Source Control keeps its row without a letter; any reconnect counts as a
restart.

- `SessionStore`: no file tracking while a root replays history (`tracker()` returns nothing), and `hydrate` no longer
  rebuilds files from cached tool calls. `beginReconnect` empties the list in both modes. `clearModifiedFiles(id)`
  empties a node and its subagents. Trackers keep the evidence they already counted, so a tool call from before the
  clear is counted again only with new evidence.
- `SessionService.prompt` calls `clearModifiedFiles` for a `/clear` prompt. `isClearCommand` (`src/model/commands.ts`)
  is shared with the chat view (#38).
- `GitService.workingChanges` reads the Git extension's staged, unstaged, merge and untracked changes.
  `scmStatus(index, workingTree)` (`src/git/mergeBase.ts`) picks one letter: untracked is U, a deletion wins, a staged
  add, rename or copy keeps its letter after later edits, otherwise the unstaged letter, else the staged one.
- Info panel agent view: letters from `workingChanges`. Outside a git repository the tool-call kind is still used. The
  row description is now only the edit count; the agent's change kind moved to the tooltip ("Agent change: …") so it
  cannot contradict the letter. The branch view is unchanged.
- Tests: `Source Control letter from staged and unstaged status` (`git.test.ts`), `modified files: only this session
  run, not replayed history` and updated cache and reload expectations (`phase8.test.ts`), `a /clear prompt empties the
  modified files` (`sessionService.test.ts`). The integration expectation for the row description changed too.
- Not checked visually yet: open a session's Session Info and compare the letters with the Source Control view.

`npm run check:full` passed: 224 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test. One
earlier run hit the flaky chat scroll-follow tests (#39); they passed when run alone and in the next full run.

## #38 — Chat: `/clear` clears the chat panel ✅

Branch: `feature/clear-chat`. Request (user, 2026-12-08): the clear command should clear the chat panel of everything
before it.

- `chatItems` (`src/chat/chatPresentation.ts`) starts at the last user message whose trimmed text is `/clear` or
  `/clear …`. The `/clear` prompt stays visible as the first item. `/clearly …` does not clear.
- Only the view changes. The transcript, persistence and cache keep the full history, so live, replayed and cached
  sessions behave the same. The webview already drops items that leave the order list.
- Unit test: `a /clear prompt hides everything before it` in `test/unit/chat.test.ts`.

`npm run check:full` passed: 221 unit tests, 63 integration tests, the packaging gate and the VSIX smoke test.
Repeated integration runs showed flaky chat scroll-follow tests on slow runs, tracked in #39. Run the integration
tests with `ELECTRON_RUN_AS_NODE` unset; a shell inside an Electron app sets it and VS Code then fails to start.

## #40 — Chat header: settings on the harness row ✅

Branch: `feature/compact-chat-settings`. Request (user, 2026-12-08): the setting buttons from #37 took too much space;
put them on the same row as the harness label. Decision (user): keep short labels.

- `HeaderSetting.short` ("Model", "Thought", "Mode") is what the row shows. `label` (the full name) stays in the
  tooltip, `aria-label` and `data-setting`.
- `renderHeader` puts the chips in the subtitle row between the harness and the usage bar; the separate row is gone.
- CSS: chips without a border (`padding: 0 4px`), the value in the normal foreground color, a smaller chevron, the hover
  background and focus outline kept. The subtitle wraps on narrow tabs.
- The test-mode report lists settings as `data-setting: data-value`, so `chatSettings.test.ts` still compares
  against the Sessions panel rows unchanged.
- Not checked visually yet: the tests check what is rendered, not the layout.

## #37 — Chat header: change Model / Thought Level / Mode; both views stay in sync ✅

Branch: `feature/chat-settings`. Request (user, 2026-12-08): the Sessions panel values should update when they are
changed from the chat window.

How a change reaches the views:

- Both views read the store. An agent's `config_option_update` / `current_mode_update` becomes
  `ConfigOptionsReplaced` / `ModeChanged`, and the Sessions panel refreshes the session's rows.
- This was already in place but had no end-to-end test.

What the Claude adapter reports (`claude-agent-acp` 0.115.1, read in `dist/v1/acp-agent.js` and `dist/v2/session.js`;
not tried live):

- It sends `config_option_update` after a typed `/model` (PostModelSwitch hook), on mode changes, Fast mode changes and
  refusal fallbacks.
- No code was found that reports a typed `/effort`, so a thought level changed that way stays stale in both views.
  Reporting this upstream was offered, not done.

Built (user decision: controls in the chat header plus tests):

| Area | Files |
| --- | --- |
| View model | `chatView` → `header.settings` (`HeaderSetting`: option id, label, value from `resolvedLabel`, editable when the root is connected and the node is top-level). The subtitle drops the model when a Model setting is shown; a subagent without its own options still shows its parent's model there. |
| Webview | `main.ts` `settingChip`: a button per setting (label, value, chevron; `aria-label` "Model: … Change"), plain text when read-only. `chat.css` `.settings` / `.setting`. A new `changeSetting` message, validated in `webviewMessages.ts`. |
| Host | `ChatPanels` handles `changeSetting` for top-level sessions through a new `changeSetting` dependency. `extension.ts` binds it to `sunbeam.changeSetting`, the Sessions panel's QuickPick and `session/set_config_option` / `session/set_mode` path. |
| Tests | Unit: header settings (values, order, the resolved model, subtitle, subagent, disconnected) and the message parser. Integration `chatSettings.test.ts` with the new mock scenario `chat-settings.json`: initial values, a change from the chat header, an agent-reported change during a turn, and read-only while disconnected. Each checks the chat header and the Sessions panel rows. |

`npm run check:full` passes: 220 unit tests, 63 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #36 — Sessions panel: simpler expanded rows; the model in use ✅

Branch: `feature/session-rows`. Request (user, 2026-12-08): remove the Session ID row; Model and Thought Level
show "Default" but should show the values in use; rename Usage to "Context"; remove Model Config and Speed for
now; order: directory, model, thought level, mode, context.

What was verified (`@agentclientprotocol/claude-agent-acp` 0.115.1, `dist/session-model.js` and
`session-effort.js`):

- Claude Agent reports `currentValue: "default"` for both options.
- The `default` model choice's `description` is the resolved model's display name ("Opus 5.5"), when the adapter
  knows it.
- The `default` effort choice says nothing about what it resolves to: the CLI resolves it from the Claude
  settings.
- Concrete values (no Default rows; `_meta.jetbrains.air.recommendedValue`) are sent only to clients that
  declare the JetBrains AIR `recommendedValue` capability.

Decisions (user, 2026-12-08):

1. **Resolve on our side; no AIR opt-in.** `resolvedLabel` (`src/model/config.ts`): for a select whose current
   value is `default`, use that choice's description when it is a short single line (≤ 40 characters), else
   the choice's label. The Model row, the collapsed row description and the chat header use it. The row
   tooltip shows both ("Opus 5.5 (Default (recommended))"). Thought Level keeps showing "Default".
2. **Copy Session ID stays** in the session context menu, and the row tooltip now lists the Session ID. The
   field row's menu entry is removed.

Implementation choice: Model Config and Speed are not dropped. They are listed under Other Settings
(`otherSettings` in `sessionPresentation.ts`), so an agent's speed or model config options stay changeable.

Tests:

- Unit: row order and labels, the tooltip ID, Other Settings, and the resolved model (a name, prose, none).
- Integration: the Sessions panel test expects the new rows.

`npm run check:full` passes: 219 unit tests, 59 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #34 — Session title set in the New Session form ✅

Branch: `feature/session-title`. Request (user, 2026-12-08): sessions showed the agent's title, such as "Continue
session", in the Sessions panel and on the chat tab. The user should set the title when creating a session, with a
good default.

Decisions (user, 2026-12-08):

1. The form has a **Title** field, prefilled with the last part of the session's working directory (the new
   worktree's folder, else the chosen folder). No branch name. It follows the folder until edited; cleared, it
   shows the default again.
2. The title is fixed at creation: it is stored as `titleOverride`, and the record gets `fixedTitle: true`. The
   agent's `session_info_update.title` is then shown nowhere (label, chat tab, Session Info breadcrumb, edit diff
   titles). A later rename to empty falls back to the folder name.
3. New Session from This One… prefills the field with the old session's current title. `replacementPatches` no
   longer copies `titleOverride`.
4. Import Sessions stores the title from `session/list` once as `titleOverride`, with `fixedTitle`; without a
   title, the folder name is used.
5. Sessions created before this change are unchanged: without `fixedTitle`, they keep the agent's title as
   fallback.

| Area | Files |
| --- | --- |
| Form | `formModel.ts` (`title` field, `defaultTitle`, `deriveTitle`, `NewSessionPlan.title`); `webview/main.ts` and `protocol.ts` (the field, before the prompt). |
| Model | `SessionRecord.fixedTitle`; `SessionService.startSession` (`start.title`; every session it starts gets `fixedTitle`) and `importSession`. |
| Title | `sessionTitle` skips the agent's title when `fixedTitle` is set. `LinkService` (edit diff titles) and the QuickPick interaction broker now use the same title; before, they read `titleOverride` / the agent's title directly. |
| Tests | Unit: the title default (folder, worktree, typed, cleared, prefill) and the fallback chain with `fixedTitle`. Integration: the default and a typed title both survive `session_info_update` (Sessions panel and chat tab); the replacement form shows the old title; an import keeps its listed title. The `store-v1.json` golden snapshot gains `fixedTitle`. The Session Info breadcrumb test now expects the folder name. |

Implementation choice: `startSession` sets `fixedTitle` for every new session, including ones started through the
API, so "new sessions ignore the agent's title" holds everywhere.

Flaky test seen once: the unit test "phase 8: reconnect after reload … replay vs cache" failed once (`history` was
`undefined`, expected `'cache'`), then passed in four separate runs and in the next `check:full`. Not related to
this change; tracked in #35 (cause: `flush()` did not wait for a write already running; fixed by `4db5ec5`).

`npm run check:full` passes: 218 unit tests, 59 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #32, #33 — New Session form; new session from a closed one ✅

Branch: `feature/new-session-form`. User requests and decisions (2026-12-08):

- **#32:** New Session is a form in an editor tab instead of step-by-step QuickPicks. The user chose it from
  two mockups ("we are likely to add more options in the future").
- **#33:** a closed session can be replaced by a new one. The old one is archived; the form opens prefilled.
  It is offered for any session that is not connected.

| Area | Files |
| --- | --- |
| Form model (pure) | `src/views/newSession/formModel.ts`: values, the choices that depend on them, validation and `toPlan()`. Git and file system lookups are injected. Reuses the pure item builders of `newSessionPresentation.ts`. |
| Host | `src/views/newSession/NewSessionForms.ts`: one form at a time, with the same strict CSP as the chat. Webview messages are checked and handled one at a time, in order. Browse… uses `Prompter.browseFolder`. Create validates again; the form closes only once the session started, else it shows an error. |
| Webview | `src/views/newSession/webview/` (`main.ts`, `form.css`, `protocol.ts`): bundled to `dist/newSession.js` and `.css`. Uses `dom.ts` from the chat webview. Labelled fields with hints and errors (`aria-describedby`, `aria-invalid`). Text fields report while typing (debounced) and on change. Escape cancels; Cmd/Ctrl+Enter creates. |
| Replace (#33) | `src/model/replaceSession.ts` (pure): `inheritedOrigin` and `replacementPatches`. `SessionService.replaceSession` applies them after the new session started. Command `sunbeam.newSessionFromSession` is in the context menu of disconnected rows. |
| Tooling | The second webview has the chat's sandbox rules: its own tsconfig, ESLint `no-unsanitized`, dependency-cruiser (no `vscode`, no Node built-ins, no host modules), a Knip entry, the build, the VSIX allowlist (`dist/newSession.css`) and a size budget (256 KB; 9 KB now). |
| Removed | `NewSessionFlow.ts` (the step flow), `Prompter.stepPick` / `stepInput` and `BACK`. |
| Tests | `test/unit/newSessionForm.test.ts` (8). `test/support/newSessionForm.ts` (`FormDriver`) drives the real webview: fields are set in the DOM and buttons clicked; the webview reports what it rendered. The phase 7, Sessions panel and start-options integration tests use the form. New: replace a closed worktree session. |

Decisions and deviations:

1. **The webview exception** is recorded in CLAUDE.md (Conventions), overview §4 and the phase 7 spec §1. Only
   the chat and this form are webviews.
2. **Replacement origin:** with the same folder and no new worktree, the new session inherits `baseRef` and
   `startCommit` (diffs stay against the same base). It also takes over the extension-created worktree:
   `createdWorktree`, `createdBranch` and `worktreeRepo` move to it and are cleared on the old record. Cleanup
   therefore never offers to remove a worktree that is in use, and archiving here offers no cleanup.
   - Pin, group and rename always move to the new session.
   - The archived old session is unpinned.
   - If starting fails, the old session is left as it was.
3. **A connected session cannot be replaced.** The command says to close it first; the menu item shows only on
   disconnected rows.
4. **Field values:** the same value sent again is no edit (the form re-sends text fields on Create), so a derived
   location keeps following the branch. A new folder starts from its repository's current branch; the re-check
   on Create keeps a chosen source.
5. **Tab icon:** none. `WebviewPanel.iconPath` takes no `ThemeIcon` in VS Code 1.106.

`npm run check:full` passes: 217 unit tests, 59 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #31 — Session Info: proposed plan while a plan-mode plan awaits approval ✅

Branch: `feature/proposed-plan-info`. User report (2026-12-08): in plan mode, Session Info shows no plan.
User decision: show the draft as a proposed plan.

- **Cause (checked against Claude Agent ACP 0.115.1):** the agent sends a plan-mode plan only in its
  ExitPlanMode tool call and in the "Ready to code?" permission request. The tool call is titled
  "Approve Plan", has kind `switch_mode`, and carries the text in `rawInput.plan` and as text content.
  - After approval, the agent publishes the plan as `plan_update` (markdown, `planId: "plan-mode"`). It
    does so only to clients with the `plan` capability, which we advertise. See `dist/sdk-to-acp.js` and
    `dist/exit-plan.js` of the adapter.
  - TodoWrite checklists come as `planId: "plan"`.
  - Our plan pipeline was fine: there was no plan to show until approval.
- **Fix:** `src/model/plans.ts` (pure).
  - `proposedPlan(node)` returns the latest unfinished `switch_mode` tool call with non-empty `rawInput.plan`,
    while the node is `running` or `requires_action`. Its id is `proposed:<toolCallId>`.
  - `findPlan(node, id)` resolves agent plans and the proposed plan.
  - No new store state: the plan is derived from tool calls, so the views still read only from `SessionStore`.
- **Session Info:**
  - The proposed plan comes first and shows as the row "Proposed plan" (`question` icon, "awaiting approval").
  - It opens as a read-only Markdown document like other markdown plans.
  - Open plan documents also refresh on tool-call changes.
  - Approval completes the tool call and the agent's `plan-mode` plan takes over. Rejection fails the tool
    call. The end of the turn hides the proposed plan.
- **Tests:**
  - `test/unit/infoPanel.test.ts` (+3): derivation, ordering and labels; approval, rejection and the end of
    the turn; tool calls that don't count.
  - `test/integration/planMode.test.ts` (1): mock scenario `plan-mode`, which mirrors the adapter's traffic.
    The test holds the request open, checks the row and the document, approves, and sees the agent's plan.
  - `ScriptedBroker.answerWaiting` answers a held request.
- Specs: `04-session-info-panel.md` (Plan section) and overview §6.2.

`npm run check:full` passes: 209 unit tests, 58 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #30 — Chat: tool calls collapsed by default; follow new content at the bottom ✅

Branch: `feature/chat-collapse-autoscroll`. User request (2026-12-08).

- **Tool calls start collapsed** (`toolCard` in `src/chat/webview/render.ts`).
  - Before, a card opened while pending or in progress, with a running terminal or with a diff. Now every card
    shows only its kind icon, title and status.
  - The user's open/closed choice still survives updates.
  - Diff and terminal blocks inside a card are expanded when the card is opened.
- **Follow new content** (`src/chat/webview/scrollPin.ts` (pure) + `main.ts`):
  - **Why the old logic fell short:** it scrolled to the bottom once per `update` if the view was within 80 px of
    it. Every update replaces the changed item's element, and with `content-visibility: auto` a new element is
    sized at its placeholder height (60 px) until the next frame. The scroll then stopped short, and later
    updates no longer counted as "near the bottom".
  - **Pinning:** a `ScrollPin` tracks whether the view is pinned. Reaching the bottom (within 16 px) pins;
    scrolling up unpins. Growth below the view never unpins, because it does not change `scrollTop`.
  - **Following:** a `ResizeObserver` on the list and every item scrolls a pinned view to the bottom whenever
    anything changes size. That covers items getting their real height, details being opened, and the list
    shrinking when the composer grows.
  - A new snapshot pins. Jumping to a request card unpins, unless the card is at the bottom.
- **Test hooks:**
  - The `rendered` report has `scroll` (`pinned`, `atBottom`, `overflows`, `scrollTop`) and `expanded` for tool
    calls. With the `ResizeObserver` it is also sent once the layout has settled.
  - New `testScroll` message (`api.chat.testScroll(id, 'top' | 'bottom')`).
- **Tests:**
  - `test/unit/chat.test.ts`: 5 `ScrollPin` tests.
  - `test/integration/chatScroll.test.ts` (3 tests): follows a streamed reply that overflows the view; in-progress,
    diff and completed tool calls are collapsed; an opened card stays open; scrolled up, the view stays put; back
    at the bottom, it follows again.
  - Mock scenario `chat-scroll`.
  - With following turned off, all three integration tests fail.
- Spec `06-chat-view.md` §2 now says tool cards are collapsed by default and describes following new content.

`npm run check:full` passes: 206 unit tests, 57 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #25 — Chat integration scenario for ACP v2 ✅

Branch: `feature/25-chat-v2-integration`.

- **Mock scenario `chat-v2`** (`test/mock-agent/scenarios/chat-v2.json`, ACP v2 only):
  - a `diff` with `changes` and a `git_patch` that reverse-applies to the file;
  - a second patch that no longer matches the file (stale);
  - an `execute` tool call with an agent terminal: `terminal_update`, then base64 `terminal_output_chunk`s, with a
    multi-byte character split across two chunks, a pause, more output and the exit status;
  - the turn ends with the idle `state_update`.
- **Integration test** `test/integration/chatV2.test.ts` (3 tests):
  - Terminal output shows while the command still runs, decoded as UTF-8 across chunks, with `exit 0` at the end.
  - The composer goes enabled → disabled → enabled and is re-enabled only by the idle `state_update`
    (`stopReason` `end_turn`).
  - The edit-diff link opens a `sunbeam-edit:` left side rebuilt from the patch against the file itself.
  - A stale patch opens the `.diff` patch document instead.
- **Bug found and fixed:** the v2 adapter (`src/model/adapters/adapters.ts`) caught `terminal_update` and
  `terminal_output_chunk` before the shared mapping and passed them on as `Unknown`. As a result, agent terminals
  never reached the model in v2 sessions. The shared mapping (`TerminalUpsert`, `TerminalOutputChunk`) now applies;
  the unit test asserts both events.
- **Flaky test fixed:** "a location link opens the file at the line" (`chat.test.ts`) waits for the editor and its
  selection together. The editor can become active before the selection is applied.
- cspell ignores base64 `"data"` values (mock terminal chunks).
- **Running the gate from an Electron-hosted shell:** if `ELECTRON_RUN_AS_NODE=1` is set (for example, in a shell
  started by an Electron app), `@vscode/test-electron` starts VS Code as plain Node and fails with "Cannot find
  module …/sunbeam-it-…". Unset it first: `env -u ELECTRON_RUN_AS_NODE npm run check:full`.

`npm run check:full` passes: 201 unit tests, 54 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

## #28 — Session start options: defaults, presets, startup commands ✅

Branch: `feature/28-session-start-options`. User decisions (2026-12-08): per-harness defaults plus named presets
picked in New Session; startup commands carry a per-command "re-run on reconnect" flag.

### What was built

| Area | Files |
| --- | --- |
| Settings | `sunbeam.harnesses[].startOptions` and `.presets` (`package.json` schema). `src/harness/startOptions.ts` (pure): parse and validate (invalid parts are logged as "Invalid setting: …" and left out), merge defaults with a preset (an overridden config option keeps its place, `_meta` is deep-merged, commands are appended), presets by id (settings replace built-ins). Built-in preset for Claude Agent: **Remote Control** (`/remote-control`, re-run on reconnect). |
| Protocol | `NormalizedAgentCapabilities.sessionOptions` (v1 `sessionCapabilities.options`, v2 `capabilities.session.options`). `session/new` carries `configOptions` (v1: `type` only for booleans; v2: `type` always) when advertised, and `_meta`. `session/load` and `session/resume` carry `_meta` again (the agent starts a new process; Claude Code reads its options then). |
| Session | `SessionService.startSession(…, { presetId })` records `startPresetId`. Without the capability, options are set one by one with `set_config_option` (`set_mode` for a `mode` option on agents with legacy modes only); options the agent lacks are skipped and logged. `runStartup(id, { initialPrompt })` sends the startup commands in order, then the initial prompt; a failing command adds a warning notice and the rest still run. A reconnect re-sends `_meta` and re-runs the `rerunOnReconnect` commands in the background. |
| New Session | Step **Start Options** after the harness, only for harnesses with presets: "Defaults" first, each preset with a one-line summary (`newSessionPresentation.presetItems`). Changing the harness clears the choice. |
| Tests | `test/unit/startOptions.test.ts` (8: parsing, merging, definitions, step items; v1 with and without the capability, v2 entry types, reconnect), `test/integration/startOptions.test.ts` (1: New Session with a preset). Mock agent: `sessionOptions` (advertise and apply initial options) and `commandReplies` (commands the agent serves itself); scenarios `start-v1`, `start-v1-plain`, `start-v2`. |

`npm run check:full` passes: 201 unit tests, 51 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
smoke test.

### Decisions and deviations

1. **ACP status (checked 2026-12-08):** initial `configOptions` are the RFD "Session options" (Preview since
   2026-12-07), behind `unstable_session_options`. SDK 2.13.2 has them only in its unstable schemas. Claude Agent ACP
   ≥ 0.109.1 and codex-acp ≥ 2.11.0 advertise `options`.
2. **SDK entry points:** the v1 client sends params unparsed, so it stays on the stable entry with the unstable
   `configOptions` type added. The v2 client parses the `initialize` response and would strip `session.options`, so
   the v2 driver now uses `@agentclientprotocol/sdk/experimental/v2/unstable` (a superset; v2 is already behind
   `experimental.protocolV2`). The mock agent uses the unstable entries too, because the stable request schemas strip
   `configOptions`.
3. **Config options are not re-applied on reconnect:** the session keeps whatever the user changed since; only
   `_meta` and the marked commands are sent again.
4. **Remote Control preset:** Claude Agent ACP 0.115.1 serves `/remote-control` itself (it is not a Claude Code
   command) and answers with the session URL. Not yet tried against the real agent (#9). An older adapter would pass
   the text to the model as a normal prompt.
5. **`_meta` keys belong to each adapter** (Claude Agent: `claudeCode.options` = Agent SDK options; `cwd`,
   `permissionMode` and `canUseTool` are managed by the adapter). The spec has no convention for them, so `meta` is
   passed through unchanged and not validated beyond "an object".
6. **Order of the startup:** commands run after the session is set up and before the initial prompt, each as its own
   turn. Permission requests from them go to the user as usual.

## #26 — Unhandled `spawn /usr/bin/git ENOENT` in the integration run ✅

Branch: `fix/26-git-enoent-rejection`.

- **Source: the built-in Git extension, triggered by test teardown.** A temporary `ChildProcess.spawn` hook (not
  committed) captured the call stacks. The Git extension's `Repository.status()` spawned git in the "outside the
  workspace" worktree and the `.git-tests` repository after the Git integration suite had deleted them, while the
  Git extension still had them open. One of those failed spawns surfaced as the unhandled rejection. Our `GitCli`
  was not involved (it wraps every failure as `GitCliError: git … failed`); our own `status()` calls were already
  caught.
- **Fix in the tests** (as the acceptance asks): `test/support/gitClose.ts` `closeRepositories(dir)` closes the Git
  extension's repositories at or under a folder with `git.close` (by root URI; the 1.106 API has no close method) and
  waits for `onDidCloseRepository`. The Git integration and phase 7 suites call it before deleting their temporary
  repositories and worktrees. The "outside the workspace" test first removes its subagent, so nothing reopens the
  worktree.
- **Hardening in `GitService`** (real use: a worktree removed outside VS Code):
  - The `HEAD`/`index` watcher no longer asks for `status()` when the repository folder no longer exists.
  - Each repository's watchers are disposed when the Git extension closes it (`onDidCloseRepository`). Before, they
    lived until deactivation and kept poking closed repositories.
- **Remaining, harmless:** one `status()` our watcher issued for the test's last `git checkout` can still run after
  the worktree was deleted (the Git extension queues it). Its rejection is caught and logged at debug level.
- `npm run check:full` passes (193 unit tests, 50 integration tests on VS Code 1.149.1, packaging gate, VSIX smoke
  test), and its log has no `ENOENT` and no unhandled rejection.

## #13 — Remember the chosen sign-in method per harness ✅

Branch: `fix/13-remember-auth-method`.

- `src/acp/authMemory.ts` (no VS Code API): `rememberingAuthHandler` wraps the sign-in UI.
  - On an auth-required error (`-32000`) it first calls `authenticate` with the harness's remembered method. It
    falls back to the picker when that fails or the agent no longer offers the method; either way the method is
    forgotten.
  - After a successful pick of an `agent`-type method, it remembers the method ID. Only the ID is stored, in
    `globalState` under `sunbeam.authMethods` (harness ID → method ID); never credentials. `terminal`
    methods are not remembered: the agent's own login flow stores its credentials.
  - Requests are queued per harness. When several sessions reconnect at startup, the first shows the picker and the
    others reuse the method it remembered. Cancelling that picker also cancels the requests queued behind it, so
    the user is not asked once per session. Other harnesses are not held up.
  - Stored data is read as `unknown` and validated.
- `src/acp/authentication.ts`: `createAuthHandler` (replaces `quickPickAuthHandler`) with the existing QuickPick and
  `authenticate` / terminal flows; the remembered method is used without any UI and noted in the extension log.
- New command **Forget Remembered Sign-in Methods…** (`sunbeam.forgetAuthMethods`, user decision
  2026-12-08): multi-select of the harnesses with a remembered method; the next sign-in for them asks again (e.g. to
  switch accounts).
- Tests: `test/unit/authMemory.test.ts` (7) and one test in `test/unit/acpConnection.test.ts`: three mock agent
  processes that each require auth (like Antigravity) start together → one picker, all three authenticate, and a
  later connection signs in silently. The Forget command's QuickPick is not covered by an automated test.
- `npm run check:full` passes: 193 unit tests, 50 integration tests on VS Code 1.149.1, the packaging gate and the
  VSIX smoke test.
- Manual check with Antigravity still belongs to #9.

## #24 — File links in tool-call titles, harness icons on chat tabs ✅

Branch: `fix/24-title-links-harness-icons`. Completes two overview §6.3 items left out of phase 6.

- **Title links** (`src/chat/chatPresentation.ts`):
  - `titlePathTokens` finds path-like tokens in a tool-call title: a token with a path separator, or a file name
    with an extension or a dotfile. It strips quotes, brackets and trailing punctuation, takes an optional `:line`
    (or `:line:col`), and skips URLs and `-flags`. At most 10 tokens per title.
  - `titleParts` resolves each token: an absolute path as is, a relative one against cwd, then each additional
    directory. Only candidates lexically inside the session's roots are kept. A token becomes a link when a candidate
    is a known existing file.
  - The host answers existence from `FileExistenceCache` (`src/chat/fileExistence.ts`), an async `fs.stat` + symlink
    check (`isAllowedPath`) behind a synchronous lookup. "Missing" is re-checked after 2 s, "exists" after 30 s. A
    change re-renders the open chats, so a file created by the tool call becomes a link on the next update.
  - The webview sends `openTitlePath { toolCallId, index }`, never a path. The host resolves the index again
    (`titleLink`), checks the file once more, then calls `LinkService.openLocation` (at the line, if given).
- **Harness icons** (`src/harness/harnessIcons.ts`, wired in `extension.ts` → `ChatPanels.adopt`):
  - Source: the harness `icon` when it is an http(s) URL or an absolute / `~/` path, else the ACP Registry `iconUrl`.
    Codicon IDs cannot be tab icons (`WebviewPanel.iconPath` takes only URIs).
  - Icons must be an SVG or PNG of at most 512 KiB. Downloads are cached in global storage under `icons/`, keyed
    by URL, and work offline after that. Local files are keyed by path, mtime and size.
  - Tabs open with `media/sessions.svg` and switch when the files are ready. They are re-applied when the harness
    definitions change (the registry may load after tabs were restored).
- Tests: `test/unit/titleLinks.test.ts` (7), `test/unit/harnessIcons.test.ts` (4). In `test/integration/chat.test.ts`:
  the "Edit chat.txt" title link opens the file, and the tab icon comes from the harness `icon` setting as themed
  light and dark files.
- `npm run check:full` passes: 185 unit tests, 50 integration tests on VS Code 1.149.1, the packaging gate and the
  VSIX smoke test. Not re-run on 1.106.0.

Decisions and deviations:

1. **Themed icons.** The live registry icons (checked 2026-12-08, e.g. `claude-acp.svg`, `codex-acp.svg`) are
   16×16 SVGs drawn in `fill="currentColor"`. As a tab image, `currentColor` is black, which disappears on dark
   themes. SVGs that use `currentColor` are written as a light (`#424242`) and a dark (`#C5C5C5`) variant and passed
   as `{ light, dark }`. Our own `media/sessions.svg` uses `currentColor` too. It was black on dark themes, so it is
   themed the same way and used as the fallback for harnesses without an icon.
2. **`src/acp/roots.ts` moved to `src/util/roots.ts`.** Chat now needs the same roots check, and the architecture
   rules forbid `chat/` → `acp/`.
3. **Files only.** A title path that is a directory is not linked; §6.3 says "resolve to files → open file".
4. Bare words with a dot (e.g. "e.g.") are candidates and get one `stat`. They become links only if such a file
   exists in the roots.

## #27 — One protocol log channel per session across reconnects ✅

Branch: `fix/27-one-protocol-log-per-session`.

- `src/acp/SessionLogSinks.ts` pools Output channels by session ID. A `TrafficLog` bound to a session writes to that
  session's existing channel. Every process after the first adds a separator line,
  `──── Agent process N (reconnected) ────`, so all processes' traffic is in one channel, in order. The channel is
  disposed when the last log that uses it is disposed (on deactivate, as before).
- `ConnectionManager.connect` takes an optional session ID (`SessionService` passes it when reconnecting), so a
  reconnect that fails before `session/resume` is named after the session and logged to its channel, not to a
  `#N` channel. Connections without a session (`session/list` discovery) still get a `#N` channel of their own.
- Redaction, levels and buffering are unchanged. Buffered entries of a new process are flushed when it binds the
  session, after the previous process's exit note. Late stderr lines of a dead process can still interleave.
- Process numbers count per window: after a window reload the first process of a session is process 1 again.
- Tests: `SessionLogSinks` unit tests, and crash → Reconnect → crash → Reconnect against the mock agent
  (`test/unit/phase8.test.ts`). The test checks for one channel with three spawns, two exits, two separators and two
  resumes, in order.

## Phase 8 — Reconnect after reload, resilience, packaging ✅

Branch: `phase-8-reconnect-hardening` (#8; also closes #20). Live ACP docs re-checked on 2026-12-08: Session List,
Session Resume / Load, Session Close, v2 Resume Replay and the `replay_complete` marker, Subagents (resuming).

### What was built

| Area | Files |
| --- | --- |
| Reconnect | `SessionService.restore()` shows every persisted session as disconnected with its cached transcript, and marks a missing cwd. `reconnect(id)` launches the harness in the recorded cwd and tries, in order: `session/resume` (v2 with `replayFrom: {type: "start"}`, retried without replay on `-32602`); `session/load` (history replay); else "cannot reconnect". Concurrent calls share one attempt. `reconnectAll()` (non-archived, not missing) is limited by `src/util/limiter.ts` (setting `reconnectConcurrency`, default 3). `reconnectIfRestored()`: without auto-reconnect, the first Open Chat of a restored session reconnects it. |
| Model | `SessionLive.issue` (`reconnecting`, `missingFolder`, `cannotReconnect`, `exited` with code or signal, `failed`) and `history` (`replay`/`cache`); `divider` transcript items. Store: `setIssue`, `hydrate` (cached items, tool calls, plans, request cards; modified files rebuilt from the cached tool calls), `beginReconnect` (drops subagents; `replay` also clears the history), `endReplay` (response or the root's `replay_complete`), `addDivider`, `reconnectingCount`. |
| Transcript cache | `persistence.ts`: cache file version 2 also stores the tool calls (without `rawOutput`), plans and interactions its items refer to; version 1 files are still read. Setting `transcript.cacheItems` (0 = off). A replay never overwrites the cache until it completed, and an abandoned replay shows the cache again. |
| Resilience | Crash → `issue: exited`, chat banner "Agent exited (code N)" with **Reconnect** and **Protocol log**. Pending cards are cancelled by the connection, tool calls stay as last reported, and terminals without an exit status show "no exit status (disconnected)". A prompt that fails because the agent died no longer records an invented `error` turn end (`AcpConnection.settle()`). `ErrorNotifier` (`src/attention/`): one toast per session per minute with *Show Protocol Log*; startup reconnect failures are summarized in one warning. The Info panel shows a warning row instead of git sections when the cwd or worktree is gone; `GitService.repoFor` refuses missing folders; git lookups in the tree never throw. Terminal output cap is now a setting (`transcript.maxTerminalOutput`, 1 MiB) with a "truncated" marker. Deactivate writes pending caches (including changes still inside the store's debounce window), then `session/close` with a 2 s timeout, then kills. |
| UI | Status icon `sync~spin` while reconnecting (queued sessions too); "Disconnected — \<reason>" labels; `disconnected` context token; **Reconnect** in the context menu and inline; **Reconnect All Sessions** and **Import Sessions from Harness…** in the view menu; status bar `$(sync~spin) reconnecting N · …`. |
| Import | `src/views/ImportSessions.ts` + `importItems` (pure): pick a harness, `session/list` per workspace folder (short-lived connection, paginated, known sessions left out), multi-select, then each picked session gets a record (base ref captured as for a new session) and is reconnected. |
| Packaging and docs | `README.md` (features with screenshot placeholders, harness setup, settings table, privacy: no telemetry), `CHANGELOG.md`, `docs/ROADMAP.md`. `scripts/vsix-smoke.mjs` (`npm run package:smoke`, now part of `check:full`): packages the VSIX, installs it with the VS Code CLI into empty extensions and user-data folders, and runs `test/smoke/` against the installed copy. |
| Tests | `test/unit/phase8.test.ts` (16, including the reload acceptance against real mock agent processes), `test/integration/phase8.test.ts` (4), `test/smoke/vsix.test.ts` (1). Mock agent: `exit` step (mid-turn crash), `afterSetup` live updates after load/resume (re-announcement), `${cwd}` in listed sessions with cwd filtering; scenarios `reconnect-resume`, `reconnect-load`, `reconnect-none`, `reconnect-v2`, `crash-mid-turn`, `stream`. |

### Acceptance criteria

- `npm run check:full` passes: 170 unit tests, 48 integration tests on VS Code 1.149.1, the packaging gate and the VSIX
  smoke test. On 1.106.0, 47 integration tests pass and 1 is pending (#22, as before).
- Reload (unit test against mock agent processes, and integration test through the real views with
  `api.simulateReload()`, which runs the same restore/reconnect path as activation):
  - resume (v1): the cached transcript stays, followed by "Reconnected". Only the re-announced subagent is shown, with
    its live `cancel` capability; a child that is not re-announced is gone;
  - load (v1): the replay replaces the cache ("History replayed by the agent — reconnected"). The replayed
    `subagent_update` grants no cancel and no state until the live re-announcement after the response;
  - neither: "cannot reconnect", the cached transcript is read-only (composer disabled, banner);
  - missing cwd: "missing folder" without a launch, a warning row in the Session Info panel;
  - v2: resume with replay ends at `replay_complete`, followed by the idle `state_update`;
  - without `reconnectOnStartup`, opening the chat reconnects a restored session;
  - concurrency: 5 sessions with a limit of 2 → at most 2 launches at once; queued sessions show as reconnecting.
- Crash (unit and integration): killing the mock agent mid-turn while a permission card is open → state `unknown`,
  issue `exited` code 3, banner "Agent exited (code 3).", the card is cancelled, the tool call stays `in_progress`,
  no turn end is invented, one toast. Clicking **Reconnect** in the chat resumes the session and clears the
  banner.
- `.vsix`: `npm run package:smoke` installs the packaged VSIX into a clean VS Code. The Sessions panel row, the
  Session Info sections and the chat webview (served from the packaged bundle) all work against the mock agent.

### Performance (20 concurrent streaming sessions)

`test/integration/phase8.test.ts` runs 20 sessions of the `stream` scenario at once. Each streams 150 message
chunks plus 30 usage and plan updates over about 1.6 s, roughly 3,600 updates in total. On an Apple Silicon Mac
(three runs):

| VS Code | Wall time | Extension-host CPU | Sessions-tree refreshes | Info-tree refreshes |
| --- | --- | --- | --- | --- |
| 1.149.1 | 1.71–1.75 s | 271–466 ms (16–27 %) | 34–35 | 34 |
| 1.106.0 | 1.72 s | 327 ms (19 %) | 35 | 34 |

The store's 50 ms coalescing holds: about 35 tree refreshes for about 3,600 updates. The test asserts at most
2 × (wall time / 50 ms) + 20 refreshes.

### Decisions and deviations

1. **#20 (session ID collisions), user decision: detect and flag.** Store keys stay ACP IDs. Reconnect drops a
   session's subagents before the agent re-announces them, so the same IDs come back cleanly. A real collision
   with another session's tree is logged once, adds a warning notice to the announcing session's transcript, and is
   refused. A reparenting attempt within one tree is still rejected as before.
2. **Resume before load** (spec order), even when an agent supports both. On v1 that means no replay: the cached
   transcript is shown, followed by a "Reconnected" divider. On v2, resume always asks for a replay from the start.
3. **Replayed items are marked with dividers**, not per item: the replay is followed by "History replayed by the
   agent — reconnected", and a cached history starts with "Earlier history from local cache".
4. **Replayed subagents are shown** (v2: "a replayed `subagent_update` counts" as an announcement), without
   capabilities or state. Children that are neither replayed nor re-announced are not shown.
5. **Queued reconnects show as reconnecting** (`sync~spin`), so the panel shows the whole batch in progress; the
   status bar counts them.
6. **The cache stores referenced tool calls, plans and cards** (format version 2), otherwise a cached transcript
   would show messages only. Request cards that were still open show "Not answered" ("No answer recorded" since #317).
7. **Terminal cap in characters** (1 MiB default), not bytes: the store holds decoded text. v1 client terminals still
   use their own byte limit (`outputByteLimit`) for what the agent receives.
8. **`api.simulateReload()`** is part of the extension API as a test seam. VS Code cannot reload the extension host
   from a test, so it closes all sessions, forgets them and runs the activation restore path.
9. **VSIX smoke test** uses the installed extension folder as the development path, so VS Code runs exactly the
   packaged files (the test checks `extensionPath`). `check:full` now ends with `package:smoke`.
10. **Each reconnect opened a new protocol log channel** with the same name; *Show Protocol Log* opened the newest.
    Fixed by #27 (see below): one channel per session.
11. **Workspace trust**: without trust, startup reconnect waits and runs when trust is granted.

### Follow-ups

- #9: the manual check with the real harnesses should include a window reload and *Import Sessions from Harness…*.
- #13: remembering the auth method matters more now. Startup reconnect can ask once per session for agents that
  need `authenticate` on every new connection (Antigravity). → done (see #13 above).
- #26: the unhandled `spawn /usr/bin/git ENOENT` rejection during the integration run is still there (predates
  phase 8). → fixed (see #26 above).

## Phase 7 — New Session flow, worktrees, session management, attention ✅

Branch: `phase-7-new-session-worktrees` (#7).

### What was built

| Area | Files |
| --- | --- |
| New Session | `src/views/NewSessionFlow.ts`: multi-step QuickPick with a Back button (`createQuickPick` / `createInputBox`): Harness (last used first, remembered in `globalState`, launch errors shown) → Working Directory (workspace folders, recent session cwds, Browse…) → Isolation (git folders only: Current branch / New worktree) → New Branch (default `agent/<harness>-<yyyyMMdd-HHmm>`, validated, must not exist) → Source Branch (default current) → Worktree Location (from `sunbeam.worktrees.location`) → Initial Prompt (empty = just create). Then: create the worktree, `session/new` in it, record `baseRef` = source branch, `startCommit`, `createdWorktree`, `createdBranch`, `worktreeRepo`, select the session, open its chat, send the prompt. A failed launch offers to remove the worktree just created. Pure item builders in `src/views/newSessionPresentation.ts`. |
| Worktrees | `src/git/WorktreeService.ts`: repo info, create, status (exists, registered, uncommitted count, ahead/behind vs base), remove (refuses the main worktree and paths git does not list; prunes when the folder is gone), delete the created branch only if merged into its base. `src/git/cli/gitCli.ts` runs the git executable found by the Git extension (`API.git.path`) without a shell. Pure helpers (branch names, location template, `worktree list --porcelain`) in `src/git/worktrees.ts`. |
| Cleanup | `src/views/WorktreeCleanup.ts` (`sunbeam.cleanupWorktrees`): lists only worktrees recorded in session records, multi-select with default = session closed or archived AND no uncommitted changes, confirm listing what is removed ("Remove Worktrees" / "… and Merged Branches"), a second explicit confirm ("Include Worktrees with Uncommitted Changes" / "Skip Them") before `--force`. Archiving, and deleting, a session that owns a clean worktree asks "Remove its worktree too?". Rules in `src/views/cleanupPresentation.ts`. |
| Management | `src/views/sessionFilters.ts` (pure) + `SessionsTreeProvider` / `SessionsPanel`: Group By submenu (None, Workspace Folder, Harness, State, Custom Group; check marks via `toggled`) with collapsible group rows and counts; Move to Group… (create new, remove); Filter submenu (State multi, Harness multi, Needs Attention Only, Text…, Clear) with the active filter in the view description and a Clear title action. Both persisted in `workspaceState`. Archive confirms when running, closes the connection and hides the row; archived rows say "archived" and use the `archive` icon. Bulk: Archive All Idle Sessions, Close All Sessions (both confirm). |
| Attention | `src/attention/attentionModel.ts` (pure) + `AttentionService.ts`: badge on the Sessions view (sessions and subagents whose own state is `requires_action`, tooltip lists them, cleared at 0); status bar item `$(hubot) 3 running · 1 needs you` (warning background while anything needs you; click opens the oldest request's chat scrolled to its card, else focuses the Sessions view); notifications on entering `requires_action` and, opt-in, on turn end, by policy, coalesced to one per node per 10 s, with Open / Dismiss. Chat tabs get a "● " title prefix while their node needs action. |
| Settings | `sunbeam.worktrees.location`, `sunbeam.notifications`, `sunbeam.notifyOnTurnEnd` |
| Tests | `test/unit/phase7.test.ts` (17), `test/integration/phase7.test.ts` (4, temporary repository), shared `test/support/prompter.ts` |

### Acceptance criteria

- `npm run check:full` passes: 154 unit tests and 44 integration tests on VS Code 1.149.1. On 1.106.0, 43 pass and 1
  is pending (the outside-workspace test, #22). 1.106 has no worktree API, so that run covers the git CLI path.
- Integration tests on a temporary repository (on `feature`, the worktree starts from `main`):
  - New Session → New worktree creates the worktree and the branch from the source tip; the record has
    `baseRef: "main"`, `cwd` = the worktree, and the merge-base equals the source tip; the initial prompt is sent;
    the Back button returns to the previous step with the answers kept; the harness is then listed first;
  - cleanup lists only worktrees recorded as ours (a foreign worktree and a record pointing at the main worktree are
    never listed or removed); the default selection is closed/archived AND clean; a dirty worktree is refused
    without `--force`, skipped at the second confirm, kept when that confirm is cancelled, and removed when included;
    a merged branch is deleted and an unmerged one kept; archiving offers to remove a clean worktree.
- Group, filter, pin and archive persist (records and view state in `workspaceState`) and render the same after
  `restoreViewState()`, which is what activation runs after a reload.
- Badge count, status bar text and the notification policy are covered with fake window focus: unit tests for the
  pure model (policy table, 10 s coalescing, transitions for sessions and subagents), and an integration test with
  the real view, status bar item and chat tab visibility.

### Decisions and deviations

1. **Worktree creation and removal**: the Git extension API gained `Repository.createWorktree` /
   `deleteWorktree` after 1.106, so our vendored 1.106 typings do not have them. The service uses them when they
   exist at runtime (feature check), else `git worktree add -b <branch> <path> <source>` / `git worktree remove`
   through the git executable the Git extension found. Status, ahead/behind, ancestry and branch deletion always
   use that CLI, because the 1.106 API has no equivalent. Everything stays in `src/git/`.
2. **Extra record fields** `createdBranch` and `worktreeRepo` (overview §5 updated): cleanup deletes only the
   branch we created, and runs `git worktree` commands in the main repository even when the worktree folder is
   gone.
3. **Branch deletion** uses `git branch -D`, but only after `git merge-base --is-ancestor <branch> <baseRef>`
   succeeds. `-d` checks against the main worktree's HEAD, which is not the recorded base.
4. **`sunbeam.notifyOnTurnEnd`, not `notifications.onTurnEnd`**: VS Code's configuration model nests
   dotted keys, so a string setting `notifications` cannot also have a child `notifications.onTurnEnd`. The test
   showed the child setting was not read. Overview §8 lists the new name.
5. **Status icon precedence**: archived now comes right after needs-action (before disconnected), unless a
   subagent is running. Archiving closes the session, so it would otherwise always show as disconnected.
6. **Counting**: the badge and "needs you" count every node (session or subagent) whose *own* state is
   `requires_action`, so a parent is not counted again for its child. "running" counts nodes the same way. With
   nothing active the status bar shows `$(hubot) N idle`; it is hidden when there are no unarchived sessions.
7. **Turn-end notices** are only shown when the chat is not visible or the window is unfocused, and follow the
   policy. `whenUnfocused` = window not focused OR the node's own chat tab not visible.
8. **Window title**: VS Code has no API for an extension to change the window title, so only the chat tab title
   gets the "● " prefix.
9. **Harness auth status** in the harness step: we do not know it before launching, so the step shows only launch
   errors (e.g. a missing binary). #13 now remembers the sign-in method, but not whether it still works.
10. **Back button in tests**: `BACK` is `Symbol.for('sunbeam.back')`, so the test bundle and the extension
    bundle share it.
11. **Group rows** are skipped by selection, so the Info Panel stays on the current session. Folder grouping puts a
    worktree created outside the workspace under the folder of its repository.
12. **New Session opens the chat** of the new session (spec). The phase 3 test that checks selection never opens a
    tab now closes the tabs first.

### Follow-ups

- #9: the manual check with the real harnesses should include New Session → New worktree and cleanup.
- #26: an unhandled `spawn /usr/bin/git ENOENT` rejection during the Session Info integration suite. It also
  happens on `main`, so it predates phase 7. → fixed (see #26 above).

## Phase 6 — Chat view ✅

Branch: `phase-6-chat-view` (#6; also closes #12, #18, #19).

### What was built

| Area | Files |
| --- | --- |
| Chat tabs | `src/chat/ChatPanels.ts` (`ChatPanelManager`): one `WebviewPanel` per session or subagent (`sunbeam.chat`), live title. Strict CSP: `default-src 'none'`, script by nonce, styles and font only from `dist/`. `retainContextWhenHidden: false`, with a full snapshot on every (re)load and changed items only after that. `WebviewPanelSerializer` restore. Validated webview → host messages (`src/chat/webviewMessages.ts`). |
| View model (pure) | `src/chat/chatPresentation.ts`: transcript → chat items with stable ids (one per transcript item object); header (§6.4 status, harness · model, usage); composer state; v1 old/new text and v2 git-patch diff blocks; terminals; plan snapshots; session messages; subagent announcements; notices, compaction (with summary) and stop reasons; permission and elicitation cards. `src/chat/lineDiff.ts`: compact unified diff (Myers, with an edit budget). |
| Webview | `src/chat/webview/`: framework-free DOM (`dom.ts`). Markdown via `marked` + DOMPurify returning DOM fragments, never HTML strings (`markdown.ts`). ANSI colors in terminal output (`ansi.ts`). Codicons. Composer with Enter / Shift+Enter, slash-command completion, `@` file attachments and Cancel. Collapsible thoughts, tool calls, plans and diffs, whose open state survives updates. `content-visibility: auto` for long transcripts. |
| Links | `LinkService.openLocation` (file at line) and `openEditDiff`. v1: old/new text as `sunbeam-edit:` documents titled `<file> (edit by <session>)`; a new file gets an empty left side. v2 (#12): the git patch reverse-applied to the current file (`src/links/patch.ts`), else the patch as a read-only diff document. Markdown links open only http(s), through the host. |
| Requests | `TrackingBroker` now owns agent → user requests. Each one becomes a card in the requesting node's transcript and waits for the card, the **Respond to Pending Request…** QuickPick or turn cancellation. URL elicitations need a confirm before `openExternal`. Session-less requests (v2 `requestId`) still use the QuickPick broker. |
| Prompting | `SessionService.prompt(id, text, attachments)`: `resource_link` blocks (baseline ACP), or embedded `resource` blocks for selections when the agent advertises `embeddedContext`, else fenced text. **Add Selection to Chat** in the editor context menu. |
| Model (#18) | `SessionData.terminals` (v1 client terminals streamed from `TerminalManager`; v2 `terminal_update` / `terminal_output_chunk` with per-terminal streaming UTF-8 decoding); `SessionData.interactions` plus `interaction` transcript items; `subagent` transcript items; compaction summaries; v1 prompt echoes deduplicated during the turn. |
| Tests | `test/unit/chat.test.ts` (10), `test/unit/chatDiff.test.ts` (10), `test/integration/chat.test.ts` (9), mock scenario `chat-v1`, mock terminal step with `toolCallId`. |

### Acceptance criteria

- `npm run check:full` passes: 137 unit tests and 40 integration tests on VS Code 1.149.1. On 1.106.0, 39 pass and 1
  is pending (the outside-worktree test, #22).
- Integration tests against the mock agent drive the real webview:
  - double click opens the tab; a second double click reveals the same tab;
  - a prompt typed in the composer: the user message, streamed chunks in order, tool status `in_progress` →
    `completed`, and streamed terminal output with its exit status;
  - the location link opens the file at the line (active editor and selection);
  - the edit-diff link opens a diff tab whose two sides are `sunbeam-edit:` documents with the old and new text;
  - the subagent link opens the child's tab: a read-only banner and no input;
  - the permission card answers with the clicked `optionId`;
  - the elicitation round trip (form defaults → accept);
  - the serializer restores a tab from its webview state and closes tabs of unknown sessions;
  - the chat HTML has a strict nonce-based CSP (#19).
- **Manual check with the three real harnesses (Claude Agent, Codex, Antigravity): not done yet.** It needs a person
  at the UI and is tracked in #9.

### Decisions and deviations

1. **Webview framework**: none. A small DOM helper builds every element; text goes in through `textContent` only.
   Markdown is the one HTML source: DOMPurify sanitizes it into a DOM fragment, so no lint exemption is needed. The
   minified bundle is 106 KB plus 50 KB of CSS and the codicon font.
2. **`localResourceRoots`** is the extension's `dist/` folder rather than `media/`, because that is where the bundle,
   CSS and codicon font are built. The VSIX allowlist gained `dist/webview.css` and `dist/codicon.ttf`.
3. **Resource links are always allowed** in prompts: ACP makes `resource_link` baseline in v1 and v2. Only embedded
   `resource` blocks are gated on `embeddedContext`. The spec gated both.
4. **Long transcripts**: CSS `content-visibility: auto` instead of a virtualized list. Off-screen items skip layout
   and paint, and updates send only changed items.
5. **Updates**: the host diffs items by id against what it last sent and posts only changed items, plus the order when
   it changes. A hidden tab's webview is discarded and gets a fresh snapshot when shown.
6. **Pending requests** without a chat tab still appear in the transcript and set `requires_action`; the attention
   notifications are phase 7. `ChatPanels.open(id, { scrollToRequest })` scrolls to the card for them.
7. **Test hooks**: under the test runner only (`ExtensionMode.Test`), the webview reports what it rendered and accepts
   test clicks and input. These are acknowledged and re-sent after a reload, because VS Code reports view-state
   changes late. Integration tests therefore exercise the real webview handlers.
8. **ACP v2 facts checked** (agentclientprotocol.com, 2026-12-08):
   - v2 tool statuses add `paused` and `cancelled`; both are rendered.
   - The v2 permission request has `title` and `subject` instead of `toolCall`.
   - Elicitation is stable in v1 and v2 (`elicitation/create`, `elicitation/complete`).
   - v2 diff content is `{ changes[], patch?: { format: "git_patch", text } }`.
   - v2 terminal output chunks must be base64-decoded one at a time.
9. **Golden dumps** number process-wide counters (`local-N`, `permission-N`) in order of appearance, so suite order
   does not matter.
10. **Git hygiene**: `GitService`'s fire-and-forget work now logs failures. A repository deleted under it (test
    teardown) no longer causes unhandled rejections from our code.

### Follow-ups

- #9: manual check of the chat view with Claude Agent, Codex and Antigravity.
- #24: link file paths in tool-call titles; harness icons on chat tabs → done (see #24 above).
- #25: v2 chat integration scenario (git-patch diffs, agent terminals, `state_update` turns) → done (see #25 above).

## Phase 5 — Git integration and links ✅

Branch: `phase-5-git-and-diff-links` (#5, also closes #17).

### What was built

| Area | Files |
| --- | --- |
| Git API typings | `src/git/vendor/git.d.ts`: vendored `extensions/git/src/api/git.d.ts` from VS Code `release/1.106` (MIT header kept), excluded from ESLint, Prettier and cspell instead of suppressing rules |
| Merge-base (pure) | `src/git/mergeBase.ts`: `resolveMergeBase` in the §7 order (branch == baseRef → start commit; merge-base with baseRef; default branch `origin/HEAD` → `main` → `master`; start commit; HEAD) and `statusLetter` for the Git extension's `Status` enum |
| GitService | `src/git/GitService.ts` (`VscodeGitService`): waits for the Git extension; one-time message and hidden git sections when it is missing or disabled; opens nested repositories and worktrees with `openRepository`; `isWorktreeRoot` for the store; `capture` records `baseRef`/`startCommit` at session creation; worktree-subagent bases (in memory); merge-base cache per (root, HEAD, upstream from `git rev-parse @{upstream}` (#170), base); branch changes = `diffWith(mergeBase)` + untracked from `git ls-files --others` (#109); branch and change events on repository state changes and on branch/remote ref changes (#170) |
| Links | `src/links/LinkService.ts`: file diff vs merge-base (empty side for added/deleted, agent's previous text outside a repository), `vscode.changes` multi-diff, Open File, Changes vs HEAD, Reveal in Explorer / Source Control, Copy Path / Relative Path / Branch Name, Markdown plans in the Markdown preview; `src/links/branchGraph.ts`: GitLens Commit Graph or built-in Source Control Graph, with "Copy Branch Name" when neither exists |
| Info Panel | Branch row menu (Open All Changes, Open in Built-in Graph, Copy Branch Name); file row menu and inline Open File (`$(go-to-file)`); "all branch changes" view with git status letters (`src/views/FileDecorations.ts`, scoped by a URI query so Explorer and SCM are untouched), "agent" marker, toggle remembered per session, default from the new setting `sunbeam.modifiedFiles.defaultView` (`agent` \| `branch`) |
| Tests | `test/unit/git.test.ts` (9), `test/integration/git.test.ts` (9, temporary repositories and worktrees), `test/support/gitRepo.ts`; the extension and Info Panel suites now use a real repository and worktree instead of a fake `.git` |

### Acceptance criteria

- `npm run check:full` passes: 117 unit tests and 31 integration tests on VS Code stable (1.149.1). On 1.106.0,
  30 pass and the outside-workspace worktree test is skipped (see deviation 4).
- Integration tests on temporary repositories (base branch, feature branch, worktree):
  - merge-base resolution, including branch == base (start commit) and the deleted-base fallback to `main`;
  - the file diff's left side is a `git:` URI at the merge-base (`TabInputTextDiff`); added files get an empty
    left side and deleted files an empty right side;
  - the multi-diff opens titled `feature vs merge-base (<sha7>)`. `TabInputTextMultiDiff` is not in the 1.106
    API, so the test checks the tab label, where VS Code appends the file count ("(4 files)");
  - a worktree subagent gets its own branch, base (the parent's branch) and merge-base (the parent's tip);
  - a branch switch in the repository updates the Info Panel;
  - the all-branch-changes view shows A/M/D/U letters and the "agent" marker, and the toggle is per session.
- GitLens path: `openBranchGraph` takes its VS Code calls (`getExtension`, `executeCommand`, `getCommands`) as
  a parameter. Unit tests stub GitLens as installed and check that it is activated and that
  `gitlens.showInCommitGraph` is called with the branch reference. Further tests cover the detached-HEAD
  fallback (`gitlens.showGraph`), the built-in graph without GitLens or with "built-in only", and no graph at
  all.

### Decisions and deviations

1. **GitLens 19.7.0**:
   - `gitlens.showInCommitGraph` takes `{ ref: GitBranchReference }`, i.e.
     `{ refType: 'branch', id, name, ref, remote: false, repoPath }`. `repoPath` selects the repository or
     worktree.
   - Without a branch (detached HEAD) we fall back to `gitlens.showGraph`.
   - Commands are checked with `getCommands` after activating GitLens, so a renamed command degrades to the
     built-in graph.
2. **Built-in Source Control Graph** (`workbench.scm.history`, focus command `workbench.scm.history.focus`):
   - It always shows the *active* repository, and no API or command argument selects one.
   - We open the repository (so it appears in SCM) and focus the view; the user may need to pick the
     repository in the view.
   - "Reveal in Source Control" likewise opens the repository and focuses the SCM view; VS Code has no command
     to reveal a resource there. Tracked in #21.
3. **The Git extension misses some `.git` changes**: it did not notice a branch switch in a nested repository
   inside an ignored folder, nor in a repository outside the workspace folders. `GitService` therefore watches
   `HEAD` and `index` in every opened repository's git directory (a `gitdir:` file for worktrees). A change
   triggers `repository.status()`, debounced per repository.
4. **Repositories outside the workspace on VS Code 1.106**: the Git extension's API refuses them as "parent
   folder" repositories (unless `git.openRepositoryInParentFolders` is `always`). Their git sections stay
   hidden. VS Code 1.149 opens them, including worktrees of open repositories. Tracked in #22.
5. **Worktree subagent base** is resolved on demand, the first time anything asks: the parent's branch from
   git and the worktree's HEAD, kept in memory. Store events are debounced, so recording it from the worktree
   event alone raced the panels.
6. **Merge-base cache**: we never cache while the repository's HEAD is unknown (state still loading). A freshly
   opened repository gets one `status()` before it is used.
7. **Untracked files**: with the default `git.untrackedChanges: "mixed"` they come in `workingTreeChanges` with
   status `UNTRACKED`, not in `untrackedChanges`; both are read. Branch changes read them from git instead
   (`git ls-files --others`, #109); the Git extension's state remains the fallback.
8. **Markdown plans**: `markdown.showPreview` runs unconditionally, so the extension activates on the command.
   It is not listed by `getCommands` before activation, so the earlier check always fell back to plain text.
   Plain text remains the fallback if the command fails.
9. **Sessions view selection**: when the selected row disappears, the tree reports an empty selection late,
   sometimes after another session was selected programmatically. Such an empty selection no longer clears a
   selection that still exists.
10. **Tests and VS Code 1.149**: from the extension host, `undo` no longer acts on the active editor, even for a
    user edit; `main` fails the same way. The test now undoes the agent edit and, if that has no effect,
    checks that `undo` also ignores a user edit before skipping. On 1.106 the full assertion still runs.
    Tracked in #23.
11. **Test helpers**: `MOCHA_GREP=<pattern> npm run test:integration` runs matching integration tests only.
    `npm run test:real-agent` runs the opt-in suite against the real Claude Agent (#53).

### Follow-ups

- #21: select the session's repository in the built-in Source Control Graph and reveal resources in SCM (VS Code
  API gap).
- #22: git information for sessions whose repository is outside the workspace folders on older VS Code.
- #23: drive `undo` in integration tests on VS Code 1.149+.

## Phase 4 — Session Info Panel ✅

Branch: `phase-4-session-info-panel` (#4).

### What was built

| Area | Files |
| --- | --- |
| Placement | `package.json`: `viewsContainers.secondarySidebar` → container `sunbeamInfo` (`media/info.svg`) with TreeView `sunbeam.info` ("Session Info"); welcome text when nothing is selected; Back / Back to Session title actions (context key `sunbeam.info.drilled`); inline "agent ⇄ all branch changes" toggle on Modified Files; subagent context menu |
| Presentation (pure) | `src/views/infoPresentation.ts`: plan entry icons (§6.4), visible plans / labels / "No plan" rule, modified-file rows relative to the focused cwd, subagent rows (worktree badge, "—" without state, `cancellable` token), breadcrumb |
| Tree | `src/views/InfoTreeProvider.ts`: Branch, Plan, Subagents and Modified Files sections for the focused node (order since #52); ids `<nodeId>/<section>/<key>`; refreshes only for changes in the focused subtree |
| Panel | `src/views/InfoPanel.ts`: drill-in / Back / Back to Session, breadcrumb in the view description, pruning, subagent commands (Open Chat, Cancel, Copy ID, Focus Info); `DeferredClicks` in `ClickRouter.ts`; drill stack in `SelectionService` |
| Seams for phase 5 | `src/git/GitService.ts` (`RecordGitService` stub: branch from the store, base/start commit from the record); `src/links/LinkService.ts` (`openPlan` complete with `sunbeam-plan:` read-only documents; `openFileDiff` opens the file, `openBranchGraph` shows a notice) |
| Model | `SessionData.hasHadPlan`, `SessionStore.setBranch`, `removeSession` for subagents, `SessionsPanel.select()` |
| Tests | `test/unit/infoPanel.test.ts` (9), `test/integration/infoPanel.test.ts` (7), mock scenario `info-v1` |

### Acceptance criteria

- `npm run check:full` passes: 108 unit tests and 22 integration tests; the integration suite also passes on
  VS Code 1.106.0.
- Integration tests (mock agent):
  - two plans (items + markdown) render, update live, and a removal hides one;
  - modified files appear from diff content and from a completed `edit` tool call's locations;
  - nested subagents render with their states, including no state ("—");
  - drilling into a worktree subagent re-roots the panel (breadcrumb, Back), and Back restores the parent;
  - selecting another session resets the stack;
  - removing the drilled subagent pops to the nearest existing ancestor;
  - Cancel is offered only with `capabilities.cancel` and sends `session/cancel` with the child's id.

### Decisions and deviations

1. **Secondary side bar**: contributed directly through `viewsContainers.secondarySidebar` (stable since
   VS Code 1.106, our minimum engine). The spec's fallback, a second container plus a "move to secondary side
   bar" offer and command, is not needed and was not built. Verified by the integration suite on 1.106.0.
2. **Click timing on worktree subagents**: drilling in re-roots the tree, so a second click can never land on
   the same row. The single-click drill-in therefore waits out `doubleClickMs` (`DeferredClicks`), and a second
   click in that window cancels it and opens the chat instead. Rows of non-worktree subagents have no
   single-click action (they only select).
3. **Section visibility**:
   - Branch only when `GitService` knows a branch or start commit (until phase 5, only through the record or
     `setBranch`).
   - Plan when a non-empty plan exists or the agent has sent one before ("No plan").
   - Modified Files always.
   - Subagents only when the node has children.
4. **"All branch changes"** toggle is wired. Until phase 5's `GitService` it shows one placeholder row
   ("needs the Git integration").
5. **Drill-in** can skip levels (a worktree grandchild in the nested tree): the whole path is pushed, so Back
   walks up one subagent at a time. Drilling in reveals the subagent's chat tab if one exists, and never
   creates one.
6. **Pruning**:
   - a removed subagent pops to the nearest existing ancestor;
   - a session that disconnects or closes pops to the session itself;
   - a deleted session clears the selection.
7. **`openPlan`** is implemented now (the spec only required a stub): the plan's `path` if given, else a
   read-only `sunbeam-plan:` document that refreshes when the plan changes.
8. **Selecting a new session reliably**: `SessionsPanel.select()` sets the selection model first, then retries
   the tree reveal briefly. A reveal right after creating a session could fail before VS Code re-fetched the
   tree, and New Session would then have shown a bogus "failed to start" error.

### Follow-ups

- #20 (phase 8): session ID collisions across agent processes. The store keys nodes by ACP session ID; an
  identical subagent ID from another process is rejected as reparenting (found with fixed IDs in two mock
  scenarios, which now use per-session IDs).

## Phase 3 — Sessions Panel ✅

Branch: `phase-3-sessions-panel` (#3).

### What was built

| Area | Files |
| --- | --- |
| Contribution | `package.json`: activity-bar container `sunbeam` (`media/sessions.svg`), TreeView `sunbeam.sessions`, welcome view with a New Session button, title actions (New Session, Refresh, Show/Hide Archived, built-in Collapse All), session and field context menus, Enter keybinding, setting `sunbeam.doubleClickMs` |
| Presentation (pure) | `src/views/sessionPresentation.ts`: §6.4 status icons, title fallback chain, `<harness> · <model>` description with `pinned` (#98: `Model (Effort)`), usage/cost formatting (`Intl.NumberFormat`, non-ISO units such as `credits`), field rows, context-value tokens, sorting (manual since #98), QuickPick items |
| Tree | `src/views/SessionsTreeProvider.ts`: stable element objects and `TreeItem.id`s; coalesced refresh (root only when order or visibility may change, otherwise only the changed session) |
| Panel | `src/views/SessionsPanel.ts` (tree view, selection, commands), `ClickRouter.ts`, `SelectionService.ts`, `Prompter.ts` |
| Chat placeholder | `src/chat/ChatPanels.ts`: one static webview tab per session ("arrives in phase 6"), revealed on selection and opened on double click / Enter / Open Chat; marks the result as seen while visible |
| Model | `SessionLive.capabilities` (close/delete), `SessionService.delete` |
| Tests | `test/unit/sessionsPanel.test.ts` (click timing with a fake clock, §6.4 table, formatting, field rows, QuickPick items, context values, sorting); `test/integration/sessionsPanel.test.ts` (7 tests); mock scenarios `panel-v1`, `panel-child` |

### Acceptance criteria

- `npm run check:full` passes: 99 unit tests and 15 integration tests; the integration suite also passes on
  VS Code 1.106.0.
- Integration tests (mock agent):
  - rows update live with title, harness and model changes;
  - only the categories the agent exposes get rows (no Model Config here);
  - changing Model through the QuickPick sends `session/set_config_option` with `configId: "model"` and
    `value: "qwen"` (checked in the traffic log), and the row updates from the response;
  - usage shows `54k / 200k (27%) · —` when the cost is unknown;
  - a subagent's pending permission shows `bell-dot` on the parent while the parent itself is running.
- Unit test for `ClickRouter` single vs double click timing (fake clock).
- Selection reveals an existing (placeholder) chat tab with `preserveFocus: true` and never opens one; a double
  click opens one.

### Decisions and deviations

1. **Status icon precedence** (§6.4 does not order the rows): reconnecting → needs action (aggregate) →
   disconnected → no state → running (aggregate) → archived → cancelled → error stop reasons → unseen → idle.
   A parent that is idle while a child runs shows the spinner, with "a subagent is running" in the tooltip.
2. **Context values** are space-separated tokens (`sunbeam.session active pinned connected
   deletable needsAction …`), matched with `viewItem =~ /\btoken\b/`. Cancel Turn appears only when active,
   Close Session only when connected, Delete Session only when connected and the agent supports
   `session/delete`.
3. **Delete Session** confirms first. It then calls `session/delete`, stops the agent process and removes the
   record and the transcript cache.
4. **Usage row** appears only once the agent reports usage. The cost uses up to 4 decimals below 1 (`$0.045`).
5. **Dev commands**: Start Session and Stop Session are removed (superseded by New Session and Close Session).
   "Dev: Send Prompt" stays, but only in the session context menu in development mode, because it is the only
   way to prompt before phase 6. "Dev: Dump Session Store" stays in the palette in development mode.
6. **New Session** (minimal until phase 7): pick a harness, then a workspace folder (or a folder dialog). It
   selects the new row. Launch failures show the "Configure command…" action (`showLaunchError`).
7. **Prompter seam**: QuickPicks, input boxes and confirmations go through a `Prompter`, so integration tests
   script the answers. The QuickPick contents come from the unit-tested `configPickItems`.
8. **Activity-bar icon**: our own simple SVG rather than a copied codicon, which would need CC-BY attribution.
9. **Enter** opens the chat when the Sessions view has focus and no input is focused. It is not covered by an
   automated test (VS Code cannot send key presses to a tree in the test host).
10. **Sorting** uses the aggregate state, so a session whose subagent needs input moves up too.

## Phase 2 — Session model, protocol adapters, state derivation ✅

Branch: `phase-2-session-model` (#2). Live docs re-checked on 2026-12-08: Subagents, Agent Plan, Session Config
Options, Session Modes, Session Usage RFD, v2 migration guide.

### What was built

| Area | Files |
| --- | --- |
| Data model | `src/model/types.ts` (overview §5: `SessionRecord`, `SessionLive`, `SubagentNode`, config/plan/tool-call/file/transcript types) |
| Internal events | `src/model/events.ts` — `MessageChunk`, `MessageUpsert`, `ToolCallUpsert`, `ToolCallContentChunk`, `PlanUpsert`, `PlanRemoved`, `ConfigOptionsReplaced`, `ModesReplaced`, `ModeChanged`, `TitleChanged`, `UsageChanged`, `SubagentUpsert`, `SessionMessage`, `StateChanged`, `Notice`, `Compaction`, `CommandsChanged`, `ReplayComplete`, `Unknown` |
| Adapters | `src/model/adapters/adapters.ts` (`ProtocolAdapterV1`, `ProtocolAdapterV2`), `common.ts` (normalizers, `safeAdapt`: a failing mapping becomes an `Unknown` event, never a throw) |
| Store | `src/model/SessionStore.ts` — sessions and subagents at any depth, subagent patch rules, effective roots, debounced (50 ms) `onDidChangeSession(id, keys)` / `onDidChangeTree`, immediate `onDidChangeRecord`, `aggregateState`, `isUnseen` |
| State | `src/model/stateDeriver.ts` |
| Config | `src/model/config.ts` — `getConfig(node, category)`, `getOtherConfig`, `currentLabel`, legacy modes as "Mode" |
| Modified files | `src/model/ModifiedFilesTracker.ts` (v1 + v2 diff evidence, completed edit/delete/move locations, fs writes) |
| Persistence | `src/model/persistence.ts` — `RecordPersistence` (workspaceState, debounced), `TranscriptCache` (last 500 items per session in `storageUri/transcripts/*.json`, debounced; read by phase 8) |
| Service | `src/model/SessionService.ts` (connections → store; prompt / cancel / setConfig / rename / pin / archive / close / markViewed), `TrackingBroker.ts` (pending requests → `requires_action`), `worktreeProbe.ts` |
| Debug | `sunbeam.dev.dumpStore` (`src/model/serialize.ts`) writes the store as JSON to an untitled document; dev start/prompt/stop now go through `SessionService` |
| Tests | `test/unit/adapters.test.ts`, `sessionStore.test.ts`, `modelParts.test.ts`, `sessionService.test.ts`; golden `test/golden/store-v1.json` checked both in plain Node and inside VS Code (`UPDATE_GOLDEN=1` rewrites it) |

### Acceptance criteria

- `npm run build`, `npm run lint` and `npm test` pass: 89 unit tests and 8 integration tests (VS Code 1.106.0 and
  stable).
- Unit tests cover:
  - both adapters for every variant in overview §3.3 (plus the v2-only variants);
  - subagent patch / inherit / reparent / cycle rules;
  - the state table (v1 and v2, disconnect, pending child permission, aggregate);
  - config labels (grouped selects, booleans, legacy modes, unknown categories);
  - the cost rule (v1 snapshot vs v2 patch, never summed);
  - modified-file evidence rules (v1 and v2);
  - unknown-variant resilience, including an adapter that throws.
- Integration test (mock scenario `store-v1`): nested subagents, one of them in a worktree `cwd`; items and markdown
  plans; a plan removal; usage with and without cost. The store dump matches the golden JSON snapshot.

### Decisions and deviations

1. **`SessionLive.connection` is not stored in the model.** The store keeps `connected` and the protocol version;
   `SessionService` owns the connections. This keeps the store serializable and enforces "views never call ACP
   connections".
2. **Subagent and top-level sessions share one shape** (`SessionData`). Children are kept as ID lists plus a
   flat node map rather than nested `Map<string, SubagentNode>`, so that any depth can be looked up in O(1).
   The dump nests them.
3. **Pending requests force `requires_action` for top-level sessions too**, not only for subagents. In v2 a
   `state_update` might lag the permission request; the user must act either way.
4. **Turn end**: v1 from the prompt response, v2 from an idle `state_update` (records `stopReason`, `error`,
   `lastTurnEndedAt` and a `turnEnd` transcript item). Unknown v2 state values are ignored: the session falls back
   to the v1 derivation for top-level sessions, and to "—" for subagents.
5. **Usage cost** (verified in the docs): v1 `usage_update` is a full snapshot, so an omitted `cost` means unknown.
   On v2 `cost` is a patch (omitted = unchanged, `null` = cleared).
6. **"Seen" tracking (#16)**: `SessionRecord.lastViewedTurnAt` (persisted) plus `lastTurnEndedAt` (live). A
   session is "unseen" when it is idle, the stop reason is `end_turn`, and `lastTurnEndedAt > lastViewedTurnAt`.
   `lastSeenAt` means last activity. `SessionRecord.title` keeps the agent's last title for disconnected
   sessions. Overview §5 is updated to match. Subagents track "viewed" in memory only.
7. **Unknown config categories (#10)** become `other` with `rawCategory` kept, and are logged (e.g. Codex
   `collaboration_mode`). Unknown option types are kept and are meant to be shown read-only.
8. **Modified files on v2 (#11)**: from diff `changes[]` (`add`/`copy`/`move` → added at `path`, `move` →
   deleted at `oldPath`, `delete` → deleted, `modify` → modified), plus the git `patch` as `lastPatch`.
   - On v1, a diff without `oldText` means added.
   - One tool call's diff and location evidence for the same file count as a single edit.
   - "Added then modified" stays added; a deletion wins.
9. **User prompt in the v1 transcript**: v1 agents do not echo the prompt during a live turn, so the service
   records it locally under a `local-<n>` message ID. (v2 reports it with `user_message`.)
10. **Transcript**: chunks merge by `messageId`, searched within the last 50 items. Chunks without an ID continue
    the previous item of the same role. Memory is capped at 2000 items per session; the cache keeps 500.
    `compaction_summary_chunk` is not modelled yet (phase 6). v2 `terminal_update` / `terminal_output_chunk` are
    kept raw for the chat (phase 6).
11. **`isWorktree` probe**: until phase 5's `GitService`, `FsWorktreeProbe` checks for `.git` in the child's
    effective `cwd`: a directory, or a `gitdir:` file for a linked worktree. The check only runs when that cwd
    differs from the parent's.
12. **Persisted sessions are loaded at activation** as disconnected (`unknown`), ready for phase 8's reconnect.

### Follow-ups

- #17 (phase 5): replace `FsWorktreeProbe` with `GitService`.
- #18 (phase 6): remaining transcript content (compaction summaries, v2 terminal display, deduplicating a v1
  prompt the agent echoes).

## Phase 1 — Scaffold, harness registry, ACP connection, protocol traffic log ✅

Branch: `phase-1-scaffold-acp`. Live sources verified on 2026-12-08.

### What was built

| Area | Files |
| --- | --- |
| Scaffold | `package.json` (engine `^1.106.0`, activation on Sessions view + `onStartupFinished`, limited untrusted-workspace support), `tsconfig.json` (strict), `scripts/build.mjs` (esbuild: extension, test bundles, mock agent), `eslint.config.mjs`, `.prettierrc.json`, `.vscode/launch.json` (F5) |
| Harness registry | `src/harness/` — `types.ts` (`HarnessDefinition` incl. `modelProvider` pass-through), `builtins.ts`, `resolve.ts` (registry → launch spec, settings merge, `${env:…}`/`${userHome}`/`${workspaceFolder}`/`${cwd}` templates), `registryCache.ts` (global-storage cache, ≤ daily refresh, offline), `binaryInstaller.ts` (download + sha256 + extract), `HarnessRegistry.ts`; command `sunbeam.showHarnesses` (+ `refreshRegistry`) |
| ACP connection | `src/acp/AcpConnection.ts` (spawn without shell, negotiation, auth retry, typed methods, `onSessionUpdate`, `onDisconnected`, close-before-kill), `protocol/driver.ts`, `protocol/v1.ts`, `protocol/v2.ts` (all v1/v2 wire differences), `processTransport.ts`, `streamTap.ts`, `authentication.ts` |
| Client handlers | `src/acp/ClientHandlers.ts` (fs with root restriction incl. symlinks, `onDidWriteFile`), `VscodeFileAccess.ts` (open buffers win; `WorkspaceEdit` for open docs), `TerminalManager.ts` (child_process terminals, byte-limit truncation, output events), `InteractionBroker.ts` + `QuickPickInteractionBroker.ts` (cancellable, never auto-approves) |
| Traffic log | `src/acp/TrafficLog.ts`, `trafficFormat.ts`, `redact.ts`; command `sunbeam.showProtocolLog`; global `Sunbeam` log channel |
| Dev commands | `src/devCommands.ts`: `dev.startSession`, `dev.prompt`, `dev.stopSession` (palette-visible only with context `sunbeam.dev`, set when not running in Production mode) |
| Mock agent | `test/mock-agent/mockAgent.ts` + `scenarios/*.json` (v1, v2, v1-only, auth, crash, cancel) |
| Tests | `test/unit/*` (46 tests incl. full v1/v2 flows against the mock in plain Node), `test/integration/*` (7 tests in VS Code via `@vscode/test-electron`) |

### Acceptance criteria

- `npm run build && npm run lint && npm test` pass (lint = `tsc --noEmit` + ESLint + Prettier check).
- Integration (mock, v1 and v2): initialize → new session → prompt → all scripted updates received in order →
  permission answered → fs read/write and terminal served → stop reason → close. Covered in
  `test/unit/acpConnection.test.ts` (exact update order asserted for both versions) and again inside VS Code in
  `test/integration/extension.test.ts` (unsaved buffer read, undoable `WorkspaceEdit` write, v2 behind setting).
  Integration tests pass on VS Code **1.106.0** (minimum engine) and current stable.
- Traffic log: redacted, timestamped (by `LogOutputChannel`), level changes apply live (unit + integration tests).
- Real agents (macOS arm64), using the same code path as `dev.startSession` but run headless from a Node script
  (registry → npx launch → `initialize` → `session/new` → `session/close`; **no prompts were sent** to avoid using
  account quota):

  | Harness | v1 | v2 requested | Notes |
  | --- | --- | --- | --- |
  | Claude Agent (`@agentclientprotocol/claude-agent-acp@0.115.1`) | ✅ session created | ✅ negotiates v2 | auth methods: 2 × `terminal` |
  | Codex (`@agentclientprotocol/codex-acp@2.13.0`) | ✅ session created | ✅ negotiates v2 | auth methods: 3 × `agent` |
  | Antigravity (`antigravity-acp` 1.5.2, registry **binary**) | ✅ after `authenticate("oauth-personal")` (re-used the stored Antigravity CLI credentials silently) | ✅ falls back to v1 (see deviation 15) | first real use of the binary installer: download, sha256, unzip and launch all worked; auth methods are 4 × `agent` |

  **Still to do by a reviewer:** F5 → "Dev: Start Session" / "Dev: Send Prompt" with each agent through the UI (#9).

### Deviations from the spec (reality wins)

1. **SDK**: `@agentclientprotocol/sdk@2.13.2` (pinned). It uses an app API (`client()` / `agent()`, `onRequest`,
   `connect(stream)`) instead of the old `ClientSideConnection`. v1 = default import, v2 =
   `@agentclientprotocol/sdk/experimental/v2` (Preview). `zod` is a required peer dependency.
2. **Registry IDs differ from our IDs**: `claude-agent` → `claude-acp`, `codex` → `codex-acp`, `antigravity` →
   `antigravity-acp` (mapping in `harness/builtins.ts`). Distribution kinds seen: `npx`, `binary` (per-platform
   `archive` + `cmd` + `sha256`), `uvx`. Preference: npx → binary for this platform → uvx; anything else gives an
   error with a "Configure command…" action.
3. **ACP v2 removes client `fs/*` and `terminal/*`** (and the `fs`/`terminal`/`plan`/`subagents` client
   capabilities). Our fs/terminal handlers only serve v1 connections. Consequence for phase 2: on v2 the
   `fs/write_text_file` evidence for modified files does not exist; only tool-call evidence does.
4. **v2 shape changes the overview does not mention**: `session/load` removed (`loadSession` maps to
   `session/resume` with `replayFrom: {type: "start"}`); `session/set_mode` removed (`setMode` throws on v2);
   config options use `configId` and `set_config_option` needs a `type` (`id`/`boolean`); `session/prompt` only
   acknowledges insertion (`messageId`), and the turn ends with an idle `state_update` (`AcpConnection.prompt`
   waits for it on v2 so both versions return a stop reason); `tool_call` removed (`tool_call_update` upserts);
   legacy `plan` removed; auth is `auth/login` with `methodId` and env as `[{name, value}]`; permission requests
   carry `title` + `subject` (`tool_call` → `toolCall.toolCallId`, `command` → `command`/`cwd`/`toolCallId`).
5. **v2 diff content has no `oldText`/`newText`**: `{type: "diff", changes: [{operation, path, oldPath?}],
   patch?: {format: "git_patch", text}}`. This affects the single-edit diff link in overview §6.3 (see open
   questions).
6. **Negotiation fallback**: when v2 is requested and the agent selects v1, a v1-only agent may not accept a
   repeated `initialize`, and the v2 SDK cannot parse a v1 response. We kill the process and reconnect with a v1
   `initialize` (verified with Gemini CLI and Antigravity).
7. **Unknown update variants on v1**: the v1 SDK rejects unknown `session/update` variants before handlers run.
   The stream tap logs the original message, then renames such notifications to
   `_sunbeam/unknown_session_update`, which the SDK delivers (in order) to our fallback handler. They are emitted
   with `known: false`. The v2 SDK passes unknown variants through natively. A *known* v1 tag with a malformed
   payload is still dropped by the SDK (it logs to the console); it is not passed through.
8. **Engine `^1.106.0`**: `viewsContainers.secondarySidebar` became stable in 1.106 (behind the proposed API
   `contribSecondarySidebar` in 1.104–1.105). TreeView `badge` needs 1.72 and `vscode.changes` 1.86 or later.
9. **Traffic log**: the session ID is unknown when the process starts, so entries are buffered until a session is
   bound (falling back to `ACP: <harness> (#n)` after 10 s or on an error). Our `log.level` setting decides what
   is written. Payloads are written with `info()` so the channel's own log level cannot hide them. Agent stderr is
   pattern-redacted (`name=value` secrets). Channels outlive crashed connections for inspection and are disposed
   on deactivate.
10. **Settings**: only the settings used in phase 1 are contributed (`harnesses`, `registryUrl`,
    `experimental.protocolV2`, `log.level`); later settings arrive with their phases.
11. **Folder layout**: added `src/util/` (logger interface, VS Code-free emitter) so `acp/` and `harness/` logic
    is unit-testable outside VS Code.
12. **Terminals**: with `args`, the command is spawned directly. A bare command line (no `args`) runs via the
    platform shell (`$SHELL -c` / `cmd /c`), as a user would type it. Terminal `cwd` is not restricted to roots
    (the overview restricts only `fs/*`). Processes are killed as a group on POSIX.
13. **fs write to an open document**: applied via `WorkspaceEdit` (undoable), then **saved**, because agents expect
    the content on disk when they run tools next.
14. **Auth** is triggered when a session-setup call fails with `-32000`. The user picks a method:
    `agent` → `authenticate`/`auth/login`; `terminal` → a VS Code terminal runs the harness command plus the
    method's args/env, then the user confirms. Then the call is retried once.

15. **Agents that misreport v2**: Google Antigravity ACP 1.5.2 answers a v2 `initialize` with
    `protocolVersion: 2` but a v1-shaped body (`agentCapabilities`, no `info`), which the v2 SDK rejects. The v2
    driver treats such a response as "agent selected v1" and reconnects with v1. The v1 driver always reports v1,
    whatever number the agent echoes. Covered by the `misreport-v2` mock scenario.

16. **D3 changed (user decision, 2026-12-08): Antigravity replaces Gemini CLI** as the third built-in harness
    (`antigravity`, registry `antigravity-acp`). The overview, phase specs, CLAUDE.md and README are updated.
    Antigravity is distributed only as a registry `binary`, so it is downloaded (sha256-verified) into global
    storage on first launch. Binaries exist for macOS, Linux and Windows. Gemini CLI can still be added as a
    custom harness (`npx --yes @google/gemini-cli --acp`). Before the swap, Gemini CLI 0.72.1 was checked: it starts
    and negotiates v1 only, and it was not authenticated on this machine.

### Small implementation choices

- Root checks are lexical **and** symlink-resolved (`realpath`), so links inside a root cannot escape it.
- `cancel()` on v1 resolves the session's pending permission/elicitation requests as `cancelled` (v1 rule). On v2
  it does not (the agent sends `$/cancel_request`, which aborts the handler's signal).
- `subagent_update` roots are tracked in the connection (omit = unchanged, `null` = inherit the parent's) so fs
  requests from a subagent use its own roots. Only `session/cancel` is allowed for subagent IDs.
- `shutdown()` sends `session/close` (2 s timeout each) when supported, then kills the process.
- Elicitation in the QuickPick broker: form fields one by one (string/enum/number/integer/boolean/multi-select);
  URL mode offers Open/Decline.

### Findings for later phases

- Codex sends a non-standard config option category `collaboration_mode`. Phase 2 should map unknown categories
  to `other` and log them (#10). Claude sends `model_config` (`ultracode`).
- Claude and Codex advertise list/resume/close/delete/additionalDirectories on v1.
- Antigravity ACP (v1): load/list/resume, no close/delete; config categories `model`, `thought_level`, `mode`.
  It reads `~/.gemini/antigravity-acp/settings.json`, not the CLI's. Its stored login is only used once the client
  calls `authenticate`, so the auth QuickPick appeared once per new connection. #13 now remembers the chosen
  method.
- v2 has no `fs/write_text_file`, so modified files on v2 come from tool-call evidence only (#11).

### Open questions

Follow-ups are tracked as GitHub issues (see AGENTS.md, "Work tracking"); this list keeps the context.

1. **v2 single-edit diff** (#12) (overview §6.3, phase 6): v2 diffs carry a git patch instead of `oldText`/`newText`.
   Proposal: reconstruct the old text by reverse-applying the patch to the current file. Fallback: show the patch
   as a virtual document.
2. **Windows** (#14): registry `npx` resolves to `npx.cmd`, which Node refuses to spawn without a shell. Options:
   resolve `npx-cli.js` and run it with `node`, or prefer the `binary` distribution on Windows. Proposed for
   phase 8.
3. `npm audit` (#15) reports vulnerabilities in dev-only test tooling (mocha's `glob`/`diff`/`serialize-javascript`).
   They are not shipped in the VSIX.
