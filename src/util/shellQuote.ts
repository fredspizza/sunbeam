/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

/** One argument, POSIX shell-quoted when it holds anything but safe characters. */
export function quoteArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

/**
 * A command and its arguments as one display line (#115). Without arguments the command is a whole command line, run
 * through the shell, so it stays as given; with arguments it is one executable, quoted like them.
 */
export function commandLine(command: string, args: readonly string[] = []): string {
  return args.length ? [command, ...args].map(quoteArg).join(' ') : command;
}
