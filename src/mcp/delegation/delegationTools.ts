/**
 * The `delegation` tools of the built-in Sunbeam MCP server (#29): a session hands a task to another configured
 * harness and gets the outcome back. Rules (decisions on #29):
 * - Any configured harness, without an extra launch confirmation: the delegate's own permission requests are
 *   surfaced to the user like any session's.
 * - Depth 1: a delegate gets no delegation tools, and the port refuses a delegate caller as well.
 * - A call waits a bounded time in all (`sunbeam.delegation.waitSeconds`, 45 s by default, below common MCP
 *   client timeouts), the delegate's launch (worktree, agent setup) included. A turn still running then is collected
 *   with `get_delegate_result`; a delegate still starting answers with a launch id the tools accept until then.
 * - A caller sees and drives only its own delegates.
 */
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type DelegateTurnResult } from '../../model/DelegateSessions';
import { errorMessage } from '../../util/logger';
import { json, toolError } from '../toolResults';
import { type DelegateSummary, type DelegationBinding } from './delegationControl';
import { isLaunchId } from './launches';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** Starts or drives another agent, which may change files (with the user's permission). */
const AGENT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const STOP = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** Waits up to `ms` for `promise`; undefined when it has not settled by then (a rejection is thrown). */
async function waitFor<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(
      () => {
        resolve(undefined);
      },
      Math.max(0, ms),
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function turnResult(r: DelegateTurnResult) {
  return json({
    delegateId: r.delegateId,
    state: r.state,
    ...(r.reply !== undefined ? { reply: r.reply } : {}),
    ...(r.stopReason ? { stopReason: r.stopReason } : {}),
    ...(r.error ? { error: r.error } : {}),
    changedFiles: r.changedFiles,
    ...(r.cost ? { cost: r.cost } : {}),
    durationMs: r.durationMs,
  });
}

function stillRunning(delegateId: string) {
  return json({
    delegateId,
    state: 'running',
    message:
      'The delegate is still working. Call get_delegate_result with this delegateId to wait for its answer.',
  });
}

function stillStarting(launchId: string) {
  return json({
    delegateId: launchId,
    state: 'running',
    starting: true,
    message:
      'The delegate is still starting (its worktree or agent is being set up). Call get_delegate_result with ' +
      'this delegateId to wait; the result then gives the delegate its own id.',
  });
}

const launchFailed = (error: string) => toolError(`The delegate could not start: ${error}`);

function delegateSummary(d: DelegateSummary) {
  return {
    delegateId: d.id,
    title: d.title,
    agent: d.harnessId,
    agentName: d.harness,
    cwd: d.cwd,
    ...(d.turnState ? { lastTurn: d.turnState } : {}),
    // A turn, not the process: a `caller`-lifetime delegate is connected while idle, and a follow-up turn runs
    // while the delegate is still reconnecting.
    running: d.turnRunning,
    connected: d.connected,
    ...(d.worktree ? { worktree: d.worktree } : {}),
  };
}

/** A default title: the prompt's first line, shortened. */
function titleFrom(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || 'Delegated task';
}

/** Registers the delegation tools on `server`. */
export function registerDelegationTools(server: McpServer, b: DelegationBinding): void {
  const { port } = b;

  /** The calling session, or a tool error when it cannot delegate. */
  const callerOrError = (): { id: string } | { error: ReturnType<typeof toolError> } => {
    const id = b.caller();
    if (!id) return { error: toolError('This session is still starting. Try again in a moment.') };
    if (port.isDelegate(id))
      return { error: toolError('A delegate cannot delegate further (nesting depth is 1).') };
    return { id };
  };

  /** A budget for one call: the time left of `waitSeconds` from now. */
  const budget = () => {
    const end = Date.now() + b.waitMs();
    return () => end - Date.now();
  };

  /**
   * A delegate id as given (a launch id while the delegate starts, or an id a fresh start replaced) → the id the
   * delegate has now, a launch still starting, or a tool error.
   */
  const resolveId = (
    given: string,
  ):
    | { id: string }
    | { starting: Promise<{ delegateId: string }>; launchId: string }
    | { error: ReturnType<typeof toolError> } => {
    if (!isLaunchId(given)) return { id: port.currentId(given) };
    const launch = b.launches.get(given);
    if (!launch) return { error: toolError(`No delegate ${given} of this session.`) };
    if (launch.state === 'failed') return { error: launchFailed(launch.error) };
    if (launch.state === 'starting') return { starting: launch.started, launchId: given };
    return { id: port.currentId(launch.delegateId) };
  };

  /** The caller's delegate `delegateId`, or a tool error. */
  const ownDelegate = (
    callerId: string,
    delegateId: string,
  ): { d: DelegateSummary } | { error: ReturnType<typeof toolError> } => {
    const d = port.delegates(callerId).find((x) => x.id === delegateId);
    return d
      ? { d }
      : {
          error: toolError(
            `No delegate ${delegateId} of this session. list_agents shows this session's delegates.`,
          ),
        };
  };

  const overCap = (callerId: string) => {
    const max = port.maxRunning();
    return max > 0 && port.runningFor(callerId) >= max
      ? toolError(
          `This session already has ${max} delegate turn(s) running (sunbeam.delegation.maxRunning). ` +
            'Wait for one with get_delegate_result, or end one with end_delegate.',
        )
      : undefined;
  };

  server.registerTool(
    'list_agents',
    {
      title: 'List agents',
      description:
        'The agents (harnesses) this session can delegate a task to with `delegate`, with their start presets, ' +
        "and this session's delegates (`running`: a turn runs; `connected`: its agent process runs). `keepsDelegateAlive`: the agent cannot resume a session, so its delegate " +
        'keeps running between turns (null: not known yet).',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      return json({
        agents: port.agents().map((a) => ({
          id: a.id,
          name: a.name,
          presets: a.presets,
          keepsDelegateAlive: a.keepsDelegateAlive ?? null,
        })),
        delegates: port.delegates(caller.id).map(delegateSummary),
      });
    },
  );

  server.registerTool(
    'delegate',
    {
      title: 'Delegate a task',
      description:
        'Hands a task to another agent: starts a new session of that agent (shown to the user under this one) and ' +
        'sends it `prompt`. Waits a while for the answer; if the agent is still starting or working then, returns ' +
        '`state: running` with a delegateId (a temporary `launch-N` while it starts): call get_delegate_result ' +
        "with it to wait again. The result has the agent's " +
        'answer, stop reason, the files it changed (relative to its folder), cost and duration. It works in this ' +
        "session's folder unless `worktree` is true (a new git worktree and branch off this session's branch). The " +
        "user answers the delegate's permission requests. Send follow-ups with `continue`.",
      inputSchema: z.object({
        agent: z.string().describe('Agent (harness) id from list_agents.'),
        prompt: z
          .string()
          .min(1)
          .describe('The task, self-contained: the delegate sees nothing else.'),
        preset: z.string().optional().describe('A start preset id of the agent (list_agents).'),
        title: z
          .string()
          .optional()
          .describe('Title shown to the user. Default: the first line of the prompt.'),
        worktree: z
          .boolean()
          .optional()
          .describe(
            "Work in a new git worktree and branch off this session's branch. Default false.",
          ),
      }),
      annotations: AGENT,
    },
    async ({ agent, prompt, preset, title, worktree }) => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const choice = port.agents().find((a) => a.id === agent);
      if (!choice) return toolError(`Unknown agent "${agent}". list_agents shows the agents.`);
      if (preset !== undefined && !choice.presets.some((p) => p.id === preset))
        return toolError(`Agent "${agent}" has no start preset "${preset}".`);
      const capped = overCap(caller.id);
      if (capped) return capped;
      // One budget for the whole call: a slow launch must not use up the caller's MCP timeout.
      const left = budget();
      const launch = port.start(caller.id, {
        harnessId: agent,
        presetId: preset,
        prompt,
        title: `${title?.trim() || titleFrom(prompt)} · ${choice.name}`,
        worktree: worktree ?? false,
      });
      const launchId = b.launches.track(launch);
      let started: Awaited<typeof launch> | undefined;
      try {
        started = await waitFor(launch, left());
      } catch (err) {
        return launchFailed(errorMessage(err));
      }
      if (!started) return stillStarting(launchId);
      const result = await waitFor(started.done, left());
      return result ? turnResult(result) : stillRunning(started.delegateId);
    },
  );

  server.registerTool(
    'continue',
    {
      title: 'Continue a delegate',
      description:
        "Sends a follow-up prompt to one of this session's delegates (it keeps its conversation) and waits for the " +
        'answer like `delegate`. Fails while a turn of that delegate is still running, or once the user archived it.',
      inputSchema: z.object({
        delegateId: z.string().describe('From delegate or list_agents.'),
        prompt: z.string().min(1),
      }),
      annotations: AGENT,
    },
    async ({ delegateId: given, prompt }) => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const resolved = resolveId(given);
      if ('error' in resolved) return resolved.error;
      if ('starting' in resolved)
        return toolError(
          'This delegate is still starting. Wait for its first answer with get_delegate_result.',
        );
      const delegateId = resolved.id;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      if (port.running(delegateId))
        return toolError(
          'A turn of this delegate is still running. Wait for it with get_delegate_result.',
        );
      const capped = overCap(caller.id);
      if (capped) return capped;
      let done: Promise<DelegateTurnResult>;
      try {
        done = port.continue(delegateId, prompt);
      } catch (err) {
        return toolError(errorMessage(err));
      }
      const result = await waitFor(done, b.waitMs());
      // A delegate that never ran a prompt is started fresh under a new id (#152): report the one it has now.
      return result ? turnResult(result) : stillRunning(port.currentId(delegateId));
    },
  );

  server.registerTool(
    'get_delegate_result',
    {
      title: 'Get a delegate result',
      description:
        "The outcome of a delegate's last turn. Waits a while if the turn is still running; `state: running` " +
        'means call again.',
      inputSchema: z.object({ delegateId: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ delegateId: given }) => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const left = budget();
      const resolved = resolveId(given);
      if ('error' in resolved) return resolved.error;
      let delegateId: string;
      if ('starting' in resolved) {
        let started: { delegateId: string } | undefined;
        try {
          started = await waitFor(resolved.starting, left());
        } catch (err) {
          return launchFailed(errorMessage(err));
        }
        if (!started) return stillStarting(resolved.launchId);
        delegateId = port.currentId(started.delegateId);
      } else delegateId = resolved.id;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      const running = port.running(delegateId);
      if (running) {
        const result = await waitFor(running, left());
        return result ? turnResult(result) : stillRunning(port.currentId(delegateId));
      }
      const last = port.lastResult(delegateId);
      if (last) return turnResult(last);
      const state = own.d.turnState;
      if (!state) return toolError('This delegate has not run a turn yet.');
      return json({
        delegateId,
        state,
        message:
          state === 'interrupted'
            ? 'A window reload interrupted the turn. Send it again with continue.'
            : 'The answer is no longer available (the window was reloaded). Ask again with continue.',
      });
    },
  );

  server.registerTool(
    'end_delegate',
    {
      title: 'End a delegate',
      description:
        "Ends one of this session's delegates: cancels a running turn and stops its agent process. The delegate " +
        'stays listed (the user can still read its chat); continue resumes it where the agent supports it.',
      inputSchema: z.object({ delegateId: z.string() }),
      annotations: STOP,
    },
    async ({ delegateId: given }) => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const resolved = resolveId(given);
      if ('error' in resolved) return resolved.error;
      if ('starting' in resolved)
        return toolError(
          'This delegate is still starting; it can be ended once get_delegate_result gives its id.',
        );
      const delegateId = resolved.id;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      try {
        await port.end(delegateId);
      } catch (err) {
        return toolError(`Ending the delegate failed: ${errorMessage(err)}`);
      }
      return json({ ok: true, delegateId, message: 'The delegate was ended.' });
    },
  );
}
