/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { errorMessage, type Logger } from '../util/logger';

/**
 * Voice dictation for the composer and the prompt editor (#89, #128). Webviews get no microphone (VS Code's
 * permissions policy) and VS Code's speech engine is not exposed to extensions, so the operating system's own
 * dictation does the work: it types into the focused text field, here the draft's input, which the webview focuses
 * before it asks for this. The mic button only starts it: macOS Dictation (Edit → Start Dictation, through System
 * Events, which needs VS Code to be allowed under Accessibility) or Windows voice typing (Win+H). Sunbeam never sees
 * audio. Linux has no built-in dictation.
 */

/** Why the OS dictation could not be started. */
export type DictationFailure =
  /** macOS: VS Code may not control System Events or use accessibility features. */
  | 'permission'
  /** macOS: no Start Dictation menu item (Dictation off, or a macOS language other than English). */
  | 'noMenuItem'
  /** macOS: another app came to the front before the script ran (e.g. during the consent prompt, #130). */
  | 'notFrontmost'
  /** Linux and others: no built-in dictation. */
  | 'unsupported'
  | 'failed';

/** Starts the OS dictation; resolves with the failure, if any (replaced in tests). */
export type DictationStarter = () => Promise<DictationFailure | undefined>;

/**
 * Clicks VS Code's Start Dictation menu item (AppKit adds it to the Edit menu), whatever the shortcut the user has
 * set. Its argument is VS Code's process id: the script acts only on that process and only while it is frontmost, so a
 * late answer to the consent prompt cannot start dictation in another app (#130). The macOS item is named in the
 * system language; only English is matched.
 */
const MAC_SCRIPT = `
on run argv
  set appPid to (item 1 of argv) as integer
  tell application "System Events"
    set matches to (application processes whose unix id is appPid)
    if (count of matches) is 0 then return "noApp"
    set appProc to item 1 of matches
    if not (frontmost of appProc) then return "notFrontmost"
    tell appProc
      repeat with m in menu bar items of menu bar 1
        try
          set found to (menu items of menu 1 of m whose name starts with "Start Dictation")
          if (count of found) > 0 then
            click item 1 of found
            return "started"
          end if
        end try
      end repeat
    end tell
  end tell
  return "noMenuItem"
end run
`;

/** Presses Win+H (voice typing) for the focused window; PowerShell runs without a window of its own. */
const WINDOWS_SCRIPT = `
$sig = '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);'
$k = Add-Type -MemberDefinition $sig -Name Keys -Namespace SunbeamDictation -PassThru
$k::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 0, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 2, [UIntPtr]::Zero)
$k::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
`;

/** How a run of the starter's tool ended; `timedOut` when it was killed for running too long. */
interface RunResult {
  stdout: string;
  error?: string;
  timedOut?: boolean;
}

/**
 * The first `osascript` run blocks while macOS asks whether VS Code may control System Events; the generous macOS
 * timeout leaves time to answer (#130). Windows has no such prompt.
 */
const MAC_TIMEOUT_MS = 60_000;
const WINDOWS_TIMEOUT_MS = 15_000;

/** Absolute tool paths, so a PATH entry cannot stand in for them (#130). */
const OSASCRIPT = '/usr/bin/osascript';
export function windowsPowerShell(systemRoot = process.env['SystemRoot']): string {
  return path.win32.join(
    systemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function run(command: string, args: string[], timeout: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ stdout });
        return;
      }
      // execFile kills the child on timeout; nothing else here kills it.
      const timedOut = err.killed === true;
      resolve({ stdout, error: `${errorMessage(err)} ${stderr}`.trim(), timedOut });
    });
  });
}

/**
 * macOS errors for "not allowed": assistive access (-1719, -25211) and Apple Events to System Events (-1743). A
 * timeout most likely means the consent prompt went unanswered, so it counts as `permission` too (#130).
 */
export function macFailure(result: RunResult): DictationFailure | undefined {
  if (result.timedOut) return 'permission';
  if (result.error)
    return /-1719|-25211|-1743|assistive access|not allowed|not authorized/i.test(result.error)
      ? 'permission'
      : 'failed';
  switch (result.stdout.trim()) {
    case 'started':
      return undefined;
    case 'notFrontmost':
      return 'notFrontmost';
    // VS Code's process id is not an app process System Events knows: nothing to click safely.
    case 'noApp':
      return 'failed';
    default:
      return 'noMenuItem';
  }
}

/** The real starter for this machine's operating system. */
export function osStarter(log: Logger): DictationStarter {
  return async () => {
    if (process.platform === 'darwin') {
      // The extension host is a child of VS Code's main process, which owns the menu bar.
      const result = await run(OSASCRIPT, ['-e', MAC_SCRIPT, String(process.ppid)], MAC_TIMEOUT_MS);
      if (result.error) log.warn(`Start Dictation failed: ${result.error}`);
      else if (result.stdout.trim() === 'noApp')
        log.warn(`Start Dictation: process ${process.ppid} is not an app System Events knows`);
      return macFailure(result);
    }
    if (process.platform === 'win32') {
      const result = await run(
        windowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
        WINDOWS_TIMEOUT_MS,
      );
      if (!result.error) return undefined;
      log.warn(`Starting voice typing failed: ${result.error}`);
      return 'failed';
    }
    return 'unsupported';
  };
}

const MAC_ACCESSIBILITY =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MAC_KEYBOARD = 'x-apple.systempreferences:com.apple.Keyboard-Settings.extension';

/** What to tell the user when the dictation could not be started, and the button that helps. */
export function failureMessage(
  failure: DictationFailure,
  platform: NodeJS.Platform = process.platform,
): { text: string; action?: { label: string; url: string } } {
  const manual =
    'Meanwhile, click into the prompt and press your Dictation shortcut (System Settings → Keyboard → ' +
    'Dictation), or use Edit → Start Dictation.';
  switch (failure) {
    case 'permission':
      return {
        text:
          'To start dictation from the mic button, allow Visual Studio Code under System Settings → Privacy & ' +
          `Security → Accessibility (and Automation → System Events if asked). ${manual}`,
        action: { label: 'Open Accessibility Settings', url: MAC_ACCESSIBILITY },
      };
    case 'noMenuItem':
      return {
        text:
          'Could not find Start Dictation. Turn on Dictation in System Settings → Keyboard; then press its ' +
          'shortcut in the prompt (on a macOS language other than English the mic button cannot start it).',
        action: { label: 'Open Keyboard Settings', url: MAC_KEYBOARD },
      };
    case 'notFrontmost':
      return {
        text:
          'Dictation was not started because another app came to the front. Return to VS Code and click the mic ' +
          'again.',
      };
    case 'unsupported':
      return {
        text:
          'Your operating system has no built-in dictation. A dictation tool that types into the focused field ' +
          'works in the prompt.',
      };
    case 'failed':
      return platform === 'win32'
        ? { text: 'Could not start voice typing. Click into the prompt and press Win+H.' }
        : { text: `Could not start dictation. ${manual}` };
  }
}
