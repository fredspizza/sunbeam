/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** Validation of messages from the chat webview (pure; the webview is untrusted input). */
import {
  type RenderedComposer,
  type RenderedImages,
  type RenderedFileCard,
  type RenderedItem,
  type RenderedMarkdown,
  type RenderedScroll,
  type RenderedSuggestions,
  type RenderedTheme,
  type RenderedToolGroup,
  type RenderedUsage,
  type RenderedButton,
  type FileCardAction,
  type RenderedHeaderToggle,
  type RenderedTooltip,
  type WebviewMessage,
} from './webview/protocol';
import {
  isPromptFormat,
  type PromptWebviewMessage,
  type RenderedPromptEditor,
} from './webview/promptEditorProtocol';

const FILE_CARD_ACTIONS: ReadonlySet<FileCardAction> = new Set<FileCardAction>([
  'preview',
  'open',
  'openSide',
  'openDefault',
  'saveAs',
  'revealExplorer',
  'revealOs',
  'copyPath',
]);

/** Fix Selected (#164): more indices than any review has findings is not a real request. */
const MAX_FINDING_INDICES = 1000;

export function isString(v: unknown): v is string {
  return typeof v === 'string';
}

/** A finding fingerprint as the host renders it (#164): short, so a forged one cannot be large. */
function isFingerprint(v: unknown): v is string {
  return isString(v) && v.length > 0 && v.length <= 64;
}

/** Checks a webview message's shape (the webview is untrusted input). */
export function parseWebviewMessage(raw: unknown): WebviewMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'ready':
    case 'cancel':
    case 'cycleMode':
    case 'mentionFile':
    case 'dictate':
    case 'review':
    case 'reviewCommittee':
    case 'openInfo':
    case 'openLog':
    case 'toggleToolCalls':
    case 'toggleWalkthroughs':
    case 'togglePlans':
    case 'openParent':
    case 'reconnect':
    case 'newSessionHere':
    case 'archive':
      return { type: m['type'] };
    case 'send':
      return isString(m['text']) &&
        Array.isArray(m['attachmentIds']) &&
        m['attachmentIds'].every(isString)
        ? {
            type: 'send',
            text: m['text'],
            attachmentIds: m['attachmentIds'],
            ...(m['steer'] === true ? { steer: true } : {}),
          }
        : undefined;
    case 'usePrompt':
      return isString(m['id']) &&
        typeof m['send'] === 'boolean' &&
        Array.isArray(m['attachmentIds']) &&
        m['attachmentIds'].every(isString)
        ? {
            type: 'usePrompt',
            id: m['id'],
            send: m['send'],
            attachmentIds: m['attachmentIds'],
          }
        : undefined;
    case 'applySetting':
    case 'editPrompt':
      return isString(m['text']) ? { type: m['type'], text: m['text'] } : undefined;
    case 'resetSession':
      return isString(m['draft']) ? { type: 'resetSession', draft: m['draft'] } : undefined;
    case 'draft':
      if (!isString(m['text'])) return undefined;
      return {
        type: 'draft',
        text: m['text'],
        ...(isString(m['restoreId']) ? { restoreId: m['restoreId'] } : {}),
      };
    case 'removeAttachment':
    case 'editQueued':
    case 'removeQueued':
      return isString(m['id']) ? { type: m['type'], id: m['id'] } : undefined;
    case 'openLocation':
    case 'openDiff':
    case 'openShellChange':
    case 'openTitlePath':
      return isString(m['toolCallId']) &&
        typeof m['index'] === 'number' &&
        Number.isInteger(m['index'])
        ? { type: m['type'], toolCallId: m['toolCallId'], index: m['index'] }
        : undefined;
    case 'fixFinding':
      return isString(m['itemId']) &&
        typeof m['index'] === 'number' &&
        Number.isInteger(m['index']) &&
        isFingerprint(m['key'])
        ? { type: 'fixFinding', itemId: m['itemId'], index: m['index'], key: m['key'] }
        : undefined;
    case 'openFinding':
    case 'openTurnFile':
      return isString(m['itemId']) && typeof m['index'] === 'number' && Number.isInteger(m['index'])
        ? { type: m['type'], itemId: m['itemId'], index: m['index'] }
        : undefined;
    case 'fixFindings': {
      const { itemId, indices, keys } = m;
      if (
        !isString(itemId) ||
        !Array.isArray(keys) ||
        keys.length === 0 ||
        keys.length > MAX_FINDING_INDICES ||
        !keys.every(isFingerprint)
      )
        return undefined;
      if (indices === undefined) return { type: 'fixFindings', itemId, keys };
      return Array.isArray(indices) &&
        indices.length === keys.length &&
        indices.every((i) => typeof i === 'number' && Number.isInteger(i) && i >= 0)
        ? { type: 'fixFindings', itemId, indices: indices as number[], keys }
        : undefined;
    }
    case 'openTemporary':
    case 'cancelTemporary':
      return isString(m['itemId']) ? { type: m['type'], itemId: m['itemId'] } : undefined;
    case 'changeSetting':
      return isString(m['optionId'])
        ? { type: 'changeSetting', optionId: m['optionId'] }
        : undefined;
    case 'openChat':
      return isString(m['sessionId']) ? { type: 'openChat', sessionId: m['sessionId'] } : undefined;
    case 'answerPermission':
      return isString(m['key']) && isString(m['optionId'])
        ? { type: 'answerPermission', key: m['key'], optionId: m['optionId'] }
        : undefined;
    case 'answerElicitation': {
      const action = m['action'];
      if (
        !isString(m['key']) ||
        (action !== 'accept' && action !== 'decline' && action !== 'cancel')
      )
        return undefined;
      const content = m['content'];
      if (content === undefined) return { type: 'answerElicitation', key: m['key'], action };
      if (typeof content !== 'object' || content === null || Array.isArray(content))
        return undefined;
      const clean: Record<string, string | number | boolean | string[]> = {};
      for (const [k, v] of Object.entries(content as Record<string, unknown>)) {
        if (isString(v) || typeof v === 'number' || typeof v === 'boolean') clean[k] = v;
        else if (Array.isArray(v) && v.every(isString)) clean[k] = v;
        else return undefined;
      }
      return { type: 'answerElicitation', key: m['key'], action, content: clean };
    }
    case 'openElicitationUrl':
      return isString(m['key']) ? { type: 'openElicitationUrl', key: m['key'] } : undefined;
    case 'copy':
      return isString(m['text']) ? { type: 'copy', text: m['text'] } : undefined;
    case 'attachImage':
      return isString(m['name']) && isString(m['mimeType']) && isString(m['data'])
        ? {
            type: 'attachImage',
            name: m['name'],
            mimeType: m['mimeType'],
            data: m['data'],
            ...(isString(m['uri']) ? { uri: m['uri'] } : {}),
          }
        : undefined;
    case 'dropUris':
      return Array.isArray(m['uris'])
        ? { type: 'dropUris', uris: m['uris'].filter(isString) }
        : undefined;
    case 'fileAction':
      return isString(m['itemId']) &&
        typeof m['index'] === 'number' &&
        Number.isInteger(m['index']) &&
        isString(m['ref']) &&
        isString(m['action']) &&
        FILE_CARD_ACTIONS.has(m['action'] as FileCardAction)
        ? {
            type: 'fileAction',
            itemId: m['itemId'],
            index: m['index'],
            ref: m['ref'],
            action: m['action'] as FileCardAction,
          }
        : undefined;
    case 'openImage':
      return isString(m['mimeType']) && isString(m['data'])
        ? { type: 'openImage', mimeType: m['mimeType'], data: m['data'] }
        : undefined;
    case 'openLink':
      return isString(m['href']) ? { type: 'openLink', href: m['href'] } : undefined;
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered':
      // Test mode only; the shape is trusted no further than "an object" (it is only recorded).
      return Array.isArray(m['items'])
        ? {
            type: 'rendered',
            items: m['items'] as RenderedItem[],
            title: String(m['title']),
            composerVisible: m['composerVisible'] === true,
            composerEnabled: m['composerEnabled'] === true,
            queued: Array.isArray(m['queued']) ? m['queued'].map(String) : [],
            promptSuggestion:
              typeof m['promptSuggestion'] === 'string' ? m['promptSuggestion'] : '',
            banner: String(m['banner']),
            scroll: parseScroll(m['scroll']),
            settings: Array.isArray(m['settings']) ? m['settings'].map(String) : [],
            // Test mode only, recorded as is (like `items`).
            usage:
              typeof m['usage'] === 'object' && m['usage'] !== null
                ? (m['usage'] as RenderedUsage)
                : undefined,
            theme: parseTheme(m['theme']),
            toolGroups: Array.isArray(m['toolGroups'])
              ? (m['toolGroups'] as RenderedToolGroup[])
              : [],
            toolToggle: parseHeaderToggle(m['toolToggle']),
            walkthroughToggle: parseHeaderToggle(m['walkthroughToggle']),
            planToggle: parseHeaderToggle(m['planToggle']),
            tooltip: parseTooltip(m['tooltip']),
            // Test mode only, recorded as is (like `items`).
            buttons: Array.isArray(m['buttons']) ? (m['buttons'] as RenderedButton[]) : [],
            // Test mode only, recorded as is (like `items`).
            composer:
              typeof m['composer'] === 'object' && m['composer'] !== null
                ? (m['composer'] as RenderedComposer)
                : undefined,
            suggestions: parseSuggestions(m['suggestions']),
            input: typeof m['input'] === 'string' ? m['input'] : '',
            inputFocused: m['inputFocused'] === true,
            inputCaret: typeof m['inputCaret'] === 'number' ? m['inputCaret'] : 0,
            inputHint: typeof m['inputHint'] === 'string' ? m['inputHint'] : '',
            attachments: Array.isArray(m['attachments']) ? m['attachments'].filter(isString) : [],
            composerNotice: isString(m['composerNotice']) ? m['composerNotice'] : '',
            // Test mode only, recorded as is (like `items`).
            images:
              typeof m['images'] === 'object' && m['images'] !== null
                ? (m['images'] as RenderedImages)
                : undefined,
            // Test mode only, recorded as is (like `items`).
            fileCards: Array.isArray(m['fileCards'])
              ? (m['fileCards'] as RenderedFileCard[])
              : undefined,
            untitledButtons: Array.isArray(m['untitledButtons'])
              ? m['untitledButtons'].map(String)
              : [],
            findingState: Array.isArray(m['findingState']) ? m['findingState'].map(String) : [],
            // Test mode only, recorded as is (like `items`).
            markdown:
              typeof m['markdown'] === 'object' && m['markdown'] !== null
                ? (m['markdown'] as RenderedMarkdown)
                : undefined,
          }
        : undefined;
    default:
      return undefined;
  }
}

function parseHeaderToggle(raw: unknown): RenderedHeaderToggle | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const t = raw as Record<string, unknown>;
  return {
    pressed: t['pressed'] === true,
    title: typeof t['title'] === 'string' ? t['title'] : '',
    icon: typeof t['icon'] === 'string' ? t['icon'] : '',
  };
}

function parseTooltip(raw: unknown): RenderedTooltip | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const t = raw as Record<string, unknown>;
  return {
    text: typeof t['text'] === 'string' ? t['text'] : '',
    anchor: typeof t['anchor'] === 'string' ? t['anchor'] : '',
    inView: t['inView'] === true,
    below: t['below'] === true,
  };
}

function parseTheme(raw: unknown): RenderedTheme {
  const t = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return { background: text(t['background']), panelBorder: text(t['panelBorder']) };
}

function parseSuggestions(raw: unknown): RenderedSuggestions | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const s = raw as Record<string, unknown>;
  const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    kind:
      s['kind'] === 'argument' || s['kind'] === 'history' || s['kind'] === 'prompt'
        ? s['kind']
        : 'command',
    empty: typeof s['empty'] === 'string' ? s['empty'] : '',
    lines: Array.isArray(s['lines']) ? s['lines'].map(Number) : [],
    detailsShown: s['detailsShown'] === true,
    items: strings(s['items']),
    highlighted: strings(s['highlighted']),
    selected: typeof s['selected'] === 'number' ? s['selected'] : -1,
    details: typeof s['details'] === 'string' ? s['details'] : '',
    stacked: s['stacked'] === true,
  };
}

function parseScroll(raw: unknown): RenderedScroll {
  const s = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const hl =
    typeof s['highlighted'] === 'object' && s['highlighted'] !== null
      ? (s['highlighted'] as Record<string, unknown>)
      : undefined;
  return {
    pinned: s['pinned'] === true,
    atBottom: s['atBottom'] === true,
    overflows: s['overflows'] === true,
    scrollTop: typeof s['scrollTop'] === 'number' ? s['scrollTop'] : 0,
    ...(hl && typeof hl['id'] === 'string'
      ? { highlighted: { id: hl['id'], inView: hl['inView'] === true } }
      : {}),
  };
}

/** Checks a message from the prompt editor panel (#97; untrusted input). */
export function parsePromptMessage(raw: unknown): PromptWebviewMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const m = raw as Record<string, unknown>;
  switch (m['type']) {
    case 'ready':
    case 'cancel':
    case 'dictate':
    case 'cancelImprove':
      return { type: m['type'] };
    case 'send':
      return isString(m['text'])
        ? { type: 'send', text: m['text'], ...(m['steer'] === true ? { steer: true } : {}) }
        : undefined;
    case 'improve':
      return isString(m['text'])
        ? { type: 'improve', text: m['text'], ...(m['runWith'] === true ? { runWith: true } : {}) }
        : undefined;
    case 'setFormat':
      return isPromptFormat(m['format']) ? { type: 'setFormat', format: m['format'] } : undefined;
    case 'draft':
      return isString(m['text']) && isPromptFormat(m['format'])
        ? { type: 'draft', text: m['text'], format: m['format'] }
        : undefined;
    case 'testAck':
      return typeof m['seq'] === 'number' ? { type: 'testAck', seq: m['seq'] } : undefined;
    case 'rendered':
      // Test mode only; recorded as is.
      return isString(m['text'])
        ? { ...(m as unknown as RenderedPromptEditor), type: 'rendered' }
        : undefined;
    default:
      return undefined;
  }
}
