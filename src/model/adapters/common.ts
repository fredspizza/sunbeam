/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type Logger } from '../../util/logger';
import { toText } from '../../util/text';
import { type InternalEvent } from '../events';
import {
  KNOWN_CONFIG_CATEGORIES,
  LEGACY_PLAN_ID,
  type AvailableCommand,
  type ConfigCategory,
  type ConfigOption,
  type ConfigSelectChoice,
  type ModesState,
  type Plan,
  type PlanEntry,
  type ReportedState,
  type ToolCallLocation,
} from '../types';

export type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** Patch reading: undefined stays undefined (unchanged), null stays null (clear). */
export function patchStr(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === 'string' ? v : undefined;
}

/**
 * Where a file block (`image`, `resource_link`, `resource`) sits in its message's text (#187): a character offset
 * Sunbeam adds to the attachment, so the chat shows the file card at that point. Attachments cached before #187
 * have none.
 */
const FILE_OFFSET_KEY = 'sunbeamOffset';

/** ACP block types the chat shows as file cards (#187; audio #188), not as text. */
const FILE_BLOCK_TYPES = new Set(['image', 'audio', 'resource_link', 'resource']);

/** Text of one ACP content block; non-text blocks are summarized and returned as attachments. */
function blockText(block: unknown): { text: string; attachment?: unknown } {
  if (!isRecord(block)) return { text: '' };
  const type = block['type'];
  if (type === 'text') return { text: str(block['text']) ?? '' };
  // Images (#59), audio (#188), links and embedded resources (#187) are shown as file cards, not as text.
  if (typeof type === 'string' && FILE_BLOCK_TYPES.has(type))
    return { text: '', attachment: block };
  return { text: `[${String(type)}]`, attachment: block };
}

/** The offset of a file attachment in its message's text (#187), or undefined (not a file block, or cached before). */
export function fileOffset(attachment: unknown): number | undefined {
  if (!isRecord(attachment)) return undefined;
  const at = attachment[FILE_OFFSET_KEY];
  return typeof at === 'number' && Number.isInteger(at) && at >= 0 ? at : undefined;
}

/** File attachments with their offsets moved by `by` (a chunk appended to a message that already had text). */
export function shiftFileOffsets(attachments: unknown[], by: number): unknown[] {
  if (!by) return attachments;
  return attachments.map((a) => {
    const at = fileOffset(a);
    return at === undefined || !isRecord(a) ? a : { ...a, [FILE_OFFSET_KEY]: at + by };
  });
}

/** The text of content blocks with their files written in (`textWithFileLinks`), for text-only consumers. */
export function blocksPlainText(blocks: unknown): string {
  const { text, attachments } = blocksText(blocks);
  return textWithFileLinks(text, attachments);
}

export function blocksText(blocks: unknown): { text: string; attachments?: unknown[] } {
  const list = Array.isArray(blocks)
    ? blocks
    : blocks === undefined || blocks === null
      ? []
      : [blocks];
  let text = '';
  const attachments: unknown[] = [];
  for (const part of list.map(blockText)) {
    if (part.attachment !== undefined) {
      const a = part.attachment;
      attachments.push(
        isRecord(a) && typeof a['type'] === 'string' && FILE_BLOCK_TYPES.has(a['type'])
          ? { ...a, [FILE_OFFSET_KEY]: text.length }
          : a,
      );
    }
    text += part.text;
  }
  return { text, ...(attachments.length ? { attachments } : {}) };
}

/**
 * A message's text with its file attachments written back in at their offsets (#187), as the text used to carry
 * them: a Markdown link for a resource link, the content of an embedded text resource (else a link), `[audio]` for
 * audio. For plain-text
 * uses: `{{transcript}}`, delegate and temporary-run replies, session messages, compaction summaries.
 */
export function textWithFileLinks(
  text: string,
  attachments: readonly unknown[] | undefined,
): string {
  const links = (attachments ?? [])
    .map((a) => ({ a, at: fileOffset(a) }))
    .filter((x): x is { a: Raw; at: number } => x.at !== undefined && isRecord(x.a))
    .filter((x) => x.a['type'] !== 'image');
  if (!links.length) return text;
  let out = '';
  let from = 0;
  for (const { a, at } of links.sort((x, y) => x.at - y.at)) {
    const res = isRecord(a['resource']) ? a['resource'] : a;
    const uri = str(res['uri']) ?? '';
    const name = str(a['title']) ?? str(a['name']) ?? (uri.split('/').pop() || 'file');
    // Audio (#188) has no URI: it reads `[audio]`, as its text did before it became a card.
    const embedded =
      a['type'] === 'resource' ? str(res['text']) : a['type'] === 'audio' ? '[audio]' : undefined;
    const cut = Math.min(at, text.length);
    out += `${text.slice(from, cut)}${embedded ?? `[${name}](${uri})`}`;
    from = cut;
  }
  return out + text.slice(from);
}

/**
 * Unknown categories already logged, per logger (#220): Codex sends `collaboration_mode` with every config update.
 * The extension shares one logger, so each category is logged once per extension session; a test's own logger
 * starts fresh.
 */
const loggedCategories = new WeakMap<Logger, Set<string>>();

function normalizeCategory(
  raw: unknown,
  logger: Logger,
): { category: ConfigCategory; rawCategory?: string } {
  if (raw === undefined || raw === null) return { category: 'other' };
  const value = toText(raw);
  if ((KNOWN_CONFIG_CATEGORIES as readonly string[]).includes(value))
    return { category: value as ConfigCategory };
  let seen = loggedCategories.get(logger);
  if (!seen) loggedCategories.set(logger, (seen = new Set()));
  if (!seen.has(value)) {
    seen.add(value);
    logger.info(`Unknown config option category "${value}" shown under "other"`);
  }
  return { category: 'other', rawCategory: value };
}

/** Normalizes v1 (`id`, `group`) and v2 (`configId`, `groupId`) config options. */
export function normalizeConfigOptions(raw: unknown, logger: Logger): ConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfigOption[] = [];
  for (const o of raw) {
    if (!isRecord(o)) continue;
    const id = str(o['configId']) ?? str(o['id']);
    if (!id) continue;
    const choices: ConfigSelectChoice[] = [];
    let grouped = false;
    if (Array.isArray(o['options'])) {
      for (const entry of o['options']) {
        if (!isRecord(entry)) continue;
        if (Array.isArray(entry['options'])) {
          grouped = true;
          const groupId = str(entry['groupId']) ?? str(entry['group']);
          for (const c of entry['options']) {
            if (isRecord(c) && c['value'] !== undefined) {
              choices.push({
                value: toText(c['value']),
                name: str(c['name']) ?? toText(c['value']),
                description: str(c['description']),
                groupId,
                groupName: str(entry['name']),
              });
            }
          }
        } else if (entry['value'] !== undefined) {
          choices.push({
            value: toText(entry['value']),
            name: str(entry['name']) ?? toText(entry['value']),
            description: str(entry['description']),
          });
        }
      }
    }
    const type = str(o['type']) ?? 'select';
    if (type !== 'select' && type !== 'boolean')
      logger.info(`Unknown config option type "${type}" (${id}) kept read-only`);
    out.push({
      id,
      name: str(o['name']) ?? id,
      description: str(o['description']),
      ...normalizeCategory(o['category'], logger),
      type,
      currentValue: o['currentValue'],
      choices,
      grouped,
    });
  }
  return out;
}

export function normalizeModes(raw: unknown): ModesState | undefined {
  if (!isRecord(raw)) return undefined;
  const current = str(raw['currentModeId']);
  if (!current) return undefined;
  const available = Array.isArray(raw['availableModes'])
    ? raw['availableModes'].filter(isRecord).map((m) => ({
        id: String(m['id']),
        name: str(m['name']) ?? String(m['id']),
        description: str(m['description']),
      }))
    : [];
  return { current, available };
}

function entries(raw: unknown): PlanEntry[] {
  return Array.isArray(raw)
    ? raw.filter(isRecord).map((e) => ({
        content: str(e['content']) ?? '',
        priority: str(e['priority']),
        status: str(e['status']),
      }))
    : [];
}

/** `plan_update.plan` → Plan; an unknown `type` is kept raw (never drops the notification). */
export function normalizePlan(raw: unknown, logger: Logger): Plan | undefined {
  if (!isRecord(raw)) return undefined;
  const planId = str(raw['planId']);
  if (!planId) return undefined;
  if (raw['type'] === 'items') return { planId, type: 'items', entries: entries(raw['entries']) };
  if (raw['type'] === 'markdown')
    return { planId, type: 'markdown', content: str(raw['content']) ?? '', path: str(raw['path']) };
  logger.info(`Unknown plan type "${String(raw['type'])}" (${planId}) kept raw`);
  return { planId, type: String(raw['type']), raw };
}

export function legacyPlan(raw: Raw): Plan {
  return { planId: LEGACY_PLAN_ID, type: 'items', entries: entries(raw['entries']) };
}

export function normalizeLocations(raw: unknown): ToolCallLocation[] | null | undefined {
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(isRecord)
    .filter((l) => typeof l['path'] === 'string')
    .map((l) => ({
      path: l['path'] as string,
      ...(typeof l['line'] === 'number' ? { line: l['line'] } : {}),
    }));
}

export function normalizeCommands(raw: unknown): AvailableCommand[] {
  return Array.isArray(raw)
    ? raw.filter(isRecord).map((c) => {
        const input = isRecord(c['input']) ? c['input'] : undefined;
        return {
          name: str(c['name']) ?? '',
          description: str(c['description']),
          inputHint: str(input?.['hint']),
        };
      })
    : [];
}

export function normalizeState(raw: unknown): ReportedState | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw['state'] !== 'string') return undefined;
  return {
    state: raw['state'],
    ...(typeof raw['stopReason'] === 'string' ? { stopReason: raw['stopReason'] } : {}),
    ...(raw['error'] !== undefined && raw['error'] !== null ? { error: raw['error'] } : {}),
  };
}

/** `capabilities.cancel` support marker: present object = allowed; omitted/null capabilities or cancel = not allowed. */
export function cancelAllowed(capabilities: unknown): boolean | null | undefined {
  if (capabilities === undefined) return undefined;
  if (capabilities === null) return null;
  return isRecord(capabilities) && isRecord(capabilities['cancel']);
}

/**
 * Runs an adapter on one update and never throws: a failing mapping becomes an `Unknown` event (raw payload kept).
 */
export function safeAdapt(
  update: Raw,
  logger: Logger,
  adapt: (u: Raw) => InternalEvent[] | undefined,
): InternalEvent[] {
  const variant = String(update['sessionUpdate']);
  try {
    const events = adapt(update);
    if (events) return events;
    logger.info(`Unknown session/update variant "${variant}" kept raw`);
  } catch (err) {
    logger.warn(
      `Could not map session/update "${variant}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return [{ type: 'Unknown', variant, raw: update }];
}
