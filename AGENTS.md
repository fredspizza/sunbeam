# Sunbeam

A VS Code extension (package `sunbeam`, display name "Sunbeam") for running
and supervising several AI coding sessions (Claude Agent, Codex, Antigravity) through the
Agent Client Protocol (ACP), with deep links into VS Code's own Git, diff and Explorer views.

## Read first

- `docs/specs/00-overview.md` is the single source of truth: decisions, ACP mapping, data model,
  UI behavior, git/link rules, phase plan. Read it fully at the start of every session.
- `docs/STATUS.md` records what has been built, deviations from the spec, and open questions.
  Read it before starting work; update it before finishing.
- Work on one phase at a time: `docs/specs/0N-<name>.md`. Do not start the next phase unless asked.

## Workflow

- One branch per phase: `phase-N-<short-name>` off `main`. Never commit directly to `main`.
- Commit in small, reviewable steps with clear messages (imperative mood, e.g. "Add ACP traffic log").
- A phase is done only when its acceptance criteria pass and `npm run build`, `npm run lint`
  and `npm test` all succeed. Then summarize the phase in `docs/STATUS.md` and stop so the
  work can be reviewed in a GitHub pull request.
- Before starting any task (phase, work item or ad-hoc request), ask questions until the requirements are
  clear: behavior, scope, edge cases and acceptance. Do not begin implementing while any of these is open;
  record the answers in the work item.
- If the spec is ambiguous or a decision in §2 of the overview would need to change, stop and ask
  instead of guessing. Small implementation choices: decide, then note them in `docs/STATUS.md`.

## Work tracking (GitHub issues)

The repository moved from GitLab to GitHub: `soliscode/sunbeam` (<https://github.com/soliscode/sunbeam>).
All future work lives as GitHub issues (<https://github.com/soliscode/sunbeam/issues>); issue numbers, labels and
parent/child links were kept from the GitLab work items. Use the `gh` CLI (not the GitLab CLI or GitLab tools) both to
find work and to capture it.

- **Finding work:** at the start of a session, list the open issues (`gh issue list`). Pick up issues labelled
  `workflow::in-progress` first, then `workflow::planned`. Each phase is a parent issue (#1 Phase 1 … #8 Phase 8);
  older follow-ups are its sub-issues.
- **Capturing work:** every follow-up, open question, bug or deferred idea becomes an issue, not just a line
  in `docs/STATUS.md`. Create it as a top-level issue; it does not need a phase parent (only use
  `gh issue create --parent N` when asked). Link related issues in the description. Check for an existing issue first
  (`gh issue list --search`) to avoid duplicates. Put the context in the description: what, why, where in
  the code or spec, and acceptance.
- **Labels:** `workflow::planned` → `workflow::in-progress` → close when done; `workflow::blocked` when waiting
  on a decision. `design` for items needing a decision, `quality` for tooling/hygiene. Change them with
  `gh issue edit N --add-label … --remove-label …`. Ignore `gitlab-placeholder` (keeps numbers aligned).
- **Linking:** reference the issue in pull requests (`Closes #N`), and from `docs/STATUS.md` open
  questions (`#N`), so STATUS records the outcome and the issue tracks the task.

## Verify, don't assume

The ACP protocol, VS Code API and GitLens change often. Before relying on any of these, check the
live source and record differences in `docs/STATUS.md`:

- ACP docs: <https://agentclientprotocol.com/llms.txt> (v1 and v2 schema pages, Subagents, Plans,
  Session Config Options, Session List/Resume).
- ACP TypeScript SDK: current npm package name and version.
- ACP Registry JSON: <https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json>
- VS Code API for the engine version in `package.json`; built-in Git extension API typings.
- GitLens and built-in Source Control Graph command IDs (`vscode.commands.getCommands(true)`).
Where reality differs from the spec, follow reality and document it.

## Conventions

- TypeScript strict mode, esbuild bundle, ESLint + Prettier. No `any` without a comment explaining why.
- Every TS and JS file starts with the copyright header below (copy it from any file, #335). In an Astro file it goes
  right after the opening `---`, inside the frontmatter: a comment on line 1 breaks the frontmatter. ESLint checks
  the TS and JS files outside `site/`; the site's own ESLint (#334) will check `site/` and its Astro files.

  ```ts
  /*
   * Copyright <year> the Sunbeam contributors
   * SPDX-License-Identifier: MIT
   */
  ```

- All command, setting, view and context-key IDs use the prefix `sunbeam`
  (e.g. `sunbeam.newSession`, `sunbeam.sessions`).
  Virtual document schemes: `sunbeam-plan:`, `sunbeam-edit:`.
- Folder layout per overview §4: `harness/`, `acp/`, `model/`, `git/`, `views/`, `chat/`,
  `links/`, `attention/`, `prompts/`.
- UI reads only from `SessionStore`; views never call ACP connections directly.
- Use the official ACP SDK; never hand-roll JSON-RPC. All v1/v2 differences live in the
  protocol adapters.
- Prefer built-in VS Code functionality (TreeViews, diff/multi-diff editors, Git extension API,
  QuickPicks, Output channels) over custom UI. Webviews only for the chat view, the New Session form
  (user decision, #32), the prompt editor (user decision, #97), the Prompt Library editor (user decision, #131),
  Manage Harnesses (user decision, #160), the Quota panel (user decision, #183), Manage Presets (user decision, #237)
  and Manage MCP Servers (user decision, #159).
- Unknown ACP update variants or enum values are logged and ignored, never thrown.
- Run `npm run check` before every commit; a phase is done only when `npm run check:full` passes.

## Testing

- Unit tests for pure logic (adapters, state derivation, subagent patch rules, config labels,
  merge-base resolution, click timing).
- Integration tests with `@vscode/test-electron` against the scriptable mock ACP agent in
  `test/mock-agent/` (v1 and v2 scenarios). Extend the mock rather than calling real agents in tests.
- Git tests create temporary repos and worktrees; never touch the developer's real repos.
- A unit test suite that starts the mock agent has "mock agent" in its title: `npm run mutation` leaves those suites
  out to stay fast (#332).
- Integration tests on Linux run under `xvfb-run -a`.

## Commands

- `npm run build` | `npm run watch` | `npm test` | `npm run package`
- `npm run test:real-agent`: opt-in check against the real Claude Agent (uses your Claude login; not part of `npm test`).
- `npm run check` (format, types, lint, architecture, unused code, Markdown, spelling) |
  `npm run check:full` (`check` + vulnerability scan + tests with coverage + packaging gate). Tools and configs:
  `docs/STATUS.md` → Tooling.
- `npm run coverage`: build, then the unit and integration tests under c8 (webview coverage comes over a loopback
  DevTools port, `scripts/webviewCoverage.mjs`); fails below the line and branch floor in `.c8rc.json` (report in
  `coverage/index.html`).
- `npm run mutation`: StrykerJS mutation testing on the unit tests without the "mock agent" suites (about 3 min); fails
  below the covered-code floor in `scripts/mutation-check.mjs` (report in `reports/mutation/mutation.html`).
- `npm run release`: full-history secret scan, `check:full`, `mutation`, VSIX and CycloneDX SBOM. Needs
  `brew install osv-scanner gitleaks`.
- In `site/` (the website, its own package): `npm run check` (Prettier, `astro check`, ESLint with the Astro and
  strict a11y rules, build, html-validate, offline lychee, pa11y-ci in both themes) | `npm run check:links` (adds
  external links) | `npm run deploy` (both checks, then `wrangler deploy`). Needs `brew install lychee`.
- F5 launches the Extension Development Host.

## Quality gate

No CI pipeline yet. `npm run check:full` run locally is the quality gate; the lefthook hooks run the
fast checks automatically, including gitleaks on staged changes. `check:full` fails on High or Critical vulnerabilities
in production dependencies (OSV-Scanner) and below the c8 line and branch coverage floor (`npm run coverage`).
The website has its own gate: run `npm run check` in `site/` after changing anything there; `npm run deploy` refuses
to deploy when it or the external link check fails.

## Safety rules

- Never auto-approve ACP permission requests; always surface them to the user.
- Restrict `fs/*` requests to the session's effective roots (cwd + additionalDirectories).
- Never delete worktrees, branches or files the extension did not create; destructive actions
  require explicit user confirmation.
- Redact secrets and env values in logs. Never commit tokens, `.env` files or credentials.
- Launching agents requires a trusted workspace.
