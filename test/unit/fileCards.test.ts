import assert from 'node:assert/strict';
import {
  type ChatContext,
  chatImageKeys,
  chatItems,
  fileCardSource,
} from '../../src/chat/chatPresentation';
import {
  embeddedBytes,
  fileCard,
  type FileFacts,
  fileSource,
  safeFileName,
} from '../../src/chat/fileCards';
import { ImageRegistry } from '../../src/chat/imageRegistry';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { blocksText, shiftFileOffsets, textWithFileLinks } from '../../src/model/adapters/common';
import { cacheSnapshot } from '../../src/model/persistence';
import { SessionStore } from '../../src/model/SessionStore';
import { transcriptForPrompt } from '../../src/model/transcriptText';
import { MemoryLogger } from '../support/fakes';

const PNG = 'iVBORw0KGgo=';
const LINK = { type: 'resource_link', uri: 'file:///repo/out/report.md', name: 'report.md' };

function newStore(): SessionStore {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'mock',
      cwd: '/repo',
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    },
    { connected: true },
  );
  return store;
}

/** File facts from a table: path → size (null: missing); thumbnails for listed keys. */
function facts(
  sizes: Record<string, number | null>,
  thumbs: Record<string, string> = {},
): FileFacts {
  return {
    stat: (p) => {
      const size = sizes[p];
      return size === undefined ? undefined : size === null ? null : { bytes: size };
    },
    thumbnail: (p) => thumbs[p],
  };
}

suite('File cards (#187)', () => {
  test('file blocks are attachments with their offset in the text, not text', () => {
    const r = blocksText([
      { type: 'text', text: 'See ' },
      LINK,
      { type: 'text', text: ' and ' },
      { type: 'resource', resource: { uri: 'file:///x.txt', text: 'body' } },
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
    assert.equal(r.text, 'See  and ');
    assert.deepEqual(
      r.attachments?.map((a) => (a as Record<string, unknown>)['sunbeamOffset']),
      [4, 9, 9],
    );
    assert.deepEqual(shiftFileOffsets([{ type: 'x' }, { ...LINK, sunbeamOffset: 2 }], 10), [
      { type: 'x' },
      { ...LINK, sunbeamOffset: 12 },
    ]);
  });

  test('streamed chunks keep each card at its place in the whole message', () => {
    const store = newStore();
    const chunk = (blocks: unknown[]) => {
      const { text, attachments } = blocksText(blocks);
      store.apply('s', [
        { type: 'MessageChunk', role: 'agent', messageId: 'a', text, attachments },
      ]);
    };
    chunk([{ type: 'text', text: 'First.\n\n' }]);
    chunk([LINK, { type: 'text', text: '\n\nDone.' }]);
    const items = chatItems({ store, harnessDisplayName: () => 'Mock' }, store.get('s')!);
    const agent = items.find((i) => i.kind === 'agent');
    assert.ok(agent?.kind === 'agent');
    assert.equal(agent.text, 'First.\n\n\n\nDone.');
    assert.ok(agent.files);
    assert.equal(agent.files.length, 1);
    assert.equal(agent.files[0]?.at, 8);
    assert.equal(agent.images, undefined, 'no legacy image row');
    // Plain-text uses keep the link.
    const t = store.get('s')!.transcript[0];
    assert.ok(t?.kind === 'message');
    assert.equal(
      textWithFileLinks(t.text, t.attachments),
      'First.\n\n[report.md](file:///repo/out/report.md)\n\nDone.',
    );
    assert.match(transcriptForPrompt(store.get('s')!.transcript), /\[report\.md\]\(file:/);
  });

  test('sources: local files, http links, other links, embedded text, blobs and images', () => {
    assert.deepEqual(fileSource(LINK), {
      kind: 'file',
      path: '/repo/out/report.md',
      name: 'report.md',
      mimeType: undefined,
      bytes: undefined,
    });
    assert.equal(
      fileSource({ type: 'resource_link', uri: 'https://x.dev/a.pdf', name: 'a' })?.kind,
      'remote',
    );
    assert.equal(fileSource({ type: 'resource_link', uri: 'zed://x', name: 'z' })?.kind, 'link');
    const text = fileSource({
      type: 'resource',
      resource: { uri: 'file:///n/notes.md', text: 'hi' },
    });
    assert.ok(text?.kind === 'embedded');
    assert.equal(text.name, 'notes.md');
    assert.equal(embeddedBytes(text)?.toString(), 'hi');
    const blob = fileSource({ type: 'resource', resource: { uri: 'mem://b.bin', blob: 'YWJj' } });
    assert.ok(blob?.kind === 'embedded');
    assert.equal(blob.bytes, 3);
    assert.equal(embeddedBytes(blob)?.toString(), 'abc');
    const cached = fileSource({ type: 'image', mimeType: 'image/png', bytes: 9 });
    assert.ok(cached?.kind === 'embedded');
    assert.equal(embeddedBytes(cached), undefined, 'image data is not kept after a reload');
    assert.equal(fileSource({ type: 'text', text: 'x' }), undefined);
  });

  test('cards: outside the folders, missing, too large, and thumbnails only inside within the limit', () => {
    const ctx = (f: FileFacts) => ({ roots: ['/repo'], limitBytes: 1000, facts: f });
    const inside = fileSource({
      type: 'resource_link',
      uri: 'file:///repo/shot.png',
      name: 'shot.png',
    })!;
    const outside = fileSource({
      type: 'resource_link',
      uri: 'file:///tmp/shot.png',
      name: 'shot.png',
    })!;
    const thumbs = { '/repo/shot.png': 'img-key', '/tmp/shot.png': 'img-out' };
    const card = fileCard(ctx(facts({ '/repo/shot.png': 100 }, thumbs)), inside, 0);
    assert.equal(card.detail, 'shot.png');
    assert.equal(card.image?.key, 'img-key');
    assert.equal(card.outside, undefined);
    const out = fileCard(ctx(facts({ '/tmp/shot.png': 100 }, thumbs)), outside, 0);
    assert.equal(out.outside, true);
    assert.equal(out.image, undefined, 'no thumbnail read outside the folders');
    assert.equal(out.detail, '/tmp/shot.png');
    const big = fileCard(ctx(facts({ '/repo/shot.png': 5000 }, thumbs)), inside, 0);
    assert.equal(big.tooLarge, true);
    assert.equal(big.image, undefined);
    const gone = fileCard(ctx(facts({ '/repo/shot.png': null })), inside, 0);
    assert.equal(gone.missing, true);
    const text = fileSource({
      type: 'resource',
      resource: { uri: 'file:///a.md', text: 'x'.repeat(10) },
    })!;
    assert.equal(fileCard(ctx(facts({})), text, 0).text, 'x'.repeat(10));
    const long = fileSource({
      type: 'resource',
      resource: { uri: 'file:///a.md', text: 'x'.repeat(2000) },
    })!;
    const longCard = fileCard(ctx(facts({})), long, 0);
    assert.equal(longCard.text, undefined, 'text above the limit is not inlined');
    assert.equal(longCard.tooLarge, true);
    assert.equal(longCard.markdown, true);
  });

  test('chat items: tool call cards, send_file items, image keys, and the source behind a card', () => {
    const store = newStore();
    const images = new ImageRegistry();
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images,
      fileFacts: facts({}),
    };
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c1',
        replace: true,
        patch: {
          title: 'mcp__sunbeam__send_file',
          status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: 'done' } },
            { type: 'content', content: { type: 'image', data: PNG, mimeType: 'image/png' } },
            { type: 'content', content: LINK },
          ],
          locations: [],
        },
      },
      { type: 'MessageChunk', role: 'agent', messageId: 'a', text: 'After' },
    ]);
    assert.ok(store.addSentFiles('s', [LINK], 'The report'));
    assert.equal(store.addSentFiles('nope', [LINK]), false);
    const node = store.get('s')!;
    assert.deepEqual(
      node.transcript.map((t) => t.kind),
      ['toolCall', 'files', 'message'],
      'right after the send_file tool call',
    );
    const items = chatItems(ctx, node);
    const tool = items.find((i) => i.kind === 'tool');
    assert.ok(tool?.kind === 'tool');
    const cards = tool.blocks.flatMap((b) => (b.type === 'file' ? [b.card] : []));
    assert.deepEqual(
      cards.map((c) => [c.index, c.source, c.name]),
      [
        [0, 'embedded', 'image.png'],
        [1, 'file', 'report.md'],
      ],
    );
    const files = items.find((i) => i.kind === 'files');
    assert.ok(files?.kind === 'files');
    assert.equal(files.caption, 'The report');
    assert.equal(files.files[0]?.detail, 'out/report.md');
    assert.equal(chatImageKeys(items).length, 1, "the tool card's image thumbnail");
    assert.equal(fileCardSource(ctx, node, tool.id, 1)?.source.kind, 'file');
    assert.deepEqual(fileCardSource(ctx, node, files.id, 0)?.roots, ['/repo']);
    assert.equal(fileCardSource(ctx, node, files.id, 1), undefined);
    assert.equal(fileCardSource(ctx, node, 'nope', 0), undefined);
  });

  test('send_file items survive a history replay, back after their tool call', () => {
    const store = newStore();
    const tool = {
      type: 'ToolCallUpsert' as const,
      toolCallId: 'c1',
      replace: true,
      patch: { title: 'send_file', status: 'completed' as const, content: [], locations: [] },
    };
    store.apply('s', [tool]);
    store.addSentFiles('s', [LINK]);
    store.addSentFiles('s', [LINK], 'second');
    store.beginReconnect('s', 'replay');
    store.apply('s', [{ type: 'MessageChunk', role: 'user', messageId: 'u', text: 'go' }, tool]);
    store.apply('s', [{ type: 'MessageChunk', role: 'agent', messageId: 'a', text: 'ok' }]);
    store.endReplay('s', true);
    const kinds = store
      .get('s')!
      .transcript.map((t) => (t.kind === 'files' ? `files:${t.caption ?? ''}` : t.kind));
    assert.deepEqual(kinds, ['message', 'toolCall', 'files:', 'files:second', 'message']);
    // The transcript cache keeps them.
    assert.equal(
      cacheSnapshot(store.get('s')!, 10).items.filter((t) => t.kind === 'files').length,
      2,
    );
  });

  test('webview fileAction messages are validated', () => {
    assert.deepEqual(
      parseWebviewMessage({ type: 'fileAction', itemId: 'i1', index: 0, action: 'saveAs' }),
      {
        type: 'fileAction',
        itemId: 'i1',
        index: 0,
        action: 'saveAs',
      },
    );
    for (const bad of [
      { type: 'fileAction', itemId: 'i1', index: 0, action: 'delete' },
      { type: 'fileAction', itemId: 'i1', index: 0.5, action: 'open' },
      { type: 'fileAction', index: 0, action: 'open' },
    ])
      assert.equal(parseWebviewMessage(bad), undefined);
  });

  test('safe file names for temporary copies and Save As', () => {
    assert.equal(safeFileName('../../etc/passwd'), 'passwd');
    assert.equal(safeFileName('a:b?.png'), 'a_b_.png');
    assert.equal(safeFileName('..'), 'file');
    assert.equal(safeFileName('.hidden'), 'hidden');
  });
});
