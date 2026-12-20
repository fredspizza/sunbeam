# Changelog

All notable changes to this extension are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.0] - 2026-12-20

The first public release. Run and supervise several AI coding sessions from VS Code through the Agent Client
Protocol (ACP).

### Added

- **Harnesses**: Claude Agent, Codex and Antigravity, resolved from the ACP Registry, plus custom command harnesses
  in `sunbeam.harnesses`. **Manage Harnesses** edits them and adds any agent from the registry.
- **Sessions panel**: every session with its state, harness, model, mode and usage; archive, group, filter and
  rename sessions.
- **Session Info panel**: the selected session's branch and base, plans, modified files with diffs against the
  merge-base, and subagents.
- **Chat tab per session**: tool calls, diffs, terminal output, plans, permission and question cards, slash
  commands, `@` file attachments and dictation. **Review** shows findings as cards with **Fix Selected** and
  **Fix All**.
- **Prompt Library**: saved prompts with per-agent variants and variables, picked with `//` in the prompt box,
  shared by a repository in `.sunbeam/prompts/`.
- **New Session**: a form with harness, start options and presets, folder, an optional new git worktree, a title and
  a first prompt. **Manage Presets** edits each harness's start presets and the defaults.
- **From anywhere in VS Code**: Fix with Sunbeam, Add to Chat, Resolve Merge Conflicts with Sunbeam and Fix Test with
  Sunbeam.
- **MCP servers**: Manage MCP Servers, with discovery from MCP marketplaces.
- **Attention signals**: a badge, a status bar summary and notifications when a session needs you.
- **Reconnect after a window reload** through ACP `session/resume` or `session/load`, a cached transcript for agents
  that can do neither, and **Import Sessions from Harness…**.
- A protocol log per agent process, with secrets redacted.
