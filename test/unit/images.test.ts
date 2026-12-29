/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { type ChatContext, chatImageKeys, chatItems } from '../../src/chat/chatPresentation';
import { imageAttachmentProblem, imagesNotRestoredNotice } from '../../src/chat/imageAttachments';
import { ImageRegistry, imageSync } from '../../src/chat/imageRegistry';
import {
  audioDataUri,
  clipboardHasText,
  extensionForMime,
  formatBytes,
  IMAGE_TYPES_NOTICE,
  imageDataUri,
  imageMimeForName,
  isAudioMime,
  isImagePasteKey,
  base64Length,
  fitsImageLimit,
  MAX_IMAGE_BASE64,
  MAX_IMAGES,
  NO_IMAGES_NOTICE,
  scaledSize,
  TOO_MANY_IMAGES_NOTICE,
} from '../../src/chat/webview/images';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { blocksText } from '../../src/model/adapters/common';
import { base64Bytes, withoutImageData } from '../../src/model/images';
import { cacheSnapshot } from '../../src/model/persistence';
import { promptContent } from '../../src/model/SessionService';
import { SessionStore } from '../../src/model/SessionStore';
import { emptySessionData, type SessionNode } from '../../src/model/types';
import { MemoryLogger } from '../support/fakes';

const PNG = 'iVBORw0KGgo=';

suite('Image attachments (#59)', () => {
  const image = { uri: '', name: 'image.png', image: { data: PNG, mimeType: 'image/png' } };

  test('an image becomes an ACP image block when the agent accepts images', () => {
    const r = promptContent({ promptEmbeddedContext: false, promptImage: true }, 'look', [
      image,
      { uri: 'file:///w/shot.jpg', name: 'shot.jpg', image: { data: PNG, mimeType: 'image/jpeg' } },
    ]);
    assert.equal(r.skippedImages, 0);
    assert.deepEqual(r.input, [
      { type: 'text', text: 'look' },
      { type: 'image', data: PNG, mimeType: 'image/png' },
      { type: 'image', data: PNG, mimeType: 'image/jpeg', uri: 'file:///w/shot.jpg' },
    ]);
  });

  test('images are left out and counted when the agent does not accept them', () => {
    const r = promptContent({ promptEmbeddedContext: true, promptImage: false }, 'look', [
      image,
      { uri: 'file:///w/a.ts', name: 'a.ts' },
    ]);
    assert.equal(r.skippedImages, 1);
    assert.deepEqual(r.blocks, [{ type: 'resource_link', uri: 'file:///w/a.ts', name: 'a.ts' }]);
  });

  test('base64Bytes counts decoded bytes', () => {
    assert.equal(base64Bytes(''), 0);
    assert.equal(base64Bytes('YQ=='), 1);
    assert.equal(base64Bytes('YWI='), 2);
    assert.equal(base64Bytes('YWJj'), 3);
  });

  test('withoutImageData drops data from image blocks, also inside tool call content', () => {
    const text = { type: 'text', text: 'hi' };
    const same = [text];
    assert.equal(withoutImageData(same), same, 'unchanged arrays are returned as is');
    assert.equal(withoutImageData(undefined as unknown[] | undefined), undefined);
    assert.deepEqual(
      withoutImageData([
        text,
        { type: 'image', data: 'YWJj', mimeType: 'image/png' },
        { type: 'content', content: { type: 'image', data: 'YQ==', mimeType: 'image/webp' } },
      ]),
      [
        text,
        { type: 'image', mimeType: 'image/png', bytes: 3 },
        { type: 'content', content: { type: 'image', mimeType: 'image/webp', bytes: 1 } },
      ],
    );
  });

  test('agent image blocks are attachments, not text', () => {
    const block = { type: 'image', data: PNG, mimeType: 'image/png' };
    assert.deepEqual(blocksText([{ type: 'text', text: 'Here:' }, block]), {
      text: 'Here:',
      attachments: [{ ...block, sunbeamOffset: 5 }],
    });
  });

  test('media resources: names decoded and the outer MIME type used, as file cards read them (review)', () => {
    const blob = 'YWJj';
    assert.deepEqual(
      withoutImageData([{ type: 'resource', resource: { uri: 'mem://a/song%2Emp3', blob } }]),
      [{ type: 'resource', resource: { uri: 'mem://a/song%2Emp3', bytes: 3 } }],
    );
    assert.deepEqual(
      withoutImageData([
        { type: 'resource', mimeType: ' audio/ogg ', resource: { uri: 'mem://x', blob } },
      ]),
      [{ type: 'resource', mimeType: ' audio/ogg ', resource: { uri: 'mem://x', bytes: 3 } }],
    );
    const other = [{ type: 'resource', resource: { uri: 'mem://data.bin', blob } }];
    assert.equal(withoutImageData(other), other, 'other blobs are kept');
  });

  test('the transcript cache keeps image placeholders, not image data', () => {
    const node = { ...emptySessionData('s'), kind: 'session' } as unknown as SessionNode;
    const block = { type: 'image', data: 'YWJj', mimeType: 'image/png' };
    node.transcript.push(
      { kind: 'message', role: 'user', text: 'see', attachments: [block] },
      { kind: 'toolCall', toolCallId: 't1' },
    );
    node.toolCalls.set('t1', {
      toolCallId: 't1',
      title: 'Screenshot',
      status: 'completed',
      content: [{ type: 'content', content: block }],
      locations: [],
    });
    const snap = cacheSnapshot(node, 10);
    const msg = snap.items[0];
    assert.ok(msg?.kind === 'message');
    assert.deepEqual(msg.attachments, [{ type: 'image', mimeType: 'image/png', bytes: 3 }]);
    assert.deepEqual(snap.toolCalls[0]?.content, [
      { type: 'content', content: { type: 'image', mimeType: 'image/png', bytes: 3 } },
    ]);
    assert.equal(
      (node.transcript[0] as { attachments: unknown[] }).attachments[0],
      block,
      'live data kept',
    );
  });
});

suite('Image attachments in the chat (#59)', () => {
  const png = 'iVBORw0KGgo=';

  test('imageAttachmentProblem: capability, count, type, data, size', () => {
    const ok = { acceptsImages: true, imageCount: 0, mimeType: 'image/png', data: png };
    assert.equal(imageAttachmentProblem(ok), undefined);
    assert.equal(imageAttachmentProblem({ ...ok, mimeType: 'IMAGE/PNG' }), undefined);
    assert.equal(imageAttachmentProblem({ ...ok, acceptsImages: false }), NO_IMAGES_NOTICE);
    assert.equal(imageAttachmentProblem({ ...ok, imageCount: MAX_IMAGES }), TOO_MANY_IMAGES_NOTICE);
    assert.equal(imageAttachmentProblem({ ...ok, mimeType: 'image/svg+xml' }), IMAGE_TYPES_NOTICE);
    assert.equal(
      imageAttachmentProblem({ ...ok, data: 'not base64!' }),
      'The image could not be read.',
    );
    // The limit is on the base64 size, as the API measures it (#59 review).
    const atLimit = 'A'.repeat(MAX_IMAGE_BASE64);
    assert.equal(
      imageAttachmentProblem({ ...ok, data: atLimit }),
      undefined,
      'exactly 5 MB of base64',
    );
    const fourMb = 'A'.repeat(base64Length(4 * 1024 * 1024));
    assert.equal(
      imageAttachmentProblem({ ...ok, data: fourMb }),
      'The image is too large (4.0 MB; the limit is 5 MB once base64-encoded, about 3.75 MB of image data).',
      '4 MB of image data is about 5.3 MB of base64',
    );
  });

  test('imagesNotRestoredNotice names one image, counts several', () => {
    assert.equal(
      imagesNotRestoredNotice(['shot.png'], NO_IMAGES_NOTICE),
      'shot.png was not put back: This agent does not accept images.',
    );
    assert.equal(
      imagesNotRestoredNotice(['a.png', 'b.png'], TOO_MANY_IMAGES_NOTICE),
      '2 images were not put back: A prompt can carry at most 10 images.',
    );
  });

  test('the size limit counts base64-encoded bytes', () => {
    assert.equal(base64Length(0), 0);
    assert.equal(base64Length(1), 4);
    assert.equal(base64Length(3), 4);
    assert.equal(base64Length(4), 8);
    assert.equal(fitsImageLimit((MAX_IMAGE_BASE64 / 4) * 3), true, '3.75 MB of data fits');
    assert.equal(fitsImageLimit((MAX_IMAGE_BASE64 / 4) * 3 + 1), false);
    assert.equal(fitsImageLimit(4 * 1024 * 1024), false);
  });

  test('shared helpers: types by name, scaled sizes, data URIs', () => {
    assert.equal(imageMimeForName('/a/Shot.PNG'), 'image/png');
    assert.equal(imageMimeForName('photo.jpeg'), 'image/jpeg');
    assert.equal(imageMimeForName('logo.svg'), undefined);
    assert.equal(imageMimeForName('README'), undefined);
    assert.equal(extensionForMime('image/jpeg'), 'jpg');
    assert.equal(extensionForMime('image/webp'), 'webp');
    assert.deepEqual(scaledSize(1000, 500), { width: 1000, height: 500 });
    assert.deepEqual(scaledSize(4000, 1000), { width: 2000, height: 500 });
    assert.deepEqual(scaledSize(1000, 3000, 300), { width: 100, height: 300 });
    assert.equal(imageDataUri('image/png', png), `data:image/png;base64,${png}`);
    assert.equal(imageDataUri('image/svg+xml', png), undefined, 'no SVG');
    assert.equal(imageDataUri('image/png', 'abc'), undefined, 'malformed base64');
    assert.equal(imageDataUri('image/png', ''), undefined);
    assert.equal(formatBytes(340 * 1024), '340 KB');
    assert.equal(formatBytes(1.25 * 1024 * 1024), '1.3 MB');
  });

  test('ImageRegistry: keys follow the content, invalid images get none', () => {
    const images = new ImageRegistry();
    const block = { type: 'image', data: png, mimeType: 'image/PNG' };
    const key = images.key(block);
    assert.ok(key);
    assert.match(key, /^img-png-[\w-]{22}$/);
    assert.equal(images.key(block), key, 'same block, same key');
    assert.equal(images.key({ ...block }), key, 'a re-sent copy keeps the key');
    assert.notEqual(images.key({ ...block, data: 'YWJj' }), key, 'other data, other key');
    assert.notEqual(images.key({ ...block, mimeType: 'image/webp' }), key, 'other type, other key');
    assert.deepEqual(images.get(key), { mimeType: 'image/png', data: png });
    assert.equal(images.key({ type: 'image', data: png, mimeType: 'image/svg+xml' }), undefined);
    assert.equal(images.key({ type: 'image', mimeType: 'image/png', bytes: 3 }), undefined);
    assert.equal(images.get('nope'), undefined);
  });

  test('ImageRegistry: the data stays while any block with it lives, not only the first registered (#356)', async () => {
    // A real garbage collection: the registry holds blocks weakly.
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const images = new ImageRegistry();
    const second = { type: 'image', data: png, mimeType: 'image/png' };
    // The first block registered, made in a function so nothing here keeps it alive.
    const registerCopy = () => images.key({ type: 'image', data: png, mimeType: 'image/png' });
    const key = registerCopy();
    assert.ok(key);
    assert.equal(images.register(second)?.fresh, false, 'the data was already there');
    // WeakRef targets stay alive until the current job ends.
    await new Promise((r) => setImmediate(r));
    gc();
    assert.deepEqual(
      images.get(key),
      { mimeType: 'image/png', data: png },
      'the second block still holds it',
    );
    assert.equal(images.key(second), key);
  });

  test('audio (#188): data URIs for inline types only, registry keys, cache drops the data', () => {
    assert.equal(audioDataUri('Audio/MPEG', png), `data:audio/mpeg;base64,${png}`);
    assert.equal(audioDataUri('audio/x-foo', png), undefined, 'unknown types are not played');
    assert.equal(audioDataUri('audio/mpeg;x=<b>', png), undefined, 'no parameters in the URI');
    assert.equal(audioDataUri('audio/wav', 'abc'), undefined, 'malformed base64');
    assert.equal(audioDataUri('image/png', png), undefined);
    assert.equal(imageDataUri('audio/mpeg', png), undefined, 'audio is never an image');
    assert.ok(isAudioMime('audio/x-m4a') && !isAudioMime('audio/midi'));

    const images = new ImageRegistry();
    const key = images.key({ type: 'audio', data: png, mimeType: 'audio/ogg' });
    assert.match(key ?? '', /^aud-ogg-[\w-]{22}$/);
    assert.deepEqual(images.get(key!), { mimeType: 'audio/ogg', data: png });
    assert.equal(images.key({ type: 'audio', data: png, mimeType: 'audio/x-foo' }), undefined);

    assert.deepEqual(
      withoutImageData([
        { type: 'audio', data: 'YWJj', mimeType: 'audio/wav' },
        { type: 'content', content: { type: 'audio', data: 'YQ==', mimeType: 'audio/mpeg' } },
      ]),
      [
        { type: 'audio', mimeType: 'audio/wav', bytes: 3 },
        { type: 'content', content: { type: 'audio', mimeType: 'audio/mpeg', bytes: 1 } },
      ],
    );
    // Embedded media resources drop their blob too (#188 review), by type or by name; other blobs are kept.
    const res = (resource: Record<string, unknown>) => ({ type: 'resource', resource });
    assert.deepEqual(
      withoutImageData([
        res({ uri: 'mem://a/clip', mimeType: 'audio/ogg', blob: 'YWJj' }),
        res({ uri: 'mem://a/run.mp4?x=1', blob: 'YQ==' }),
        res({ uri: 'mem://a/data.bin', mimeType: 'application/octet-stream', blob: 'YQ==' }),
        { type: 'content', content: res({ uri: 'mem://a/s.png', blob: 'YQ==' }) },
      ]),
      [
        res({ uri: 'mem://a/clip', mimeType: 'audio/ogg', bytes: 3 }),
        res({ uri: 'mem://a/run.mp4?x=1', bytes: 1 }),
        res({ uri: 'mem://a/data.bin', mimeType: 'application/octet-stream', blob: 'YQ==' }),
        { type: 'content', content: res({ uri: 'mem://a/s.png', bytes: 1 }) },
      ],
    );
    // #278 review: as the file cards see them: an encoded name, the block's type, a padded type.
    const outer = (resource: Record<string, unknown>, mimeType: string) => ({
      type: 'resource',
      mimeType,
      resource,
    });
    assert.deepEqual(
      withoutImageData([
        res({ uri: 'mem://a/visit%2Emp3', blob: 'YQ==' }),
        outer({ uri: 'mem://a/clip', blob: 'YQ==' }, 'audio/wav'),
        outer({ uri: 'mem://a/clip2', mimeType: '', blob: 'YQ==' }, 'video/mp4'),
        res({ uri: 'mem://a/x', mimeType: ' Audio/OGG ', blob: 'YQ==' }),
        res({ uri: 'mem://a/bad%E0name', blob: 'YQ==' }),
      ]),
      [
        res({ uri: 'mem://a/visit%2Emp3', bytes: 1 }),
        outer({ uri: 'mem://a/clip', bytes: 1 }, 'audio/wav'),
        outer({ uri: 'mem://a/clip2', mimeType: '', bytes: 1 }, 'video/mp4'),
        res({ uri: 'mem://a/x', mimeType: ' Audio/OGG ', bytes: 1 }),
        res({ uri: 'mem://a/bad%E0name', blob: 'YQ==' }),
      ],
    );
  });

  test('a replayed user message holding only audio shows an [audio] chip (#188 review)', () => {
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
    const { text, attachments } = blocksText([
      { type: 'audio', mimeType: 'audio/wav', data: 'YWJj' },
    ]);
    store.apply('s', [{ type: 'MessageUpsert', role: 'user', messageId: 'u1', text, attachments }]);
    const ctx: ChatContext = { store, harnessDisplayName: () => 'Mock' };
    const user = chatItems(ctx, store.get('s')!).find((i) => i.kind === 'user');
    assert.ok(user?.kind === 'user');
    assert.deepEqual(user.attachments, ['[audio]']);
  });

  test('chat items: images by key on messages and tool calls, placeholders without data', () => {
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
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images: new ImageRegistry(),
    };
    const image = { type: 'image', data: 'YWJj', mimeType: 'image/png' };
    store.apply('s', [
      {
        type: 'MessageUpsert',
        role: 'user',
        messageId: 'u1',
        text: 'see',
        attachments: [image, { type: 'resource_link', uri: 'file:///repo/a.ts', name: 'a.ts' }],
      },
      { type: 'MessageChunk', role: 'agent', messageId: 'a1', text: 'Here', attachments: [image] },
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c1',
        replace: true,
        patch: {
          title: 'Screenshot',
          status: 'completed',
          content: [
            { type: 'content', content: image },
            { type: 'content', content: { type: 'image', mimeType: 'image/webp', bytes: 2048 } },
          ],
          locations: [],
        },
      },
    ]);
    const items = chatItems(ctx, store.get('s')!);
    const user = items.find((i) => i.kind === 'user');
    assert.ok(user?.kind === 'user');
    assert.deepEqual(user.attachments, ['a.ts'], 'images are not file chips');
    const key = user.images?.[0]?.key;
    assert.ok(key);
    assert.deepEqual(user.images, [{ mimeType: 'image/png', key, bytes: 3 }]);
    const agent = items.find((i) => i.kind === 'agent');
    assert.ok(agent?.kind === 'agent');
    assert.equal(agent.images?.length, 1);
    const tool = items.find((i) => i.kind === 'tool');
    assert.ok(tool?.kind === 'tool');
    // Tool call images are file cards (#187); one without data is a card with nothing to open.
    const block = tool.blocks[1];
    assert.ok(block?.type === 'file');
    assert.match(
      block.card.ref,
      /^embedded:[0-9a-f]{16}:image\.webp$/,
      'kind, content hash, name (#210)',
    );
    assert.deepEqual(block, {
      type: 'file',
      card: {
        index: 1,
        ref: block.card.ref,
        name: 'image.webp',
        source: 'embedded',
        icon: 'file-media',
        mimeType: 'image/webp',
        bytes: 2048,
        unavailable: true,
        image: { mimeType: 'image/webp', bytes: 2048 },
      },
    });
    assert.equal(
      chatImageKeys(items).length,
      3,
      'user, agent and tool image (no key for the placeholder)',
    );
    assert.ok(!JSON.stringify(items).includes('YWJj'), 'items carry keys, not image data');

    // The agent re-sends the tool call's content (new block objects, same image): the item does not change.
    const before = JSON.stringify(items.find((i) => i.kind === 'tool'));
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c1',
        replace: false,
        patch: { content: [{ type: 'content', content: { ...image } }] },
      },
    ]);
    const after = chatItems(ctx, store.get('s')!).find((i) => i.kind === 'tool');
    assert.ok(after?.kind === 'tool');
    assert.equal(
      after.blocks[0]?.type === 'file' && after.blocks[0].card.image?.key,
      key,
      'same key',
    );
    assert.notEqual(JSON.stringify(after), before, 'the placeholder block went away');
  });

  test('imageSync: send what the webview lacks, drop what no item shows', () => {
    assert.deepEqual(imageSync(new Set(), ['a', 'b'], ['a', 'b', 'a']), {
      send: ['a', 'b'],
      drop: [],
    });
    assert.deepEqual(imageSync(new Set(['a', 'b']), ['a', 'c'], ['c']), {
      send: ['c'],
      drop: ['b'],
    });
    assert.deepEqual(imageSync(new Set(['a']), ['a'], ['a']), { send: [], drop: [] });
  });

  test('webview messages: image attach, drops and open are validated', () => {
    assert.deepEqual(
      parseWebviewMessage({ type: 'attachImage', name: 'a.png', mimeType: 'image/png', data: png }),
      { type: 'attachImage', name: 'a.png', mimeType: 'image/png', data: png },
    );
    assert.equal(parseWebviewMessage({ type: 'attachImage', name: 'a.png', data: png }), undefined);
    assert.deepEqual(parseWebviewMessage({ type: 'dropUris', uris: ['file:///a', 3] }), {
      type: 'dropUris',
      uris: ['file:///a'],
    });
    assert.equal(parseWebviewMessage({ type: 'openImage', mimeType: 'image/png' }), undefined);
  });
});

suite('Pasting text and images (#145)', () => {
  test('a clipboard with text pastes the text only', () => {
    const clipboard = (data: Record<string, string>) => ({ getData: (t: string) => data[t] ?? '' });
    assert.equal(clipboardHasText(clipboard({})), false, 'a screenshot: attach it');
    assert.equal(clipboardHasText(clipboard({ 'text/plain': 'cat.png' })), true, 'Finder');
    assert.equal(
      clipboardHasText(clipboard({ 'text/plain': 'a\tb', 'text/html': '<table>' })),
      true,
      'a table from Excel',
    );
    assert.equal(
      clipboardHasText(clipboard({ 'text/html': '<img src="x.png">' })),
      false,
      "a browser's Copy Image: the textarea would insert nothing (review)",
    );
    assert.equal(clipboardHasText(clipboard({ 'text/plain': ' \n' })), false, 'blank text');
  });

  test('Shift+Cmd+V on macOS and Shift+Ctrl+V elsewhere paste images', () => {
    const key = (k: Partial<KeyboardEvent>) => ({
      key: 'V',
      shiftKey: true,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      ...k,
    });
    assert.equal(isImagePasteKey(key({ metaKey: true }), true), true);
    assert.equal(isImagePasteKey(key({ ctrlKey: true }), false), true);
    assert.equal(isImagePasteKey(key({ key: 'v', ctrlKey: true }), false), true);
    assert.equal(isImagePasteKey(key({ ctrlKey: true }), true), false, 'Ctrl on macOS');
    assert.equal(isImagePasteKey(key({ metaKey: true }), false), false, 'Meta elsewhere');
    assert.equal(
      isImagePasteKey(key({ metaKey: true, shiftKey: false }), true),
      false,
      'plain paste',
    );
    assert.equal(
      isImagePasteKey(key({ metaKey: true, altKey: true }), true),
      false,
      'paste and match style',
    );
    assert.equal(isImagePasteKey(key({ key: 'c', metaKey: true }), true), false);
  });
});
