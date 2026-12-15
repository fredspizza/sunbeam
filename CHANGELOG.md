# Changelog

All notable changes to this extension are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **Manage Presets**: add, edit, reorder and delete start presets in a list beside an editor, and choose the
  default preset, each harness's default preset and the presets code reviews run on (Run With…). Start Session
  opens New Session filled in with a preset.

- Reconnect after a window reload: sessions are restored as disconnected with their cached transcript, then
  resumed with ACP `session/resume`, or with `session/load`, which replays the history. Up to
  `reconnectConcurrency` agents launch at the same time. Without `reconnectOnStartup`, a session reconnects
  when its chat is first opened.
- A **Reconnect** action in the chat banner, in the session context menu and as **Reconnect All Sessions**.
- **Import Sessions from Harness…**: adopt sessions an agent lists for the workspace folders (`session/list`).
- Agent crashes: the session shows as disconnected and the chat says "Agent exited (code N)". Open request cards
  are cancelled. Tool calls stay as the agent last reported them.
- Protocol errors show at most one toast per session per minute, with a link to the protocol log.
- Settings `reconnectOnStartup`, `reconnectConcurrency`, `transcript.cacheItems` and
  `transcript.maxTerminalOutput`.
- The Session Info panel shows a warning row when a working directory or worktree was removed.
- README, ROADMAP and a VSIX smoke test.

### Changed

- Renamed the extension to Sunbeam.
- New icons: an outlined sun in the activity bar and on chat tabs, and a gold sun as the Marketplace icon.
- The transcript cache now also keeps the tool calls, plans and request cards that its items refer to.
- Terminal output in the chat is capped at 1 MiB per tool call (was 512 KiB), with a "truncated" marker.
- Deactivation writes pending transcript caches before closing the agent sessions.

## [0.0.1]

Phases 1–7: harness registry, ACP connection and protocol log, session model, Sessions panel, Session Info
panel, git and diff links, chat view, New Session with worktrees, session management and attention signals.
