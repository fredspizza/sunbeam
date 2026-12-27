/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The `uiControl` tools of the built-in Sunbeam MCP server (#158): the Prompt Library, the sessions and
 * navigation. Rules (decisions on #158):
 * - Reads and navigation run directly; navigation is limited to the calling session's folders.
 * - Prompt creates and edits only open the Prompt Library editor prefilled; the user saves.
 * - Deleting (or resetting) a prompt, and archiving a session that is working, ask the user first.
 * - New sessions open the New Session form prefilled; the user starts them.
 */
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { keepInRealRoots, resolveInRoots } from '../ide/ideContext';
import { json, toolError } from '../toolResults';
import { PROPOSAL_WAIT_MS, type ProposalState } from './proposals';
import { type PromptInfo, type SessionInfo, type UiControlBinding } from './uiControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** Opens or reveals something in VS Code; changes no data. */
const NAVIGATION = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const CHANGE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

const ok = (message: string) => json({ ok: true, message });
/** A navigation result: what actually opened. */
const opened = (what: string, message: string) => json({ ok: true, opened: what, message });
const cancelled = (message: string) => json({ ok: false, cancelled: true, message });

function promptSummary(p: PromptInfo) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    source: p.source,
    required: p.required,
    edited: p.edited,
    harnessOverrides: Object.keys(p.overrides),
    ...(p.file ? { file: p.file } : {}),
  };
}

function sessionSummary(s: SessionInfo, caller: string | undefined) {
  return {
    id: s.id,
    title: s.title,
    harness: s.harness,
    harnessId: s.harnessId,
    state: s.state,
    connected: s.connected,
    cwd: s.cwd,
    ...(s.additionalDirectories.length ? { additionalDirectories: s.additionalDirectories } : {}),
    ...(s.branch ? { branch: s.branch } : {}),
    ...(s.model ? { model: s.model } : {}),
    archived: s.archived,
    ...(s.group ? { group: s.group } : {}),
    ...(s.temporaryRuns ? { runningTemporarySessions: s.temporaryRuns } : {}),
    ...(s.id === caller ? { isCurrentSession: true } : {}),
  };
}

/** The tool result for a proposal's state (`undefined`: the id is unknown). */
function proposalResult(proposalId: string, state: ProposalState | undefined) {
  switch (state?.outcome) {
    case 'saved':
      return json({ ok: true, saved: { id: state.id, name: state.name } });
    case 'cancelled':
      return cancelled('The user closed the editor without saving. Nothing changed.');
    case 'busy':
      return toolError(
        'The user already has the editor for this prompt open. Ask them to save or close it first.',
      );
    case 'open':
      return json({
        ok: false,
        pending: true,
        proposalId,
        message:
          'The editor is still open and the user has not decided yet. Nothing is saved until they click ' +
          'Save; call get_prompt_proposal with this proposalId to learn the outcome. Do not propose it again.',
      });
    case undefined:
      return toolError(`No pending proposal "${proposalId}" in this session.`);
  }
}

/** Files one `send_file` call shows at most (#187). */
const MAX_SENT_FILES = 20;

/** Whether `file` is an existing regular file (symlinks followed). */
async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

const sessionIdArg = z
  .string()
  .optional()
  .describe('A session id from list_sessions. Default: this session.');

/** Registers the uiControl tools on `server`. */
export function registerUiControlTools(server: McpServer, b: UiControlBinding): void {
  const { port } = b;
  const waitMs = b.proposalWaitMs ?? PROPOSAL_WAIT_MS;

  const findPrompt = async (id: string) => (await port.prompts()).find((p) => p.id === id);
  /** The session `id` names (default: the caller), or an error message. */
  const findSession = (id: string | undefined): SessionInfo | string => {
    const target = id ?? b.caller();
    if (!target) return 'This session is still starting; try again in a moment.';
    return port.sessions().find((s) => s.id === target) ?? `No session with id "${target}".`;
  };
  /** The caller's id for the tools that use its branch and merge-base. */
  const callerId = (): string | undefined => b.caller();
  /** A file in the caller's folders (symlinks resolved), or undefined. */
  const fileInRoots = async (arg: string): Promise<string | undefined> => {
    const resolved = resolveInRoots(b.roots, arg);
    if (!resolved) return undefined;
    const [real] = await keepInRealRoots([resolved], (p) => p, b.roots);
    return real;
  };

  // ---------------- Prompt Library ----------------

  server.registerTool(
    'list_prompts',
    {
      title: 'List prompts',
      description:
        "The prompts in Sunbeam's Prompt Library (built-in, the user's own, and the repository's " +
        '`.sunbeam/prompts/`), without their text. Use get_prompt for the text.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => json({ prompts: (await port.prompts()).map(promptSummary) }),
  );

  server.registerTool(
    'get_prompt',
    {
      title: 'Get prompt',
      description:
        'A Prompt Library prompt with its default text and per-harness texts (harness id → text).',
      inputSchema: z.object({ id: z.string().describe('A prompt id from list_prompts.') }),
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      const p = await findPrompt(id);
      return p
        ? json({ ...promptSummary(p), body: p.body, overrides: p.overrides })
        : toolError(`No prompt with id "${id}".`);
    },
  );

  server.registerTool(
    'propose_prompt',
    {
      title: 'Propose a prompt',
      description:
        'Creates a Prompt Library prompt (no id) or changes one (id), by opening the Prompt Library editor ' +
        'prefilled with your text. Nothing is saved until the user reviews it and clicks Save. The call waits ' +
        'for that (up to about 45 seconds) and returns the saved id, or cancelled when the user closes the ' +
        'editor; if the user has not decided yet it returns pending with a proposalId for ' +
        'get_prompt_proposal. Fields you leave out keep their current value. Prompt text may use variables ' +
        'such as {{branch}}, {{base}}, {{file}}.',
      inputSchema: z.object({
        id: z.string().optional().describe('The prompt to change. Leave out to create one.'),
        name: z.string().optional().describe('Required for a new prompt.'),
        description: z.string().optional(),
        body: z
          .string()
          .optional()
          .describe('The default prompt text (Markdown). Required for a new prompt.'),
        overrides: z
          .record(z.string(), z.string())
          .optional()
          .describe('Harness id → prompt text for that harness. Replaces all current ones.'),
        target: z
          .enum(['user', 'workspace'])
          .optional()
          .describe(
            "New prompts: 'user' (the user's library, synced; default) or 'workspace' (the repository's " +
              '`.sunbeam/prompts/`, shared through git).',
          ),
      }),
      annotations: CHANGE,
    },
    async ({ id, name, description, body, overrides, target }) => {
      const existing = id === undefined ? undefined : await findPrompt(id);
      if (id !== undefined && !existing) return toolError(`No prompt with id "${id}".`);
      if (!existing && (!name?.trim() || !body?.trim()))
        return toolError('A new prompt needs a name and a body.');
      if (!existing && target === 'workspace' && !port.canWriteRepositoryPrompts())
        return toolError('No workspace folder is open, so a repository prompt cannot be created.');
      const draft = {
        name: name ?? existing?.name ?? '',
        description: description ?? existing?.description ?? '',
        body: body ?? existing?.body ?? '',
        overrides: overrides ?? existing?.overrides ?? {},
      };
      const proposalId = b.proposals.track(port.proposePrompt(id, draft, target ?? 'user'));
      return proposalResult(proposalId, await b.proposals.wait(proposalId, waitMs));
    },
  );

  server.registerTool(
    'get_prompt_proposal',
    {
      title: 'Get prompt proposal',
      description:
        'Whether the user saved or closed a prompt that propose_prompt left pending. Waits up to about 45 ' +
        'seconds for the decision, then answers pending again.',
      inputSchema: z.object({
        proposalId: z.string().describe('The proposalId propose_prompt returned.'),
      }),
      annotations: READ_ONLY,
    },
    async ({ proposalId }) => {
      const state = await b.proposals.wait(proposalId, waitMs);
      return state
        ? proposalResult(proposalId, state)
        : toolError(`No pending proposal "${proposalId}" in this session.`);
    },
  );

  server.registerTool(
    'delete_prompt',
    {
      title: 'Delete prompt',
      description:
        "Deletes the user's own or a repository prompt, after the user confirms. A built-in prompt cannot be " +
        "deleted; an edited built-in is reset to Sunbeam's default text instead (also confirmed).",
      inputSchema: z.object({ id: z.string().describe('A prompt id from list_prompts.') }),
      annotations: DESTRUCTIVE,
    },
    async ({ id }) => {
      const p = await findPrompt(id);
      if (!p) return toolError(`No prompt with id "${id}".`);
      if (p.source === 'builtin') {
        if (!p.edited)
          return toolError(`"${p.name}" is a built-in prompt; built-ins cannot be deleted.`);
        const reset = await port.confirm(
          `An agent wants to reset the prompt "${p.name}" to its default.`,
          "Your changes to this built-in prompt are lost; Sunbeam's default text is used again.",
          'Reset Prompt',
        );
        if (!reset) return cancelled('The user declined. Nothing changed.');
        await port.resetPrompt(id);
        return ok(`"${p.name}" was reset to its default text.`);
      }
      if (p.required) return toolError(`"${p.name}" is required and cannot be deleted.`);
      const where =
        p.source === 'workspace'
          ? `The file ${p.file ?? ''} goes to the trash.`
          : "From the user's library.";
      const confirmed = await port.confirm(
        `An agent wants to delete the prompt "${p.name}".`,
        where,
        'Delete Prompt',
      );
      if (!confirmed) return cancelled('The user declined. Nothing changed.');
      await port.deletePrompt(id);
      return ok(`"${p.name}" was deleted.`);
    },
  );

  // ---------------- Sessions ----------------

  server.registerTool(
    'list_sessions',
    {
      title: 'List sessions',
      description:
        "Sunbeam's agent sessions in this VS Code window (any harness), with state, folder, branch, model, " +
        'group and whether archived. The calling session has isCurrentSession.',
      inputSchema: z.object({
        includeArchived: z.boolean().optional().describe('Default false.'),
      }),
      annotations: READ_ONLY,
    },
    ({ includeArchived }) => {
      const caller = b.caller();
      const sessions = port
        .sessions()
        .filter((s) => includeArchived === true || !s.archived)
        .map((s) => sessionSummary(s, caller));
      return json({ sessions });
    },
  );

  server.registerTool(
    'rename_session',
    {
      title: 'Rename session',
      description:
        'Sets the title Sunbeam shows for a session. An empty title goes back to the default title.',
      inputSchema: z.object({ sessionId: sessionIdArg, title: z.string() }),
      annotations: CHANGE,
    },
    ({ sessionId, title }) => {
      const s = findSession(sessionId);
      if (typeof s === 'string') return toolError(s);
      port.renameSession(s.id, title.trim() || undefined);
      return ok(title.trim() ? `Renamed to "${title.trim()}".` : 'The title was reset.');
    },
  );

  server.registerTool(
    'archive_session',
    {
      title: 'Archive session',
      description:
        'Archives another session (closes it and hides it from the Sessions panel) or restores an archived one. A ' +
        'session that is working, or has temporary sessions running for it, is archived only after the user ' +
        'confirms. A session cannot archive itself.',
      inputSchema: z.object({
        sessionId: z.string().describe('A session id from list_sessions.'),
        archived: z
          .boolean()
          .optional()
          .describe('false restores an archived session. Default true.'),
      }),
      annotations: CHANGE,
    },
    async ({ sessionId, archived }) => {
      const s = findSession(sessionId);
      if (typeof s === 'string') return toolError(s);
      const archive = archived ?? true;
      if (s.archived === archive)
        return ok(`"${s.title}" is already ${archive ? 'archived' : 'not archived'}.`);
      const caller = b.caller();
      if (archive && caller !== undefined && s.id === caller)
        return toolError('A session cannot archive itself: that would end this turn.');
      // A temporary session (#134) runs for its original: archiving that cancels this run too.
      if (archive && caller !== undefined && s.id === port.originOf(caller))
        return toolError(
          'A temporary session cannot archive the session it runs for: that would cancel this run.',
        );
      // Working, or idle while temporary runs (#134) go on for it: archiving stops them, so the user decides.
      const working = s.state === 'running' || s.state === 'requires_action';
      const runs = s.temporaryRuns;
      if (archive && (working || runs > 0)) {
        const stops = [
          ...(working ? ['stops its turn'] : []),
          ...(runs > 0
            ? [`cancels ${runs} temporary session${runs === 1 ? '' : 's'} running for it`]
            : []),
        ].join(', ');
        const what = working ? 'is still working' : 'has temporary sessions running for it';
        if (
          !(await port.confirm(
            `An agent wants to archive "${s.title}".`,
            `That session ${what}. Archiving ${stops} and closes it.`,
            'Archive Session',
          ))
        )
          return cancelled('The user declined. Nothing changed.');
      }
      await port.setArchived(s.id, archive);
      return ok(`"${s.title}" was ${archive ? 'archived' : 'unarchived'}.`);
    },
  );

  server.registerTool(
    'set_session_group',
    {
      title: 'Set session group',
      description:
        'Moves a session into a custom group of the Sessions panel (created when new), or out of its group.',
      inputSchema: z.object({
        sessionId: sessionIdArg,
        group: z.string().optional().describe('Leave out or empty to remove it from its group.'),
      }),
      annotations: CHANGE,
    },
    ({ sessionId, group }) => {
      const s = findSession(sessionId);
      if (typeof s === 'string') return toolError(s);
      const name = group?.trim() || undefined;
      port.setGroup(s.id, name);
      return ok(name ? `"${s.title}" is in group "${name}".` : `"${s.title}" is in no group.`);
    },
  );

  server.registerTool(
    'open_session_chat',
    {
      title: 'Open session chat',
      description: "Opens or reveals a session's chat tab.",
      inputSchema: z.object({ sessionId: z.string().describe('A session id from list_sessions.') }),
      annotations: NAVIGATION,
    },
    ({ sessionId }) => {
      const s = findSession(sessionId);
      if (typeof s === 'string') return toolError(s);
      port.openChat(s.id);
      return ok(`Opened the chat of "${s.title}".`);
    },
  );

  server.registerTool(
    'reveal_session',
    {
      title: 'Reveal session',
      description:
        'Selects a session in the Sessions panel and shows it in the Session Info panel (branch, plan, files).',
      inputSchema: z.object({ sessionId: sessionIdArg }),
      annotations: NAVIGATION,
    },
    async ({ sessionId }) => {
      const s = findSession(sessionId);
      if (typeof s === 'string') return toolError(s);
      await port.revealSession(s.id);
      return ok(`Showing "${s.title}".`);
    },
  );

  server.registerTool(
    'start_session',
    {
      title: 'Start a session',
      description:
        "Opens Sunbeam's New Session form prefilled with a harness, start preset, folder, title and first " +
        'prompt. The user reviews it and starts the session; this call returns once the form is open. A form ' +
        'the user already has open is never replaced.',
      inputSchema: z.object({
        harnessId: z
          .string()
          .optional()
          .describe(
            'A harness id. Leave out for the most recently used; an unknown id lists the choices.',
          ),
        presetId: z.string().optional().describe("One of the harness's start presets."),
        folder: z
          .string()
          .optional()
          .describe(
            'Absolute folder, or relative to this session folder. Default: this session folder.',
          ),
        title: z.string().optional(),
        prompt: z.string().optional().describe('The first prompt, sent when the user starts it.'),
      }),
      annotations: CHANGE,
    },
    async ({ harnessId, presetId, folder, title, prompt }) => {
      const harnesses = port.harnesses();
      const harness =
        harnessId === undefined ? undefined : harnesses.find((h) => h.id === harnessId);
      if (harnessId !== undefined && !harness)
        return toolError(
          `No harness "${harnessId}". Harnesses: ${harnesses.map((h) => `${h.id} (${h.name})`).join(', ')}.`,
        );
      if (presetId !== undefined) {
        if (!harness) return toolError('presetId needs a harnessId.');
        if (!harness.presets.some((p) => p.id === presetId))
          return toolError(
            `No start preset "${presetId}" for ${harness.name}. Presets: ${
              harness.presets.map((p) => `${p.id} (${p.label})`).join(', ') || 'none'
            }.`,
          );
      }
      const base = b.roots[0];
      if (!base) return toolError('This session has no folder.');
      const target = folder === undefined ? base : resolvePath(base, folder);
      const opened = await port.openNewSessionForm({
        folder: target,
        ...(harnessId !== undefined ? { harnessId } : {}),
        ...(presetId !== undefined ? { presetId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      });
      if (opened === 'busy')
        return toolError(
          'The user already has the New Session form open. Ask them to finish or close it first.',
        );
      return ok('The New Session form is open; the user starts the session from there.');
    },
  );

  // ---------------- Navigation (this session's folders) ----------------

  server.registerTool(
    'open_file',
    {
      title: 'Open file',
      description:
        "Opens a file of this session's folders in the editor, optionally at a line (one-based).",
      inputSchema: z.object({
        path: z.string().describe('Absolute, or relative to the session folder.'),
        line: z.number().int().min(1).optional(),
      }),
      annotations: NAVIGATION,
    },
    async ({ path, line }) => {
      const file = await fileInRoots(path);
      if (!file) return toolError(`${path} is outside the session's folders.`);
      await port.openFile(file, line);
      return ok(`Opened ${file}.`);
    },
  );

  server.registerTool(
    'send_file',
    {
      title: 'Send file to the user',
      description:
        "Shows files to the user in this session's chat as file cards they can preview, open, save or reveal " +
        '(screenshots, rendered previews, reports, generated files). Writing a file to disk does not show it to ' +
        'the user; call this when they should look at it. Files outside the session folders are shown too, but ' +
        'the user is asked before they open.',
      inputSchema: z.object({
        paths: z
          .array(z.string())
          .min(1)
          .max(MAX_SENT_FILES)
          .describe('Existing files: absolute, or relative to the session folder.'),
        caption: z.string().max(2000).optional().describe('A short note shown above the files.'),
      }),
      annotations: CHANGE,
    },
    async ({ paths, caption }) => {
      const id = callerId();
      if (!id) return toolError('This session is still starting; try again in a moment.');
      const files: string[] = [];
      const missing: string[] = [];
      const cwd = b.roots[0];
      for (const p of paths) {
        // Relative paths need the session folder; never the extension host's working directory (#187).
        if (!nodePath.isAbsolute(p) && !(cwd && nodePath.isAbsolute(cwd)))
          return toolError(
            `${p} is relative, and this session has no folder to resolve it against. Use an absolute path.`,
          );
        const abs = nodePath.isAbsolute(p) ? nodePath.normalize(p) : nodePath.resolve(cwd ?? '', p);
        if (await isRegularFile(abs)) files.push(abs);
        else missing.push(p);
      }
      if (missing.length)
        return toolError(`Not an existing file: ${missing.join(', ')}. Nothing was sent.`);
      if (!port.sendFiles(id, files, caption?.trim() || undefined))
        return toolError(`No session with id "${id}".`);
      return ok(
        `Showed ${files.length === 1 ? (files[0] ?? '') : `${String(files.length)} files`} to the user.`,
      );
    },
  );

  server.registerTool(
    'open_file_diff',
    {
      title: 'Open file diff',
      description:
        "Opens a diff of a file of this session's folders: the merge-base with the session's base branch " +
        'against the working tree (what this branch changed).',
      inputSchema: z.object({
        path: z.string().describe('Absolute, or relative to the session folder.'),
      }),
      annotations: NAVIGATION,
    },
    async ({ path }) => {
      const id = callerId();
      if (!id) return toolError('This session is still starting; try again in a moment.');
      const file = await fileInRoots(path);
      if (!file) return toolError(`${path} is outside the session's folders.`);
      switch (await port.openFileDiff(id, file)) {
        case 'merge-base':
          return opened('diff', `Opened the diff of ${file} against the merge-base.`);
        case 'agent-text':
          return opened(
            'diff',
            `No git merge-base for ${file}; opened your previous text of it against the working tree.`,
          );
        case 'file':
          return opened(
            'file',
            `No diff is available for ${file} (not in a git repository, and no earlier text is known); ` +
              'opened the file instead.',
          );
        case 'nothing':
          return toolError(
            `Nothing to show: ${file} exists neither at the merge-base nor in the working tree.`,
          );
      }
    },
  );

  server.registerTool(
    'open_all_changes',
    {
      title: 'Open all changes',
      description:
        "Opens a multi-file diff of what this session's branch changed against its merge-base, limited to the " +
        "session's folders (changes elsewhere in the repository are left out).",
      inputSchema: z.object({}),
      annotations: NAVIGATION,
    },
    async () => {
      const id = callerId();
      if (!id) return toolError('This session is still starting; try again in a moment.');
      // Both paths of a rename must be inside the roots (symlinks resolved), like every other path the tools take.
      const inRoots = async (paths: readonly string[]) =>
        (await Promise.all(paths.map(fileInRoots))).every((p) => p !== undefined);
      const shown = await port.openAllChanges(id, inRoots);
      if (!shown) return toolError('No git changes are available for this session.');
      const outside = shown.hidden
        ? ` ${shown.hidden} changed file${shown.hidden === 1 ? '' : 's'} outside this session's folders left out.`
        : '';
      if (!shown.shown)
        return json({
          ok: true,
          opened: false,
          message: `No changes in this session's folders; nothing was opened.${outside}`,
        });
      return opened(
        'changes',
        `Opened ${shown.shown} changed file${shown.shown === 1 ? '' : 's'}.${outside}`,
      );
    },
  );

  server.registerTool(
    'open_branch_graph',
    {
      title: 'Open branch graph',
      description:
        "Shows this session's branch in the GitLens Commit Graph, or VS Code's Source Control Graph without " +
        'GitLens.',
      inputSchema: z.object({}),
      annotations: NAVIGATION,
    },
    async () => {
      const id = callerId();
      if (!id) return toolError('This session is still starting; try again in a moment.');
      switch (await port.openBranchGraph(id)) {
        case 'gitlens':
          return opened('gitlens', "Opened this session's branch in the GitLens Commit Graph.");
        case 'builtin':
          return opened(
            'builtin',
            "Opened VS Code's Source Control Graph for this session's repository.",
          );
        case 'unavailable':
          return toolError(
            'No commit graph is available: GitLens is not installed and the Source Control Graph command ' +
              'was not found. Nothing was opened.',
          );
        case 'no-repository':
          return toolError('This session is not in a git repository. Nothing was opened.');
      }
    },
  );
}

/** `p` absolute, or relative to `base`. */
function resolvePath(base: string, p: string): string {
  return nodePath.isAbsolute(p) ? nodePath.normalize(p) : nodePath.resolve(base, p);
}
