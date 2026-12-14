import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { leftoverFiles, removeProbeLeftovers } from '../../src/harness/probeLeftovers';

suite('Harness probe leftovers (#213)', () => {
  const pattern = '.gemini/antigravity-cli/conversations/{sessionId}.db';

  test('a pattern names exactly the probe session file; ids that are not plain name nothing', () => {
    assert.deepEqual(leftoverFiles([pattern], '39caf623-7fc2-4353-8970-0968760fce50', '/home/u'), [
      path.join(
        '/home/u',
        '.gemini/antigravity-cli/conversations/39caf623-7fc2-4353-8970-0968760fce50.db',
      ),
    ]);
    for (const id of ['', '../x', 'a/b', 'a\\b', '.hidden', '*', 'a b', '..'])
      assert.deepEqual(leftoverFiles([pattern], id, '/home/u'), [], JSON.stringify(id));
  });

  test("deletes the probe session's file and nothing else; a missing file is logged", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-leftovers-'));
    try {
      const dir = path.join(home, '.gemini/antigravity-cli/conversations');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'probe-1.db'), 'x');
      await fs.writeFile(path.join(dir, 'other.db'), 'x');
      const log: string[] = [];
      await removeProbeLeftovers([pattern], 'probe-1', home, (m) => log.push(m));
      assert.deepEqual((await fs.readdir(dir)).sort(), ['other.db']);
      await removeProbeLeftovers([pattern], 'probe-1', home, (m) => log.push(m));
      assert.match(log[0]!, /Deleted/);
      assert.match(log[1]!, /left no/);
      await removeProbeLeftovers([pattern], '../other', home, (m) => log.push(m));
      assert.deepEqual(await fs.readdir(dir), ['other.db'], 'an unsafe id deletes nothing');
      assert.match(log[2]!, /not a plain id/);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  test('other failures are logged, not thrown', async () => {
    const log: string[] = [];
    await removeProbeLeftovers([pattern], 'p', '/home/u', (m) => log.push(m), {
      unlink: () => Promise.reject(Object.assign(new Error('EPERM: denied'), { code: 'EPERM' })),
    });
    assert.match(log[0]!, /failed: EPERM: denied/);
  });
});
