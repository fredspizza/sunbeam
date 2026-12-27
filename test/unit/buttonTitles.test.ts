/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

interface MenuItem {
  command?: string;
  submenu?: string;
  when?: string;
  group?: string;
}
interface Pkg {
  contributes: {
    commands: { command: string; title: string; icon?: string }[];
    submenus: { id: string; label: string }[];
    menus: Record<string, MenuItem[]>;
  };
}

const VIEWS = ['sunbeam.sessions', 'sunbeam.info'];

suite('tree view button tooltips (#108)', () => {
  const root = path.resolve(__dirname, '../../..');
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Pkg;
  const { commands, submenus, menus } = pkg.contributes;
  const inView = (i: MenuItem) => VIEWS.some((v) => i.when?.includes(`view == ${v}`) === true);
  // Toolbar buttons (`navigation`) and inline row buttons show their command title as the tooltip.
  const buttons = [
    ...(menus['view/title'] ?? []).filter((i) => i.group?.startsWith('navigation') === true),
    ...(menus['view/item/context'] ?? []).filter((i) => i.group?.startsWith('inline') === true),
  ].filter(inView);

  test('there are buttons to check', () => {
    assert.ok(buttons.length > 10, `${buttons.length} buttons`);
  });

  test('every button has an icon and a title that names its action and object', () => {
    for (const b of buttons) {
      if (b.submenu) {
        const label = submenus.find((s) => s.id === b.submenu)?.label ?? '';
        assert.notEqual(label.trim(), '', `submenu ${b.submenu} has a label`);
        continue;
      }
      const c = commands.find((x) => x.command === b.command);
      assert.ok(c, `command ${b.command ?? '?'} is contributed`);
      assert.ok(c.icon, `${c.command} has an icon`);
      // A single word ("Back", "Reconnect") does not say what it acts on once out of a menu.
      assert.ok(c.title.trim().split(/\s+/).length >= 2, `${c.command}: "${c.title}" is too vague`);
    }
  });
});
