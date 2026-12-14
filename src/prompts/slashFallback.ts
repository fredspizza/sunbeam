/**
 * The slash-command fallback (#223): a `/command` the session's agent does not offer is answered by the Prompt
 * Library prompt of the same name, so commands behave alike across harnesses. Pure.
 *
 * A command matches a built-in by its id (`/review` → `review`) or any prompt whose name becomes the same slug
 * (`Grill me` → `grill-me`); case-insensitive, and a `namespace:` prefix is dropped (`/acme:review` → `review`).
 * Commands the agent advertises always run natively; transforms (#134) never stand in for a command.
 */
import { activePrompts, type EffectiveLibrary, isTransformPrompt } from './libraryModel';
import { type LibraryPrompt } from './types';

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
  if (!slug) return undefined;
  const candidates = activePrompts(lib).filter((p) => !isTransformPrompt(p));
  const rank = { workspace: 0, user: 1, builtin: 2 } as const;
  const prompt =
    candidates.find((p) => p.builtinId === slug) ??
    candidates
      .filter((p) => nameSlug(p.name) === slug)
      .sort((a, b) => rank[a.source] - rank[b.source])[0];
  return prompt && { prompt, parameters: command.parameters };
}

/**
 * The prompt's text with the command's parameters: already filled in when the body uses `{{parameters}}` (an empty
 * one leaves no run of blank lines behind), else appended as a paragraph (nothing when there are none).
 */
export function withParameters(text: string, used: readonly string[], parameters: string): string {
  if (used.includes('parameters')) return parameters ? text : text.replace(/\n{3,}/g, '\n\n');
  if (!parameters) return text;
  return text ? `${text}\n\n${parameters}` : parameters;
}
