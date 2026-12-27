/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #158: agents never write a secret into Sunbeam's settings. Where Sunbeam expands `${env:NAME}` (MCP server entries,
 * harness launches), a value whose name looks secret (an env variable, an HTTP header, a `--token` style argument's
 * value) must take the secret from such a template; an auth scheme word such as `Bearer` may stay literal. Preset
 * values (`_meta`, config options, startup commands) are sent to the agent as stored, so they cannot hold a secret at
 * all and a template there is refused too. No value, argument or URL may contain a secret-looking literal
 * (`TOKEN=…`, `sk-…`, `ghp_…`, private keys …). Pure.
 */
import { isSecretKey, REDACTED, redactSecrets, SECRET_FLAG } from '../../acp/redact';

const ENV_TEMPLATE = /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g;
const SCHEME_ONLY = /^\s*(?:Bearer|Basic|Token|Bot)?\s*$/i;
const HOW =
  'put it in an environment variable and write `${env:NAME}` instead (e.g. "Bearer ${env:GITHUB_TOKEN}"); ' +
  'VS Code must be started with NAME set.';
const NOT_IN_PRESETS =
  'Presets are sent to the agent as stored and cannot hold secrets: give the harness an environment variable ' +
  'instead (set_harness with env {"NAME": "${env:NAME}"}), which Sunbeam expands when it starts the agent.';

/**
 * Why `value` (named `name`, at `where`) may not be written, or undefined when it may. `expands`: whether Sunbeam
 * expands `${env:NAME}` in this field (false for presets: the agent would get the template text).
 */
function valueProblem(
  where: string,
  name: string | undefined,
  value: string,
  expands = true,
): string | undefined {
  if (!expands) {
    if (value.includes('${env:'))
      return `${where} uses \`\${env:…}\`, which presets do not expand (the agent would get the text as is). ${NOT_IN_PRESETS}`;
    if (name !== undefined && value.trim())
      return `${where} looks like a secret ("${name}"). ${NOT_IN_PRESETS}`;
    return redactSecrets(value) !== value
      ? `${where} contains a secret-looking value. ${NOT_IN_PRESETS}`
      : undefined;
  }
  const literal = value.replace(ENV_TEMPLATE, '');
  const templated = literal !== value;
  if (name !== undefined && literal.trim() && !(templated && SCHEME_ONLY.test(literal)))
    return `${where} looks like a secret ("${name}"): ${HOW}`;
  if (redactSecrets(literal) !== literal) return `${where} contains a secret-looking value: ${HOW}`;
  return undefined;
}

/*
 * Each check takes `before`, the same field in the user's settings now. A value carried forward unchanged (same
 * place, same text) is the user's own and is not checked; every other value is, so replacing a secret the user
 * typed with another literal is refused like adding one (review finding on #158).
 */

/** Problems in a map of names to values (env, headers): secret-named entries must be templates. */
export function mapProblems(
  where: string,
  map: Readonly<Record<string, string>> | undefined,
  before?: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(map ?? {}).flatMap(([k, v]) =>
    before?.[k] === v
      ? []
      : (valueProblem(`${where}.${k}`, isSecretKey(k) ? k : undefined, v) ?? []),
  );
}

/** Problems in a command line (command, then args): the value after a `--token` style flag must be a template. */
export function argsProblems(
  where: string,
  values: readonly string[],
  before?: readonly string[],
): string[] {
  return values.flatMap((v, i) => {
    if (before?.[i] === v) return [];
    const previous = i > 0 ? values[i - 1] : undefined;
    const flag = previous !== undefined && SECRET_FLAG.test(previous) ? previous : undefined;
    return valueProblem(`${where}[${i}]`, flag, v) ?? [];
  });
}

/** Problems in a single value (a URL; with `expands` false, a preset's startup command). */
export function textProblems(
  where: string,
  value: string | undefined,
  before?: string,
  expands = true,
): string[] {
  const problem =
    value === undefined || value === before
      ? undefined
      : valueProblem(where, undefined, value, expands);
  return problem ? [problem] : [];
}

/**
 * Problems in a preset's JSON (`_meta`, config options), sent as stored: no secret-named field may hold a value, no
 * `${env:…}` template (not expanded there), no secret literals.
 */
export function presetJsonProblems(
  where: string,
  value: unknown,
  before?: unknown,
  depth = 0,
): string[] {
  if (depth > 32) return [];
  if (typeof value === 'string')
    return textProblems(where, value, typeof before === 'string' ? before : undefined, false);
  if (Array.isArray(value))
    return value.flatMap((v, i) =>
      presetJsonProblems(
        `${where}[${i}]`,
        v,
        Array.isArray(before) ? before[i] : undefined,
        depth + 1,
      ),
    );
  if (!value || typeof value !== 'object') return [];
  const old =
    before && typeof before === 'object' && !Array.isArray(before)
      ? (before as Record<string, unknown>)
      : {};
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === 'string'
      ? old[k] === v
        ? []
        : (valueProblem(`${where}.${k}`, isSecretKey(k) ? k : undefined, v, false) ?? [])
      : presetJsonProblems(`${where}.${k}`, v, old[k], depth + 1),
  );
}

/**
 * A value as shown to the user or an agent: a secret-named literal is masked (an `${env:NAME}` template, with an
 * optional scheme word, is shown), other secret-looking text redacted. New values have passed the checks above, so
 * this only hides what a user typed into the settings themselves.
 */
export function shownValue(name: string, value: string): string {
  if (isSecretKey(name) && valueProblem('', name, value)) return REDACTED;
  return redactSecrets(value);
}

/** Command-line values for display: the value after a `--token` style flag masked as in `shownValue`. */
export function shownArgs(values: readonly string[]): string[] {
  return values.map((v, i) => {
    const previous = i > 0 ? values[i - 1] : undefined;
    return previous !== undefined && SECRET_FLAG.test(previous)
      ? shownValue(previous, v)
      : redactSecrets(v);
  });
}

/**
 * Secret problems of a raw preset; values unchanged from `before` (the settings now) are not checked. Used by
 * `set_start_preset` and Manage Presets (#237).
 */
export function presetSecrets(
  raw: Readonly<Record<string, unknown>>,
  before: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const commandTexts = (r: Readonly<Record<string, unknown>> | undefined) => {
    const list = r?.['startupCommands'];
    return Array.isArray(list)
      ? list.map((c: unknown) => {
          if (typeof c === 'string') return c;
          const text: unknown =
            typeof c === 'object' && c !== null
              ? (c as Record<string, unknown>)['text']
              : undefined;
          return typeof text === 'string' ? text : undefined;
        })
      : [];
  };
  const old = commandTexts(before);
  return [
    ...presetJsonProblems('configOptions', raw['configOptions'], before?.['configOptions']),
    ...presetJsonProblems('meta', raw['meta'], before?.['meta']),
    ...commandTexts(raw).flatMap((text, i) =>
      textProblems(`startupCommands[${i}]`, text, old[i], false),
    ),
  ];
}
