/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * The slash-command fallback (#223): a `/command` the session's agent does not offer is answered by the Prompt
 * Library prompt of the same name, so commands behave alike across harnesses. Pure.
 *
 * A command matches a built-in by its id (`/review` → `review`) or any prompt whose name becomes the same slug
 * (`Grill me` → `grill-me`); case-insensitive, and a `namespace:` prefix is dropped (`/acme:review` → `review`).
 * Commands the agent advertises always run natively, and `/clear`, `/reset`, `/new` stay Sunbeam's (#178);
 * transforms (#134) never stand in for a command.
 */
import {
  activePrompts,
  type EffectiveLibrary,
  isGitHubPrompt,
  isTransformPrompt,
} from './libraryModel';
import { type LibraryPrompt } from './types';

/**
 * Commands Sunbeam handles itself by starting a new session (#178, `newConversationCommand` in
 * `src/model/commands.ts`): a prompt of that name never stands in for them.
 */
const NEW_CONVERSATION_COMMANDS: ReadonlySet<string> = new Set(['clear', 'reset', 'new']);

/** `/name` and the text after it. Names are word characters, `.`, `:` and `-`, so paths are not commands. */
const COMMAND = /^\s*\/([\w.:-]+)(?:\s+([\s\S]*))?$/;

export interface SlashCommandText {
  name: string;
  parameters: string;
}

/** The slash command `text` is, or undefined (plain text, a path, or the `//` Prompt Library list). */
export function parseSlashCommand(text: string): SlashCommandText | undefined {
  const m = COMMAND.exec(text);
  if (!m) return undefined;
  return { name: m[1] ?? '', parameters: (m[2] ?? '').trim() };
}

/** A prompt's name as the slug a command is compared with: `Grill me` → `grill-me`. */
export function nameSlug(name: string): string {
  return name
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/** A typed command name as a slug, without a `namespace:` prefix. */
export function commandSlug(name: string): string {
  return nameSlug(name.slice(name.lastIndexOf(':') + 1));
}

export interface FallbackMatch {
  prompt: LibraryPrompt;
  parameters: string;
}

/**
 * The library prompt that answers `text`, or undefined: not a slash command, one the agent advertises (`commands`),
 * or no prompt has its name. A built-in's id wins over a name; among names, a repository prompt over the user's own
 * over a built-in.
 */
export function fallbackPrompt(
  lib: EffectiveLibrary,
  commands: readonly { name: string }[],
  text: string,
): FallbackMatch | undefined {
  const command = parseSlashCommand(text);
  if (!command) return undefined;
  const typed = command.name.toLocaleLowerCase();
  if (commands.some((c) => c.name.toLocaleLowerCase() === typed)) return undefined;
  const slug = commandSlug(command.name);
  if (!slug || NEW_CONVERSATION_COMMANDS.has(typed)) return undefined;
  // GitHub prompts need an issue or pull request from the GitHub Pull Requests views (#154).
  const candidates = activePrompts(lib).filter((p) => !isTransformPrompt(p) && !isGitHubPrompt(p));
  const rank = { workspace: 0, user: 1, builtin: 2 } as const;
  const prompt =
    candidates.find((p) => p.builtinId === slug) ??
    candidates
      .filter((p) => nameSlug(p.name) === slug)
      .sort((a, b) => rank[a.source] - rank[b.source])[0];
  return prompt && { prompt, parameters: command.parameters };
}

/**
 * The prompt's text with the command's parameters appended as a paragraph when the body does not use
 * `{{parameters}}` (nothing when there are none).
 */
export function withParameters(text: string, used: readonly string[], parameters: string): string {
  if (!parameters || used.includes('parameters')) return text;
  return text ? `${text}\n\n${parameters}` : parameters;
}

const PARAMETERS_LINE = /^[ \t]*\{\{\s*parameters\s*\}\}[ \t]*$/;

/**
 * A body for empty parameters: each line that holds only `{{parameters}}` is removed with the blank lines after it
 * when a blank line precedes it, so no run of blank lines is left. Only the body is changed, before the other
 * variables are filled in, so their values (a selection, the transcript) keep their blank lines.
 */
export function dropEmptyParameterLines(body: string): string {
  const out: string[] = [];
  let skipBlank = false;
  for (const line of body.split('\n')) {
    if (PARAMETERS_LINE.test(line)) {
      skipBlank = out.length === 0 || out[out.length - 1]?.trim() === '';
      continue;
    }
    if (skipBlank && line.trim() === '') continue;
    skipBlank = false;
    out.push(line);
  }
  return out.join('\n');
}
