/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import { failureMessage, macFailure, windowsPowerShell } from '../../src/chat/osDictation';

suite('OS dictation (#128)', () => {
  test('macOS: a clicked Start Dictation item is a start; anything else is explained', () => {
    assert.equal(macFailure({ stdout: 'started\n' }), undefined);
    assert.equal(macFailure({ stdout: 'noMenuItem\n' }), 'noMenuItem');
    // Accessibility not granted, and Automation of System Events refused.
    assert.equal(
      macFailure({ stdout: '', error: 'osascript is not allowed assistive access. (-1719)' }),
      'permission',
    );
    assert.equal(macFailure({ stdout: '', error: 'execution error (-25211)' }), 'permission');
    assert.equal(
      macFailure({
        stdout: '',
        error: 'Not authorized to send Apple events to System Events. (-1743)',
      }),
      'permission',
    );
    assert.equal(macFailure({ stdout: '', error: 'spawn osascript ENOENT' }), 'failed');
  });

  test('macOS: a timeout (the first-run consent prompt unanswered) is a permission failure (#130)', () => {
    assert.equal(
      macFailure({ stdout: '', error: 'Command failed: /usr/bin/osascript', timedOut: true }),
      'permission',
    );
    assert.equal(
      macFailure({ stdout: '', error: 'Command failed: /usr/bin/osascript', timedOut: false }),
      'failed',
    );
  });

  test('macOS: the script acts only on VS Code, and only while it is in front (#130 review)', () => {
    assert.equal(macFailure({ stdout: 'notFrontmost\n' }), 'notFrontmost');
    // VS Code's process id is not an app process: nothing was clicked, the manual steps are shown.
    assert.equal(macFailure({ stdout: 'noApp\n' }), 'failed');
    const notFront = failureMessage('notFrontmost', 'darwin');
    assert.match(notFront.text, /another app came to the front/);
    assert.match(notFront.text, /click the mic again/);
    assert.equal(notFront.action, undefined);
  });

  test('Windows PowerShell is found under SystemRoot, not through PATH (#130)', () => {
    assert.equal(
      windowsPowerShell('D:\\Win'),
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    assert.equal(
      windowsPowerShell(''),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  });

  test('every failure says how to dictate by hand; macOS ones open the right settings', () => {
    const permission = failureMessage('permission', 'darwin');
    assert.match(permission.text, /Accessibility/);
    assert.match(permission.text, /Dictation shortcut/);
    assert.ok(permission.action);
    assert.equal(permission.action.label, 'Open Accessibility Settings');
    assert.match(permission.action.url, /^x-apple\.systempreferences:.*Privacy_Accessibility$/);

    const noItem = failureMessage('noMenuItem', 'darwin');
    assert.match(noItem.text, /Turn on Dictation/);
    assert.equal(noItem.action?.label, 'Open Keyboard Settings');

    assert.match(failureMessage('unsupported', 'linux').text, /no built-in dictation/);
    assert.equal(failureMessage('unsupported', 'linux').action, undefined);
    assert.match(failureMessage('failed', 'win32').text, /Win\+H/);
    assert.match(failureMessage('failed', 'darwin').text, /Edit → Start Dictation/);
  });

  test('the macOS shortcut hint points at the user’s own setting, not one Mac’s default (#130)', () => {
    for (const failure of ['permission', 'failed'] as const) {
      const { text } = failureMessage(failure, 'darwin');
      assert.match(text, /your Dictation shortcut \(System Settings → Keyboard → Dictation\)/);
      assert.match(text, /Edit → Start Dictation/);
      assert.doesNotMatch(text, /Fn|🌐/);
    }
  });
});
