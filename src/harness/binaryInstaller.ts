/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { type FetchLike } from './registryCache';
import { type BinaryInstall, type LaunchSpec } from './types';

const execFileAsync = promisify(execFile);

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Directory name safe for any file system. */
function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** Resolves `cmd` inside `root`, refusing paths that escape it. */
export function resolveInside(root: string, cmd: string): string {
  const resolved = path.resolve(root, cmd);
  const rel = path.relative(root, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Registry command "${cmd}" points outside its install directory`);
  }
  return resolved;
}

async function extract(archive: string, dest: string): Promise<void> {
  const isZip = archive.toLowerCase().endsWith('.zip');
  if (isZip && process.platform === 'linux') {
    await execFileAsync('unzip', ['-o', '-q', archive, '-d', dest]);
  } else {
    // bsdtar (macOS, Windows 10+) handles both .zip and .tar.gz; GNU tar handles .tar.gz.
    await execFileAsync('tar', ['-xf', archive, '-C', dest]);
  }
}

/**
 * Downloads, verifies (sha256) and extracts a registry `binary` distribution into
 * `<storageDir>/agents/<agentId>/<version>/`, once. Returns the launch spec of the installed command.
 */
export async function ensureBinaryInstalled(
  storageDir: string,
  agentId: string,
  version: string | undefined,
  install: BinaryInstall,
  fetchFn: FetchLike = fetch,
): Promise<LaunchSpec> {
  const dir = path.join(
    storageDir,
    'agents',
    safeSegment(agentId),
    safeSegment(version ?? 'latest'),
  );
  const marker = path.join(dir, '.installed');
  const command = resolveInside(dir, install.cmd);
  const spec: LaunchSpec = {
    command,
    args: install.args,
    env: install.env,
    cwdPolicy: install.cwdPolicy ?? 'session',
  };
  try {
    await fs.access(marker);
    return spec;
  } catch {
    // not installed yet
  }

  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const res = await fetchFn(install.archiveUrl);
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}): ${install.archiveUrl}`);
  const data = new Uint8Array(await res.arrayBuffer());
  if (install.sha256 && sha256Hex(data).toLowerCase() !== install.sha256.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${install.archiveUrl}`);
  }
  const fileName = safeSegment(path.basename(new URL(install.archiveUrl).pathname)) || 'archive';
  const archive = path.join(dir, fileName);
  await fs.writeFile(archive, data);
  await extract(archive, dir);
  await fs.rm(archive, { force: true });
  if (process.platform !== 'win32') await fs.chmod(command, 0o755);
  await fs.writeFile(marker, new Date().toISOString(), 'utf8');
  return spec;
}
