/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/**
 * #159: the MCP Servers section of Manage Presets and New Session: Default (the default set as it is when the session
 * starts) or a Custom list of user, workspace and managed servers, with Reset. Choosing Custom starts from the default
 * set as it is now. Runs in the browser sandbox.
 */
import { type McpChoiceView, type McpValue } from '../../views/newSession/webview/protocol';
import { h } from './dom';

const SCOPE_LABEL: Record<McpChoiceView['scope'], string> = {
  user: 'User',
  workspace: 'Workspace',
  managed: 'Managed',
};

export interface McpPicker {
  root: HTMLElement;
  read(): McpValue;
  /** Shows `value` with `choices` (a newer list from the host); fires no change. */
  set(value: McpValue, choices?: readonly McpChoiceView[]): void;
  /** Chooses `value` as the user would (fires the change); test mode. */
  choose(value: McpValue): void;
  /** Presses Reset; test mode. */
  reset(): void;
  setDisabled(disabled: boolean): void;
}

export interface McpPickerOptions {
  /** Names radio groups apart when several pickers exist. */
  name: string;
  choices: readonly McpChoiceView[];
  value: McpValue;
  /** What Reset restores (Manage Presets: the default set now; New Session: the preset's value). */
  resetTo(): McpValue;
  /** Tooltip of Reset. */
  resetTitle: string;
  onChange(value: McpValue): void;
  disabled?: boolean | undefined;
  /**
   * Reset only while Custom is chosen (Manage Presets: Reset restores the default set as a Custom list, so pressing
   * it on a Default preset would turn it into Custom; review finding on #159).
   */
  resetOnlyCustom?: boolean | undefined;
  /** Opens Manage MCP Servers (#159 PR B): a link next to Reset. */
  manage?: (() => void) | undefined;
}

/** The Manage MCP Servers… button, when the panel can open it. */
function manageButton(manage: (() => void) | undefined): HTMLElement | null {
  if (!manage) return null;
  const b = h(
    'button',
    {
      type: 'button',
      class: 'button secondary',
      'data-action': 'mcp-manage',
      title: 'Add, edit or remove MCP servers, and choose the default set',
    },
    'Manage MCP Servers…',
  );
  b.addEventListener('click', manage);
  return b;
}

export function defaultNames(choices: readonly McpChoiceView[]): string[] {
  return choices.filter((c) => c.inDefault).map((c) => c.name);
}

export function mcpPicker(o: McpPickerOptions): McpPicker {
  let choices = [...o.choices];
  let value: McpValue = o.value === null ? null : [...o.value];
  let disabled = o.disabled ?? false;
  const radio = (mode: 'default' | 'custom', title: string, hint: HTMLElement) => {
    const input = h('input', {
      type: 'radio',
      name: `${o.name}-mcp-mode`,
      value: mode,
      'data-mcp-mode': mode,
      'aria-label': title,
    });
    input.addEventListener('change', () => {
      if (!input.checked) return;
      value = mode === 'default' ? null : defaultNames(choices);
      render();
      o.onChange(value);
    });
    return {
      input,
      row: h(
        'label',
        { class: 'option' },
        input,
        h('span', {}, h('span', { class: 'option-title' }, title), hint),
      ),
    };
  };
  const defaultHint = h('span', { class: 'hint' });
  const def = radio('default', 'Default', defaultHint);
  const custom = radio(
    'custom',
    'Custom',
    h('span', { class: 'hint' }, 'Only the servers checked below.'),
  );
  const list = h('div', { class: 'mcp-list', role: 'group', 'aria-label': 'MCP servers' });
  const reset = h(
    'button',
    {
      type: 'button',
      class: 'button secondary',
      'data-action': 'mcp-reset',
      title: o.resetTitle,
    },
    'Reset',
  );
  reset.addEventListener('click', () => {
    const next = o.resetTo();
    value = next === null ? null : [...next];
    render();
    o.onChange(value);
  });
  const extra = h(
    'div',
    { class: 'hint' },
    "A session folder's .mcp.json servers and the harness's own MCP servers are added either way.",
  );
  const root = h(
    'div',
    { class: 'mcp-picker', 'data-mcp-picker': o.name },
    def.row,
    custom.row,
    list,
    h('div', { class: 'mcp-actions' }, reset, manageButton(o.manage)),
    extra,
  );

  function row(name: string, choice: McpChoiceView | undefined, checked: boolean): HTMLElement {
    const box = h('input', { type: 'checkbox', 'data-mcp-server': name, 'aria-label': name });
    box.checked = checked;
    box.disabled = disabled;
    boxes.set(name, box);
    box.addEventListener('change', () => {
      const names = new Set(value ?? []);
      if (box.checked) names.add(name);
      else names.delete(name);
      // In the order the list shows them; names no server has stay at the end.
      const shown = choices.map((c) => c.name);
      value = [
        ...shown.filter((n) => names.has(n)),
        ...[...names].filter((n) => !shown.includes(n)),
      ];
      o.onChange(value);
    });
    return h(
      'label',
      { class: 'option mcp-server' },
      box,
      h(
        'span',
        {},
        h('span', { class: 'option-title' }, name),
        h(
          'span',
          { class: 'hint' },
          choice
            ? [
                SCOPE_LABEL[choice.scope],
                choice.transport,
                choice.inDefault ? '' : 'not in the default set',
              ]
                .filter(Boolean)
                .join(' · ')
            : 'Not configured: skipped when a session starts',
        ),
      ),
    );
  }

  /** The rows shown and what they were built from; rebuilt only when that changes, so focus stays (#159 review). */
  let rowsKey: string | undefined;
  let boxes = new Map<string, HTMLInputElement>();

  function render(): void {
    const names = defaultNames(choices);
    defaultHint.textContent = names.length
      ? `The default set when the session starts (now: ${names.join(', ')}).`
      : 'The default set when the session starts (now empty).';
    def.input.checked = value === null;
    custom.input.checked = value !== null;
    def.input.disabled = custom.input.disabled = disabled;
    reset.disabled = disabled || (value === null && !!o.resetOnlyCustom);
    list.hidden = value === null;
    if (value === null) {
      list.replaceChildren();
      rowsKey = undefined;
      boxes = new Map();
      return;
    }
    const chosen = new Set(value);
    const missing = value.filter((n) => !choices.some((c) => c.name === n));
    const key = JSON.stringify([choices, missing]);
    if (key === rowsKey) {
      for (const [name, box] of boxes) {
        box.checked = chosen.has(name);
        box.disabled = disabled;
      }
      return;
    }
    rowsKey = key;
    boxes = new Map();
    const rows = [
      ...choices.map((c) => row(c.name, c, chosen.has(c.name))),
      ...missing.map((n) => row(n, undefined, true)),
    ];
    list.replaceChildren(
      ...rows,
      ...(rows.length ? [] : [h('div', { class: 'hint' }, 'No MCP servers are configured.')]),
    );
  }

  render();
  return {
    root,
    read: () => (value === null ? null : [...value]),
    set: (next, nextChoices) => {
      if (nextChoices) choices = [...nextChoices];
      value = next === null ? null : [...next];
      render();
    },
    choose: (next) => {
      value = next === null ? null : [...next];
      render();
      o.onChange(value);
    },
    reset: () => {
      reset.click();
    },
    setDisabled: (d) => {
      disabled = d;
      render();
    },
  };
}
