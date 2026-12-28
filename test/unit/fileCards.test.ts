/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import assert from 'node:assert/strict';
import {
  type ChatContext,
  chatImageKeys,
  chatItems,
  fileCardSource,
} from '../../src/chat/chatPresentation';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  disposeEmbeddedFiles,
  editorChoice,
  embeddedBytes,
  fileCard,
  type FileFacts,
  FileFactsCache,
  fileSource,
  PREVIEW_CHAT_MAX_CHARS,
  PREVIEW_ITEM_MAX_CHARS,
  PREVIEW_TEXT_MAX_BYTES,
  HTML_PREVIEW_MAX_IMAGES,
  HTML_PREVIEW_MAX_LOOKUPS,
  htmlImageSources,
  PreviewBudget,
  previewKind,
  opensInDefaultApp,
  audioType,
  safeFileName,
  sourceAudio,
  sourceVideo,
  videoType,
  writeChatImage,
  writeEmbedded,
} from '../../src/chat/fileCards';
import { blockBoundary } from '../../src/chat/webview/textSplit';
import { createV1Adapter } from '../../src/model/adapters/adapters';
import { lastReply } from '../../src/model/TemporarySessions';
import { ImageRegistry } from '../../src/chat/imageRegistry';
import { parseWebviewMessage } from '../../src/chat/webviewMessages';
import { type FileCardView } from '../../src/chat/webview/protocol';
import {
  blocksPlainText,
  blocksText,
  shiftFileOffsets,
  textWithFileLinks,
} from '../../src/model/adapters/common';
import { cacheSnapshot } from '../../src/model/persistence';
import { SessionStore } from '../../src/model/SessionStore';
import { transcriptForPrompt } from '../../src/model/transcriptText';
import { MemoryLogger } from '../support/fakes';

const PNG = 'iVBORw0KGgo=';
const LINK = { type: 'resource_link', uri: 'file:///repo/out/report.md', name: 'report.md' };

function newStore(cwd = '/repo'): SessionStore {
  const store = new SessionStore({ logger: new MemoryLogger(), debounceMs: 1 });
  store.addSession(
    {
      id: 's',
      harnessId: 'mock',
      cwd,
      additionalDirectories: [],
      archived: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z',
    },
    { connected: true },
  );
  return store;
}

/**
 * File facts from a table: path → size (null: missing); thumbnails for listed keys. Outside paths count as checked
 * unless `checked` is given; `stats` records the paths looked up.
 */
function facts(
  sizes: Record<string, number | null>,
  thumbs: Record<string, string> = {},
  checked?: Set<string>,
  stats: string[] = [],
  texts: Record<string, { text: string; truncated: boolean }> = {},
  textReads: string[] = [],
): FileFacts {
  return {
    text: (p) => {
      textReads.push(p);
      return texts[p];
    },
    stat: (p) => {
      stats.push(p);
      const size = sizes[p];
      return size === undefined ? undefined : size === null ? null : { bytes: size };
    },
    checked: (p) => checked?.has(p) ?? true,
    markChecked: (p) => checked?.add(p),
    thumbnail: (p) => thumbs[p],
  };
}

/** The image keys a chat sends first for one `send_file` card. */
function chatImageKeysOfCard(card: FileCardView): string[] {
  return chatImageKeys([{ kind: 'files', id: 'f', files: [card] }]);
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

  test('video (#189): by MIME type or extension, GIF and WebP stay images, .mov and .m4v open in the default app', () => {
    assert.equal(videoType('clip.mp4', undefined), 'video/mp4');
    assert.equal(videoType('clip.WEBM', undefined), 'video/webm');
    assert.equal(videoType('clip.mov', undefined), 'video/quicktime');
    assert.equal(videoType('clip.m4v', undefined), 'video/x-m4v');
    assert.equal(videoType('recording', 'Video/MP4'), 'video/mp4');
    assert.equal(videoType('anim.gif', undefined), undefined);
    assert.equal(videoType('anim.webp', 'image/webp'), undefined);
    assert.equal(videoType('clip.mp4', 'image/gif'), undefined, 'an image type wins');
    assert.equal(videoType('clip.avi', undefined), undefined);
    assert.ok(opensInDefaultApp('/r/clip.MOV') && opensInDefaultApp('/r/clip.m4v'));
    assert.ok(!opensInDefaultApp('/r/clip.mp4') && !opensInDefaultApp('/r/clip.mov.app'));

    const ctx = { roots: ['/repo'], limitBytes: 1000, facts: facts({}) };
    const card = (block: Record<string, unknown>) => fileCard(ctx, fileSource(block)!, 0);
    const mp4 = card({ type: 'resource_link', uri: 'file:///repo/out/run.mp4', name: 'run.mp4' });
    assert.equal(mp4.icon, 'device-camera-video');
    assert.equal(mp4.mimeType, 'video/mp4', 'the type shows also when only the extension tells it');
    assert.equal(mp4.defaultApp, undefined, "VS Code's preview plays it");
    assert.equal(mp4.image, undefined, 'no thumbnail');
    const mov = card({ type: 'resource_link', uri: 'file:///repo/out/run.mov', name: 'run' });
    assert.equal(mov.defaultApp, true, "by the file's path, not the link's name");
    assert.equal(mov.mimeType, 'video/quicktime');
    const named = card({
      type: 'resource_link',
      uri: 'file:///repo/out/run.mp4',
      name: 'run.mov',
      mimeType: 'video/quicktime',
    });
    assert.equal(named.defaultApp, undefined, 'a .mp4 file is never handed to the system as .mov');
    const gif = card({ type: 'resource_link', uri: 'file:///repo/a.gif', name: 'a.gif' });
    assert.equal(gif.icon, 'file-media');

    // Embedded video gets the extension of its type, so its temporary copy plays (and Save As suggests it).
    const blob = (uri: string | undefined, mimeType: string) =>
      fileSource({
        type: 'resource',
        resource: { ...(uri ? { uri } : {}), mimeType, blob: 'AAAA' },
      });
    assert.equal(blob(undefined, 'video/webm')?.name, 'resource.webm');
    assert.equal(blob('mem://rec/screen', 'video/quicktime')?.name, 'screen.mov');
    assert.equal(blob('mem://rec/screen.mp4', 'video/mp4')?.name, 'screen.mp4');
    assert.equal(blob('mem://rec/screen.bin', 'application/octet-stream')?.name, 'screen.bin');
    assert.equal(blob(undefined, 'video/x-unknown')?.name, 'resource', 'no known extension');
    const embedded = fileCard(ctx, blob(undefined, 'video/quicktime')!, 0);
    assert.equal(embedded.icon, 'device-camera-video');
    assert.equal(embedded.defaultApp, true);
    assert.equal(embedded.image, undefined);
    assert.equal(embedded.text, undefined);
  });

  test('video review fixes (#189 review): MIME parameters, image types, written names, remote windows', () => {
    // MIME parameters (browser recorders) and the `video/m4v` alias.
    assert.equal(videoType('rec', 'video/webm; codecs=vp9'), 'video/webm');
    assert.equal(videoType('rec', ' Video/MP4 ;codecs="avc1.42E01E"'), 'video/mp4');
    const blob = (uri: string | undefined, mimeType: string) =>
      fileSource({
        type: 'resource',
        resource: { ...(uri ? { uri } : {}), mimeType, blob: 'AAAA' },
      })!;
    assert.equal(blob(undefined, 'video/webm; codecs=vp9').name, 'resource.webm');
    assert.equal(blob(undefined, 'video/m4v').name, 'resource.m4v');
    const ctx = { roots: ['/repo'], limitBytes: 1000, facts: facts({}) };
    assert.equal(fileCard(ctx, blob(undefined, 'video/quicktime; foo=bar'), 0).defaultApp, true);

    // An image MIME type rules out video also when it is not shown inline, and also by the file's own path.
    const avif = fileCard(
      ctx,
      fileSource({
        type: 'resource_link',
        uri: 'file:///repo/out/run.mov',
        name: 'run',
        mimeType: 'image/avif',
      })!,
      0,
    );
    assert.equal(avif.icon, 'file-media');
    assert.equal(avif.defaultApp, undefined);

    // Embedded: decided by the name the file is written under (`.mov` is written as `mov`).
    const dotted = blob('mem://rec/.mov', 'video/quicktime');
    assert.equal(fileCard(ctx, dotted, 0).defaultApp, undefined);

    // Remote windows: the file is on the remote host, so the system's app cannot open it.
    const mov = fileSource({
      type: 'resource_link',
      uri: 'file:///repo/run.mov',
      name: 'run.mov',
    })!;
    assert.equal(fileCard(ctx, mov, 0).defaultApp, true);
    assert.equal(fileCard({ ...ctx, remote: true }, mov, 0).defaultApp, undefined);
  });

  test('#278 review: editorChoice opens by name what VS Code plays, previews by type, else says it cannot play', () => {
    // VS Code's previews take these by name, whatever the type says.
    assert.equal(editorChoice('/r/a.mp3', undefined, 'audio/x-unknown'), 'open');
    assert.equal(editorChoice('/r/a.mp4', 'video/quicktime', undefined), 'open');
    assert.equal(editorChoice('/r/notes.txt', undefined, undefined), 'open', 'not media');
    // A type the preview plays on a name it does not take: the preview by its editor id.
    assert.equal(editorChoice('/r/recording', 'video/mp4', undefined), 'videoPreview');
    assert.equal(editorChoice('/r/clip.mov', 'video/mp4', undefined), 'videoPreview');
    assert.equal(editorChoice('/r/clip.m4a', undefined, 'audio/mpeg'), 'audioPreview');
    assert.equal(editorChoice('/r/clip.opus', undefined, 'audio/ogg'), 'audioPreview');
    assert.equal(editorChoice('/r/a.flac', undefined, 'audio/wav'), 'audioPreview');
    // Media neither plays: a message, never the binary text editor.
    assert.equal(editorChoice('/r/clip.mov', 'video/quicktime', undefined), 'cannotPlay');
    assert.equal(editorChoice('/r/clip.m4v', 'video/x-m4v', undefined), 'cannotPlay');
    assert.equal(editorChoice('/r/a.flac', undefined, 'audio/flac'), 'cannotPlay');
  });

  test('#278 review: text is never audio or video by its name', () => {
    assert.equal(audioType('notes.m4a', 'text/plain'), undefined);
    assert.equal(videoType('notes.mov', 'text/plain; charset=utf-8'), undefined);
    const ctx = {
      roots: ['/repo'],
      limitBytes: 1000,
      images: new ImageRegistry(),
      facts: facts({}),
    };
    // Embedded text named like audio: its own name, a text card, no Open in Default App.
    const text = fileSource({
      type: 'resource',
      resource: { uri: 'mem://x/notes.m4a', text: 'hi' },
    })!;
    assert.equal(text.name, 'notes.m4a');
    assert.equal(sourceAudio(text), undefined);
    assert.equal(sourceVideo(text), undefined);
    const textCard = fileCard(ctx, text, 0);
    assert.notEqual(textCard.icon, 'music');
    assert.equal(textCard.defaultApp, undefined);
    // A resource without a type holding text named like video, and a text-typed link named like audio.
    const movText = fileSource({
      type: 'resource',
      resource: { uri: 'mem://x/a.mov', text: 'x' },
    })!;
    assert.equal(sourceVideo(movText), undefined);
    assert.equal(fileCard(ctx, movText, 0).defaultApp, undefined);
    const local = fileSource({
      type: 'resource_link',
      uri: pathToFileURL('/repo/notes.opus').href,
      name: 'notes.opus',
      mimeType: 'text/plain',
    })!;
    assert.equal(sourceAudio(local), undefined);
    assert.equal(fileCard(ctx, local, 0).defaultApp, undefined);
    // Embedded media data is still media.
    const blob = fileSource({
      type: 'resource',
      resource: { uri: 'mem://x/a.m4a', blob: 'AAAA' },
    })!;
    assert.equal(sourceAudio(blob), 'audio/mp4');
  });

  test('audio (#188): ACP audio blocks, by MIME type or extension, default app for types VS Code cannot play', () => {
    assert.equal(audioType('a.mp3', undefined), 'audio/mpeg');
    assert.equal(audioType('a.OGA', undefined), 'audio/ogg');
    assert.equal(audioType('a.flac', undefined), 'audio/flac');
    assert.equal(audioType('voice', 'Audio/Opus; rate=48000'), 'audio/opus');
    assert.equal(audioType('a.mp3', 'video/mp4'), undefined, 'a video type wins');
    assert.equal(audioType('a.mp3', 'image/png'), undefined, 'an image type wins');
    assert.equal(audioType('a.mid', undefined), undefined);
    for (const ext of ['opus', 'm4a', 'aac', 'FLAC']) assert.ok(opensInDefaultApp(`/r/a.${ext}`));
    for (const ext of ['mp3', 'wav', 'ogg', 'oga']) assert.ok(!opensInDefaultApp(`/r/a.${ext}`));

    const images = new ImageRegistry();
    const ctx = { roots: ['/repo'], limitBytes: 1000, images, facts: facts({}) };
    // An ACP audio block: embedded, named by its type, played inline from its data by key.
    const block = { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' };
    const source = fileSource(block)!;
    assert.equal(source.kind, 'embedded');
    assert.equal(source.name, 'audio.wav');
    assert.equal(embeddedBytes(source)?.length, 4);
    const card = fileCard(ctx, source, 0);
    assert.equal(card.icon, 'music');
    assert.equal(card.mimeType, 'audio/wav');
    assert.equal(card.bytes, 4);
    assert.equal(card.defaultApp, undefined);
    assert.match(card.audio?.key ?? '', /^aud-wav-/);
    assert.deepEqual(images.get(card.audio!.key!), { mimeType: 'audio/wav', data: 'UklGRg==' });
    assert.deepEqual(chatImageKeysOfCard(card), [card.audio!.key]);
    assert.equal(fileCard(ctx, fileSource(block)!, 0).audio?.key, card.audio?.key, 'stable key');

    // Types the chat cannot play get a card without a player; unknown audio blocks keep a generic name.
    const unknown = fileCard(
      ctx,
      fileSource({ type: 'audio', mimeType: 'audio/x-foo', data: 'AAAA' })!,
      0,
    );
    assert.equal(unknown.icon, 'music');
    assert.equal(unknown.audio, undefined);
    assert.equal(fileSource({ type: 'audio', data: 'AAAA' })?.name, 'audio.bin');
    // A type with parameters plays as its base type, from a block of that type (keyed once per source block).
    const opus = { type: 'audio', mimeType: 'audio/opus; rate=48000', data: 'AAAA' };
    const opusCard = fileCard(ctx, fileSource(opus)!, 0);
    assert.equal(opusCard.defaultApp, true, 'written as audio.opus, which VS Code cannot play');
    assert.equal(images.get(opusCard.audio!.key!)?.mimeType, 'audio/opus');
    // An unplayable type on a file whose name the chat plays: played by the name.
    const named = fileSource({
      type: 'resource',
      resource: { uri: 'mem://x/voice.mp3', mimeType: 'audio/x-unknown', blob: 'AAAA' },
    })!;
    assert.equal(fileCard(ctx, named, 0).audio?.mimeType, 'audio/mpeg');

    // Blob resources get the extension of their type.
    const blob = (mimeType: string) =>
      fileSource({ type: 'resource', resource: { mimeType, blob: 'AAAA' } })!;
    assert.equal(blob('audio/mpeg').name, 'resource.mp3');
    assert.equal(blob('audio/x-m4a').name, 'resource.m4a');
    assert.equal(fileCard(ctx, blob('audio/x-m4a'), 0).defaultApp, true);

    // Remote links never play; local files by extension, with Open in Default App by the file's path.
    const remote = fileCard(
      ctx,
      fileSource({ type: 'resource_link', uri: 'https://x/a.mp3', name: 'a.mp3' })!,
      0,
    );
    assert.equal(remote.audio, undefined);
    assert.equal(remote.icon, 'link-external');
    const m4a = fileSource({ type: 'resource_link', uri: 'file:///repo/a.m4a', name: 'take' })!;
    const m4aCard = fileCard(ctx, m4a, 0);
    assert.equal(m4aCard.icon, 'music');
    assert.equal(m4aCard.mimeType, 'audio/mp4');
    assert.equal(m4aCard.defaultApp, true);
    assert.equal(fileCard({ ...ctx, remote: true }, m4a, 0).defaultApp, undefined);
  });

  test('audio review fixes (#188 review): types, prototype names, text limits, blobs, names', () => {
    const images = new ImageRegistry();
    const ctx = { roots: ['/repo'], limitBytes: 1000, images, facts: facts({}) };
    // Prototype member names never match a type table (they used to crash the chat).
    for (const name of ['a.constructor', 'a.toString', 'a.__proto__', 'a.hasOwnProperty']) {
      assert.equal(videoType(name, undefined), undefined, name);
      assert.equal(audioType(name, undefined), undefined, name);
      const src = fileSource({
        type: 'resource',
        resource: { uri: `mem://x/${name}`, text: 'x' },
      })!;
      assert.equal(fileCard(ctx, src, 0).icon, 'file', name);
    }
    assert.equal(
      fileSource({ type: 'audio', mimeType: 'audio.bin', data: 'AAAA' })?.name,
      'audio.bin',
    );

    // An audio type rules out video by extension.
    assert.equal(videoType('recording.mp4', 'audio/mp4'), undefined);
    const rec = fileCard(
      ctx,
      fileSource({
        type: 'resource',
        resource: { uri: 'mem://x/recording.mp4', mimeType: 'audio/mp4', blob: 'AAAA' },
      })!,
      0,
    );
    assert.equal(rec.icon, 'music');
    assert.equal(rec.audio?.mimeType, 'audio/mp4');

    // Text resources named like audio are limited as text.
    const notes = fileSource({
      type: 'resource',
      resource: { uri: 'mem://x/notes.mp3', text: 'x'.repeat(5000) },
    })!;
    const notesCard = fileCard(ctx, notes, 0);
    assert.equal(notesCard.tooLarge, true);
    assert.equal(notesCard.text, undefined);

    // A blob without a type keeps one block per resource: the same key, held as long as the resource.
    const res = { uri: 'mem://x/clip.mp3', blob: 'AAAA' };
    const first = fileCard(ctx, fileSource({ type: 'resource', resource: res })!, 0).audio?.key;
    assert.ok(first);
    const block = (fileSource({ type: 'resource', resource: res }) as { block?: unknown }).block;
    assert.ok(block, 'a block held by the resource');
    assert.equal(
      block,
      (fileSource({ type: 'resource', resource: res }) as { block?: unknown }).block,
    );
    assert.equal(
      fileCard(ctx, fileSource({ type: 'resource', resource: res })!, 0).audio?.key,
      first,
    );
    // Image blobs without a type still get a thumbnail.
    const png = fileCard(
      ctx,
      fileSource({ type: 'resource', resource: { uri: 'mem://x/a.png', blob: PNG } })!,
      0,
    );
    assert.ok(png.image?.key);

    // Never a thumbnail and a player on one card: an explicit audio type wins over an image name, an image name over
    // the path's audio extension.
    const thumbs = facts(
      { '/repo/clip.mp3': 10, '/repo/photo.png': 10 },
      {
        '/repo/clip.mp3': 'img-k',
        '/repo/photo.png': 'img-k',
      },
    );
    const both = (link: Record<string, unknown>) =>
      fileCard({ ...ctx, facts: thumbs }, fileSource(link)!, 0);
    const cover = both({ type: 'resource_link', uri: 'file:///repo/clip.mp3', name: 'cover.png' });
    assert.ok(cover.image && !cover.audio);
    const typed = both({
      type: 'resource_link',
      uri: 'file:///repo/photo.png',
      name: 'photo.png',
      mimeType: 'audio/mpeg',
    });
    assert.ok(typed.audio && !typed.image);

    // Unknown audio types are named by their subtype, never `.audio`.
    const name = (mimeType: string) => fileSource({ type: 'audio', mimeType, data: 'AAAA' })?.name;
    assert.equal(name('audio/webm'), 'audio.webm');
    assert.equal(name('audio/x-aiff'), 'audio.aiff');
    assert.equal(name('audio/vnd.weird+stuff'), 'audio.bin');
    assert.equal(
      fileSource({ type: 'resource', resource: { mimeType: 'audio/x-aiff', blob: 'AAAA' } })?.name,
      'resource.aiff',
    );
  });

  test('audio is never read from files that usually hold secrets (#188 review)', async () => {
    // The card does not ask for a secret file's data, whatever type the agent gives it.
    const asked: string[] = [];
    const f = {
      ...facts({ '/repo/.env': 10, '/repo/id_rsa': 10 }),
      thumbnail: (p: string) => {
        asked.push(p);
        return 'aud-x';
      },
    };
    const ctx = { roots: ['/repo'], limitBytes: 1000, facts: f };
    for (const uri of ['file:///repo/.env', 'file:///repo/id_rsa']) {
      const card = fileCard(
        ctx,
        fileSource({ type: 'resource_link', uri, name: 'clip.mp3', mimeType: 'audio/mpeg' })!,
        0,
      );
      assert.equal(card.audio, undefined, uri);
    }
    assert.deepEqual(asked, []);
    // #278 review: a large secret labelled as audio or an image is never flagged "Too large to show".
    const large = {
      ...ctx,
      facts: {
        ...f,
        ...facts({ '/repo/.env': 5000, '/repo/id_rsa': 5000, '/repo/clip.mp3': 5000 }),
      },
    };
    for (const [uri, mimeType] of [
      ['file:///repo/.env', 'audio/mpeg'],
      ['file:///repo/id_rsa', 'image/png'],
    ] as const) {
      const card = fileCard(
        large,
        fileSource({ type: 'resource_link', uri, name: 'x', mimeType })!,
        0,
      );
      assert.equal(card.tooLarge, undefined, uri);
    }
    const big = fileCard(
      large,
      fileSource({ type: 'resource_link', uri: 'file:///repo/clip.mp3', name: 'clip.mp3' })!,
      0,
    );
    assert.equal(big.tooLarge, true, 'an ordinary large audio file still is');

    // The reader refuses a secret path and a symlink to one, and reads an ordinary file.
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-audio-secret-')),
    );
    try {
      await fs.writeFile(path.join(dir, '.env'), 'TOKEN=1');
      await fs.writeFile(path.join(dir, 'ok.mp3'), 'ID3');
      await fs.symlink(path.join(dir, '.env'), path.join(dir, 'clip.mp3'));
      let now = 0;
      const cache = new FileFactsCache(
        () => undefined,
        new ImageRegistry(),
        () => now,
      );
      const settle = () => new Promise((r) => setTimeout(r, 50));
      const read = async (file: string) => {
        cache.stat(file);
        await settle();
        cache.thumbnail(file, [dir], 1000, 'audio/mpeg');
        await settle();
        return cache.thumbnail(file, [dir], 1000, 'audio/mpeg');
      };
      assert.equal(await read(path.join(dir, '.env')), undefined);
      assert.equal(await read(path.join(dir, 'clip.mp3')), undefined, 'a symlink to a secret');
      const ok = path.join(dir, 'ok.mp3');
      const before = await read(ok);
      assert.match(before ?? '', /^aud-mpeg-/);

      // Replaced with its modification time kept: the new size reads it again, so the player plays the new audio.
      const { mtime } = await fs.stat(ok);
      await fs.writeFile(ok, 'ID3 new');
      await fs.utimes(ok, mtime, mtime);
      now += 60 * 60 * 1000;
      const after = await read(ok);
      assert.match(after ?? '', /^aud-mpeg-/);
      assert.notEqual(after, before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('audio plays inline only inside the folders within the limit (#188)', () => {
    const asked: (string | undefined)[] = [];
    const audioFacts = (sizes: Record<string, number | null>) => ({
      ...facts(sizes),
      thumbnail: (p: string, _roots: readonly string[], _limit: number, type?: string) => {
        asked.push(type);
        return `aud-${p}`;
      },
    });
    const ctx = (f: FileFacts) => ({ roots: ['/repo'], limitBytes: 1000, facts: f });
    const src = (uri: string) => fileSource({ type: 'resource_link', uri, name: 'clip.mp3' })!;
    const inside = fileCard(
      ctx(audioFacts({ '/repo/clip.mp3': 100 })),
      src('file:///repo/clip.mp3'),
      0,
    );
    assert.deepEqual(inside.audio, {
      mimeType: 'audio/mpeg',
      key: 'aud-/repo/clip.mp3',
      bytes: 100,
    });
    assert.deepEqual(asked, ['audio/mpeg'], 'read as audio, not as an image');
    const big = fileCard(
      ctx(audioFacts({ '/repo/clip.mp3': 5000 })),
      src('file:///repo/clip.mp3'),
      0,
    );
    assert.equal(big.tooLarge, true);
    assert.equal(big.audio, undefined);
    const out = fileCard(ctx(audioFacts({ '/tmp/clip.mp3': 100 })), src('file:///tmp/clip.mp3'), 0);
    assert.equal(out.outside, true);
    assert.equal(out.audio, undefined);
    assert.equal(out.tooLarge, undefined);
    const gone = fileCard(
      ctx(audioFacts({ '/repo/clip.mp3': null })),
      src('file:///repo/clip.mp3'),
      0,
    );
    assert.equal(gone.missing, true);
    assert.equal(gone.audio, undefined);

    // Embedded audio above the limit: flagged, no player, still saved and opened from its data.
    const loud = fileSource({ type: 'audio', mimeType: 'audio/mpeg', data: 'A'.repeat(2000) })!;
    const loudCard = fileCard({ ...ctx(facts({})), images: new ImageRegistry() }, loud, 0);
    assert.equal(loudCard.tooLarge, true);
    assert.equal(loudCard.audio, undefined);
    assert.equal(loudCard.unavailable, undefined);
    // Cached audio (data dropped): not kept, no player.
    const cached = fileCard(
      ctx(facts({})),
      fileSource({ type: 'audio', mimeType: 'audio/wav', bytes: 9 })!,
      0,
    );
    assert.equal(cached.unavailable, true);
    assert.equal(cached.audio, undefined);
    assert.equal(cached.bytes, 9);
  });

  test('audio in messages: a card at its place, `[audio]` for text consumers, data not cached (#188)', () => {
    const audio = { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' };
    const { text, attachments } = blocksText([{ type: 'text', text: 'Hear: ' }, audio]);
    assert.equal(text, 'Hear: ');
    assert.equal(attachments?.length, 1);
    assert.equal(blocksPlainText([{ type: 'text', text: 'Hear: ' }, audio]), 'Hear: [audio]');
    assert.equal(textWithFileLinks('Hear: ', [{ ...audio, sunbeamOffset: 6 }]), 'Hear: [audio]');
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

  /** A platform absolute path (`/repo/x` or `C:\repo\x`) and its `file:` URI, so these tests run on Windows too. */
  const abs = (...segments: string[]) => path.resolve(path.sep, ...segments);
  const fileUri = (p: string) => pathToFileURL(p).href;

  test('network locations are links, never local files (#209)', () => {
    const kind = (uri: string) => fileSource({ type: 'resource_link', uri, name: 'x.png' })?.kind;
    const local = abs('repo', 'x.png');
    assert.equal(kind(fileUri(local)), 'file');
    assert.equal(kind(fileUri(local).replace('file:///', 'file://localhost/')), 'file');
    assert.equal(kind(fileUri(local).replace('file:///', 'file://LOCALHOST/')), 'file');
    assert.equal(kind(local), 'file');
    assert.equal(kind('file://host/share/x.png'), 'link');
    assert.equal(kind('file:////host/share/x.png'), 'link');
    assert.equal(kind('\\\\host\\share\\x.png'), 'link');
    assert.equal(kind('//host/share/x.png'), 'link');
    assert.equal(kind('\\\\?\\UNC\\host\\share\\x.png'), 'link');
    assert.equal(kind('\\\\.\\pipe\\x'), 'link');
    // An image without data that names a file on another host: a link too, not an embedded image.
    const image = fileSource({ type: 'image', mimeType: 'image/png', uri: 'file://host/x.png' });
    assert.equal(image?.kind, 'link');
    const localImage = fileSource({ type: 'image', mimeType: 'image/png', uri: fileUri(local) });
    assert.equal(localImage?.kind, 'file');
    // A link card has no size or flags to look up.
    const stats: string[] = [];
    const link = fileSource({ type: 'resource_link', uri: 'file://host/share/x.png', name: 'x' })!;
    fileCard(
      { roots: [abs('repo')], limitBytes: 1000, facts: facts({}, {}, new Set(), stats) },
      link,
      0,
    );
    assert.deepEqual(stats, []);
  });

  test('local paths are normalized before any check or file-system call (#209 review)', () => {
    const inside = abs('repo', 'x.txt');
    const raw = [abs('net', 'host'), '..', '..', 'repo', 'x.txt'].join(path.sep);
    const source = fileSource({ type: 'resource_link', uri: raw, name: 'x.txt' });
    assert.ok(source?.kind === 'file');
    assert.equal(source.path, inside, 'no `..` left for the file system to walk');
    const viaUri = fileSource({
      type: 'resource_link',
      uri: `${fileUri(abs('net', 'host'))}/../../repo/x.txt`,
      name: 'x.txt',
    });
    assert.ok(viaUri?.kind === 'file');
    assert.equal(viaUri.path, inside);
    const stats: string[] = [];
    const ctx = { roots: [abs('repo')], limitBytes: 1000, facts: facts({}, {}, new Set(), stats) };
    fileCard(ctx, source, 0);
    assert.deepEqual(stats, [inside]);
  });

  test('outside the folders, nothing is stat-ed until the user acted on the file (#209)', () => {
    const [a, b, c] = [abs('repo', 'a.txt'), abs('net', 'host', 'b.txt'), abs('tmp', 'c.txt')];
    const checked = new Set<string>();
    const stats: string[] = [];
    const f = facts({ [a]: 5, [b]: 7, [c]: null }, {}, checked, stats);
    const ctx = { roots: [abs('repo')], limitBytes: 1000, facts: f };
    const src = (p: string) => fileSource({ type: 'resource_link', uri: fileUri(p), name: 'n' })!;
    assert.equal(fileCard(ctx, src(a), 0).bytes, 5, 'inside: checked');
    const away = fileCard(ctx, src(b), 0);
    assert.equal(away.outside, true);
    assert.equal(away.bytes, undefined);
    const gone = fileCard(ctx, src(c), 0);
    assert.equal(gone.missing, undefined, 'no Missing before the user acted');
    assert.deepEqual(stats, [a]);
    f.markChecked(c);
    assert.equal(fileCard(ctx, src(c), 0).missing, true);
    assert.deepEqual(stats, [a, c]);
  });

  test('the facts cache re-renders once when a file is marked checked (#209)', () => {
    let renders = 0;
    const cache = new FileFactsCache(() => renders++, undefined);
    assert.equal(cache.checked('/tmp/x'), false);
    cache.markChecked('/tmp/x');
    cache.markChecked('/tmp/x');
    assert.equal(cache.checked('/tmp/x'), true);
    assert.equal(renders, 1);
  });

  test('"Too large to show" only for content that would be shown inline (#211)', () => {
    const ctx = (f: FileFacts) => ({ roots: ['/repo'], limitBytes: 1000, facts: f });
    const link = (uri: string, name: string) => fileSource({ type: 'resource_link', uri, name })!;
    const pdf = link('file:///repo/doc.pdf', 'doc.pdf');
    const png = link('file:///repo/shot.png', 'shot.png');
    const outPng = link('file:///tmp/shot.png', 'shot.png');
    const sizes = { '/repo/doc.pdf': 10_000_000, '/repo/shot.png': 10_000_000 };
    assert.equal(fileCard(ctx(facts(sizes)), pdf, 0).tooLarge, undefined, 'a large PDF');
    assert.equal(fileCard(ctx(facts(sizes)), png, 0).tooLarge, true, 'a large PNG');
    // A large PNG outside the folders or gone would show no thumbnail anyway.
    const outCard = fileCard(ctx(facts({ '/tmp/shot.png': 10_000_000 })), outPng, 0);
    assert.equal(outCard.tooLarge, undefined);
    assert.equal(outCard.outside, true);
    const goneSource = fileSource({
      type: 'resource_link',
      uri: 'file:///repo/shot.png',
      name: 'shot.png',
      size: 10_000_000,
    })!;
    const gone = fileCard(ctx(facts({ '/repo/shot.png': null })), goneSource, 0);
    assert.equal(gone.tooLarge, undefined);
    assert.equal(gone.missing, true);
    // Embedded: a large blob that is not an image is never inlined; a large image blob is flagged.
    const blob = 'A'.repeat(2000);
    const zip = fileSource({
      type: 'resource',
      resource: { uri: 'file:///a.zip', mimeType: 'application/zip', blob },
    })!;
    assert.equal(fileCard(ctx(facts({})), zip, 0).tooLarge, undefined, 'a large zip blob');
    const image = fileSource({ type: 'image', mimeType: 'image/png', data: blob })!;
    const imageCard = fileCard(ctx(facts({})), image, 0);
    assert.equal(imageCard.tooLarge, true, 'a large embedded image');
    assert.equal(imageCard.image?.key, undefined);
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
          status: 'in_progress',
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
    const report = 'file:/repo/out/report.md';
    assert.equal(cards[1]?.ref, report);
    const found = fileCardSource(ctx, node, tool.id, 1, report);
    assert.ok(found && found !== 'changed');
    assert.equal(found.source.kind, 'file');
    assert.equal(found.confirmKey, `${tool.id}/${report}`);
    const sent = fileCardSource(ctx, node, files.id, 0, report);
    assert.ok(sent && sent !== 'changed');
    assert.deepEqual(sent.roots, ['/repo']);
    assert.equal(fileCardSource(ctx, node, tool.id, 1, 'file:/repo/other.md'), 'changed');
    assert.equal(
      fileCardSource(ctx, node, tool.id, 1, '/repo/out/report.md'),
      'changed',
      'kind is part of it',
    );
    assert.equal(
      fileCardSource(ctx, node, files.id, 1, report),
      'changed',
      'no such card in the item',
    );
    assert.equal(fileCardSource(ctx, node, 'nope', 0, report), undefined, 'no such item');
  });

  test('a yes to an outside file is kept per item and path, not per card position (#210)', () => {
    const store = newStore();
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images: new ImageRegistry(),
      fileFacts: facts({}),
    };
    const link = (file: string) => ({
      type: 'content',
      content: { type: 'resource_link', uri: pathToFileURL(file).href, name: path.basename(file) },
    });
    const call = (file: string, replace: boolean) => ({
      type: 'ToolCallUpsert' as const,
      toolCallId: 'c1',
      replace,
      patch: { title: 'read', status: 'completed' as const, content: [link(file)], locations: [] },
    });
    store.apply('s', [call('/outside/a.txt', true)]);
    const card = () => {
      const tool = chatItems(ctx, store.get('s')!).find((i) => i.kind === 'tool');
      assert.ok(tool?.kind === 'tool');
      const c = tool.blocks.flatMap((b) => (b.type === 'file' ? [b.card] : []))[0];
      assert.ok(c);
      return { id: tool.id, card: c };
    };
    // The user agrees to open card 0, as the panel remembers it.
    const shown = card();
    assert.equal(shown.card.outside, true);
    const confirmed = new Set<string>();
    const first = fileCardSource(ctx, store.get('s')!, shown.id, 0, shown.card.ref);
    assert.ok(first && first !== 'changed');
    confirmed.add(first.confirmKey);
    // The agent replaces the content: card 0 now points to another outside file.
    store.apply('s', [call('/outside/b.txt', false)]);
    assert.equal(
      fileCardSource(ctx, store.get('s')!, shown.id, 0, shown.card.ref),
      'changed',
      'a click sent for the old card is refused',
    );
    const replaced = card();
    assert.equal(replaced.id, shown.id, 'same item');
    const second = fileCardSource(ctx, store.get('s')!, replaced.id, 0, replaced.card.ref);
    assert.ok(second && second !== 'changed');
    assert.equal(second.source.kind === 'file' && second.source.path, '/outside/b.txt');
    assert.equal(confirmed.has(second.confirmKey), false, 'opening the new file asks again');
    // Back to the first file: the yes still holds.
    store.apply('s', [call('/outside/a.txt', false)]);
    const back = fileCardSource(ctx, store.get('s')!, shown.id, 0, shown.card.ref);
    assert.ok(back && back !== 'changed');
    assert.equal(confirmed.has(back.confirmKey), true);
  });

  test('browser screenshots: after their own call, never a send_file one; dropped when a replay lacks it (review)', () => {
    const store = newStore();
    const call = (id: string, title: string) => ({
      type: 'ToolCallUpsert' as const,
      toolCallId: id,
      replace: true,
      patch: { title, status: 'in_progress' as const, content: [], locations: [] },
    });
    const shot = { type: 'image', mimeType: 'image/png', data: 'YWJj' };
    store.apply('s', [
      call('send', 'mcp__sunbeam__send_file'),
      call('shot', 'mcp__sunbeam__screenshot_page'),
    ]);
    store.addSentFiles('s', [shot], 'Browser screenshot', { screenshot: true });
    store.addSentFiles('s', [LINK]);
    const anchors = () =>
      store
        .get('s')!
        .transcript.flatMap((t) =>
          t.kind === 'files' ? [`${t.afterToolCallId}:${t.screenshot ?? false}`] : [],
        );
    assert.deepEqual(anchors(), ['send:false', 'shot:true']);
    // The cache keeps no screenshot data.
    const cached = cacheSnapshot(store.get('s')!, 10).items.find(
      (t) => t.kind === 'files' && t.screenshot,
    );
    assert.ok(cached?.kind === 'files');
    assert.deepEqual(cached.files, [{ type: 'image', mimeType: 'image/png', bytes: 3 }]);
    // A replay after /clear brings neither call back: the send_file item stays (at the end), the screenshot goes.
    store.beginReconnect('s', 'replay');
    store.apply('s', [{ type: 'MessageChunk', role: 'user', messageId: 'u', text: 'new' }]);
    store.endReplay('s', true);
    assert.deepEqual(anchors(), ['send:false']);
  });

  test('send_file items survive a history replay, back after their tool call', () => {
    const store = newStore();
    const tool = {
      type: 'ToolCallUpsert' as const,
      toolCallId: 'c1',
      replace: true,
      patch: { title: 'send_file', status: 'in_progress' as const, content: [], locations: [] },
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
    // The second send had no send_file call of its own in flight: it went to the end, and stays there.
    assert.deepEqual(kinds, ['message', 'toolCall', 'files:', 'message', 'files:second']);
    // The transcript cache keeps them.
    assert.equal(
      cacheSnapshot(store.get('s')!, 10).items.filter((t) => t.kind === 'files').length,
      2,
    );
  });

  test('a replaced embedded file with the same name is refused; a removed card is reported (#210)', () => {
    const store = newStore();
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images: new ImageRegistry(),
      fileFacts: facts({}),
    };
    const embedded = (text: string) => ({
      type: 'content',
      content: {
        type: 'resource',
        resource: { uri: 'file:///tmp/report.md', mimeType: 'text/markdown', text },
      },
    });
    const call = (content: unknown[], replace: boolean) => ({
      type: 'ToolCallUpsert' as const,
      toolCallId: 'c1',
      replace,
      patch: { title: 'write', status: 'completed' as const, content, locations: [] },
    });
    const firstCard = (): { id: string; card: FileCardView | undefined } => {
      const tool = chatItems(ctx, store.get('s')!).find((i) => i.kind === 'tool');
      assert.ok(tool?.kind === 'tool');
      const card = tool.blocks.flatMap((b) => (b.type === 'file' ? [b.card] : []))[0];
      return { id: tool.id, card };
    };
    store.apply('s', [call([embedded('# One')], true)]);
    const shown = firstCard();
    assert.ok(shown.card);
    assert.equal(shown.card.name, 'report.md');
    const before = fileCardSource(ctx, store.get('s')!, shown.id, 0, shown.card.ref);
    assert.ok(before && before !== 'changed');
    assert.equal(before.source.kind === 'embedded' && before.source.text, '# One');
    // Same name, other content: a click on the card that was shown is refused.
    store.apply('s', [call([embedded('# Two')], false)]);
    const replaced = firstCard();
    assert.ok(replaced.card);
    assert.equal(replaced.card.name, 'report.md');
    assert.notEqual(replaced.card.ref, shown.card.ref);
    assert.equal(fileCardSource(ctx, store.get('s')!, shown.id, 0, shown.card.ref), 'changed');
    const after = fileCardSource(ctx, store.get('s')!, replaced.id, 0, replaced.card.ref);
    assert.ok(after && after !== 'changed');
    assert.equal(after.source.kind === 'embedded' && after.source.text, '# Two');
    // The same content again resolves to the same reference.
    assert.equal(firstCard().card?.ref, replaced.card.ref);
    // An update that removes the card: the click is reported as changed, not dropped silently.
    store.apply('s', [call([], false)]);
    assert.equal(firstCard().card, undefined);
    assert.equal(fileCardSource(ctx, store.get('s')!, shown.id, 0, replaced.card.ref), 'changed');
  });

  test('webview fileAction messages are validated', () => {
    assert.deepEqual(
      parseWebviewMessage({
        type: 'fileAction',
        itemId: 'i1',
        index: 0,
        ref: '/a',
        action: 'saveAs',
      }),
      {
        type: 'fileAction',
        itemId: 'i1',
        index: 0,
        ref: '/a',
        action: 'saveAs',
      },
    );
    assert.equal(
      parseWebviewMessage({
        type: 'fileAction',
        itemId: 'i1',
        index: 0,
        ref: '/a',
        action: 'openDefault',
      })?.type,
      'fileAction',
      'Open in Default App (#189)',
    );
    for (const bad of [
      { type: 'fileAction', itemId: 'i1', index: 0, ref: '/a', action: 'delete' },
      { type: 'fileAction', itemId: 'i1', index: 0.5, ref: '/a', action: 'open' },
      { type: 'fileAction', index: 0, ref: '/a', action: 'open' },
      { type: 'fileAction', itemId: 'i1', index: 0, action: 'open' },
    ])
      assert.equal(parseWebviewMessage(bad), undefined);
  });

  test('safe file names for temporary copies and Save As', () => {
    assert.equal(safeFileName('../../etc/passwd'), 'passwd');
    assert.equal(safeFileName('a:b?.png'), 'a_b_.png');
    assert.equal(safeFileName('..'), 'file');
    assert.equal(safeFileName('.hidden'), 'hidden');
  });
  test('send_file anchors only to a pending send_file call of the current turn, not used yet (review)', () => {
    const store = newStore();
    const call = (id: string, title: string, status: 'pending' | 'in_progress' | 'completed') => ({
      type: 'ToolCallUpsert' as const,
      toolCallId: id,
      replace: true,
      patch: {
        title,
        status,
        content: [],
        locations: [],
        ...(title === 'grep' ? { rawInput: { q: 'send_file' } } : {}),
      },
    });
    const kinds = () =>
      store
        .get('s')!
        .transcript.map((t) =>
          t.kind === 'toolCall'
            ? t.toolCallId
            : t.kind === 'files'
              ? `files>${t.afterToolCallId ?? 'end'}`
              : t.kind,
        );
    // An earlier turn's send_file call.
    store.apply('s', [
      { type: 'MessageChunk', role: 'user', messageId: 'u1', text: 'one' },
      call('old', 'mcp__sunbeam__send_file', 'in_progress'),
    ]);
    store.recordTurnEnd('s', 'end_turn');
    // This turn: a shell call that mentions send_file in its input, no send_file call yet.
    store.apply('s', [
      { type: 'MessageChunk', role: 'user', messageId: 'u2', text: 'two' },
      call('grep', 'grep', 'in_progress'),
    ]);
    store.addSentFiles('s', [LINK]);
    assert.equal(kinds().at(-1), 'files>end', 'not after the old call, nor after a mention');
    // Now the current call: the files go after it; a second send for the same call does not reuse it.
    store.apply('s', [call('new', 'Send file to the user', 'in_progress')]);
    store.addSentFiles('s', [LINK], 'a');
    store.addSentFiles('s', [LINK], 'b');
    const k = kinds();
    assert.equal(k[k.indexOf('new') + 1], 'files>new');
    assert.equal(k.at(-1), 'files>end');
    // A completed call is not anchored to.
    store.apply('s', [call('done', 'send_file', 'completed')]);
    store.addSentFiles('s', [LINK]);
    assert.equal(kinds().at(-1), 'files>end');
  });

  test('text-only consumers keep linked and embedded files (review)', () => {
    const blocks = [
      { type: 'text', text: 'See ' },
      LINK,
      { type: 'text', text: ' and ' },
      { type: 'resource', resource: { uri: 'file:///x.txt', text: 'BODY' } },
    ];
    assert.equal(blocksPlainText(blocks), 'See [report.md](file:///repo/out/report.md) and BODY');
    const events = createV1Adapter(new MemoryLogger()).adapt({
      sessionUpdate: 'agent_message_chunk',
      content: blocks[1],
    });
    const store = newStore();
    store.apply('s', [
      { type: 'MessageChunk', role: 'user', messageId: 'u', text: 'go' },
      ...events,
      { type: 'MessageChunk', role: 'agent', text: ' done' },
    ]);
    assert.equal(
      lastReply(store.getSession('s')!),
      '[report.md](file:///repo/out/report.md) done',
      'delegate and temporary-run replies keep the link',
    );
  });

  test('card split points: block boundaries, never inside a fence (review)', () => {
    assert.equal(blockBoundary('Para.\n\nNext', 7), 7, 'after a blank line stays');
    assert.equal(
      blockBoundary('See  and more.\n\nNext', 4),
      14,
      'mid-paragraph: end of the paragraph',
    );
    const fenced = 'Code:\n\n```ts\nconst a = 1;\n';
    const text = `${fenced}const b = 2;\n\`\`\`\n\nAfter`;
    assert.equal(
      text.slice(0, blockBoundary(text, fenced.length)),
      `${fenced}const b = 2;\n\`\`\``,
    );
    assert.equal(blockBoundary('```\nopen', 4), 8, 'an unclosed fence: the end');
    assert.equal(blockBoundary('- a\n- b\n\nx', 4), 7, 'not between list items');
    assert.equal(blockBoundary('abc', 99), 3);
  });

  test('embedded content goes to a private folder, created exclusively, removed on dispose (review)', async () => {
    const file = await writeEmbedded(Buffer.from('hi'), '../evil/notes.md');
    try {
      assert.equal(path.basename(file), 'notes.md');
      const dir = path.dirname(path.dirname(file));
      assert.match(path.basename(dir), /^sunbeam-files-.{6}$/, 'an mkdtemp folder');
      assert.equal((await fs.stat(dir)).mode & 0o077, 0, 'owner only');
      assert.equal(
        await writeEmbedded(Buffer.from('hi'), 'notes.md'),
        file,
        'same content: same file',
      );
      await disposeEmbeddedFiles();
      await assert.rejects(fs.stat(dir));
    } finally {
      await disposeEmbeddedFiles();
    }
  });

  test('the same content written twice at once is never seen half-written (#145 review)', async () => {
    const bytes = Buffer.alloc(4 * 1024 * 1024, 7);
    try {
      const files = await Promise.all([1, 2, 3].map(() => writeEmbedded(bytes, 'big.bin')));
      assert.equal(new Set(files).size, 1, 'one file');
      for (const f of files) assert.equal((await fs.stat(f)).size, bytes.length, 'complete');
      const names = await fs.readdir(path.dirname(files[0]!));
      assert.deepEqual(names, ['big.bin'], 'no temp files left');
    } finally {
      await disposeEmbeddedFiles();
    }
  });

  test('opened chat images go to the private folder, not a shared temp path (#145)', async () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const shared = path.join(os.tmpdir(), 'sunbeam-images');
    try {
      const file = await writeChatImage('image/PNG', png);
      assert.ok(file);
      assert.equal(path.extname(file), '.png');
      assert.ok(!file.startsWith(shared + path.sep), 'not the old shared folder');
      const dir = path.dirname(path.dirname(file));
      assert.match(path.basename(dir), /^sunbeam-files-.{6}$/, 'an mkdtemp folder');
      assert.equal((await fs.stat(dir)).mode & 0o077, 0, 'owner only');
      assert.deepEqual(await fs.readFile(file), Buffer.from(png, 'base64'));
      assert.equal(await writeChatImage('image/png', png), file, 'same image: same file');
      assert.equal(await writeChatImage('text/html', png), undefined, 'not an accepted image type');
      assert.equal(await writeChatImage('image/png', '***'), undefined, 'not base64');
    } finally {
      await disposeEmbeddedFiles();
    }
  });

  test('thumbnail cache: no endless re-render above its size, keyed by folders (review)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-thumbs-'));
    try {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      );
      const files: string[] = [];
      for (let i = 0; i < 70; i++) {
        // Distinct content per file, so each has its own key.
        const f = path.join(dir, `shot${i}.png`);
        await fs.writeFile(f, Buffer.concat([png, Buffer.from([i])]));
        files.push(f);
      }
      let changes = 0;
      const cache = new FileFactsCache(
        () => changes++,
        new ImageRegistry(),
        () => 0,
      );
      const settle = () => new Promise((r) => setTimeout(r, 50));
      const render = () =>
        files.map((f) => (cache.stat(f) ? cache.thumbnail(f, [dir], 1e6) : undefined));
      render();
      await settle();
      render();
      await settle();
      assert.equal(render().filter(Boolean).length, 70, 'every shown thumbnail is kept');
      // Rendering again (as onChange does) settles: nothing new, no more changes.
      const before = changes;
      for (let i = 0; i < 3; i++) {
        render();
        await settle();
      }
      assert.equal(changes, before, 'no re-render loop');
      // Another session whose folders do not contain the file gets no cached thumbnail from this one.
      assert.equal(cache.thumbnail(files[0]!, ['/elsewhere'], 1e6), undefined);
      await settle();
      assert.equal(cache.thumbnail(files[0]!, ['/elsewhere'], 1e6), undefined, 'refused outside');
      assert.ok(cache.thumbnail(files[0]!, [dir], 1e6), 'still shown where it is inside');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  test('a thumbnail that left the cache while its data is still registered is shown, not missed (review)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-thumbs-'));
    try {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      );
      const files: string[] = [];
      for (let i = 0; i < 70; i++) {
        const f = path.join(dir, `shot${i}.png`);
        await fs.writeFile(f, Buffer.concat([png, Buffer.from([i])]));
        files.push(f);
      }
      let clock = 0;
      const registry = new ImageRegistry();
      const cache = new FileFactsCache(
        () => undefined,
        registry,
        () => clock,
      );
      const settle = () => new Promise((r) => setTimeout(r, 50));
      for (const f of files) cache.stat(f);
      await settle();
      const first = cache.thumbnail(files[0]!, [dir], 1e6);
      assert.equal(first, undefined, 'read first');
      await settle();
      const key = cache.thumbnail(files[0]!, [dir], 1e6);
      assert.ok(key);
      // Something else holds the same data (a chat item), so the registry keeps it after the cache lets go.
      const holder = {
        type: 'image',
        mimeType: 'image/png',
        data: Buffer.concat([png, Buffer.from([0])]).toString('base64'),
      };
      assert.equal(registry.key(holder), key);
      // Time passes and the other 69 are read: the first leaves the cache.
      clock = 10 * 60_000;
      for (const f of files.slice(1)) cache.thumbnail(f, [dir], 1e6);
      await settle();
      // The chat renders its item again, which registers its block (#356): the registry holds one block per content
      // weakly, and that was the cache's own copy, which may be collected once the cache lets go of it.
      assert.equal(registry.key(holder), key);
      assert.equal(cache.thumbnail(files[0]!, [dir], 1e6), key, 'shown at once');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  test('send_file previews (#241): which types, and only inside the folders within the limit', () => {
    assert.equal(previewKind('shot.PNG', undefined), 'image');
    assert.equal(previewKind('README.md', undefined), 'markdown');
    assert.equal(previewKind('notes', 'text/markdown'), 'markdown');
    assert.equal(previewKind('main.ts', undefined), 'text');
    assert.equal(previewKind('run.log', undefined), 'text');
    assert.equal(previewKind('data', 'application/json'), 'text');
    assert.equal(previewKind('page.html', undefined), 'html', '#243');
    assert.equal(previewKind('page.HTM', undefined), 'html');
    assert.equal(previewKind('page', 'text/html'), 'html');
    assert.equal(previewKind('logo.svg', undefined), undefined, 'SVG is not part of #243');
    assert.equal(previewKind('logo', 'image/svg+xml'), undefined);
    assert.equal(previewKind('report.pdf', undefined), undefined, 'PDF is #242');
    assert.equal(previewKind('bundle.zip', undefined), undefined);
    // Secret-bearing files keep only the card (#241 review), whatever their MIME type.
    for (const name of [
      '.env',
      '.env.local',
      'prod.env',
      '.envrc',
      '.npmrc',
      '.netrc',
      'credentials.json',
      'id_ed25519',
      'server.key',
      'cert.pem',
    ])
      assert.equal(previewKind(name, 'text/plain'), undefined, name);
    assert.equal(previewKind('environment.ts', undefined), 'text', 'not a secret by name');

    const link = (file: string) =>
      fileSource({ type: 'resource_link', uri: fileUri(file), name: path.basename(file) })!;
    const A = abs('repo', 'out', 'a.md');
    const X = abs('repo', 'src', 'x.ts');
    const OUT = abs('tmp', 'a.md');
    const SHOT = abs('repo', 'shot.png');
    const PDF = abs('repo', 'r.pdf');
    const md = link(A);
    const ts = link(X);
    const out = link(OUT);
    const texts = {
      [A]: { text: '# Hi', truncated: false },
      [X]: { text: 'let x = 1;', truncated: true },
      [OUT]: { text: 'secret', truncated: false },
    };
    const reads: string[] = [];
    const sizes = { [A]: 4, [X]: 10, [OUT]: 6 };
    const ctx = (
      preview: boolean,
      f = facts(sizes, {}, new Set(), [], texts, reads),
    ): Parameters<typeof fileCard>[0] => ({
      roots: [abs('repo')],
      limitBytes: 1000,
      facts: f,
      preview,
    });

    const card = fileCard(ctx(true), md, 0);
    assert.equal(card.preview, 'markdown');
    assert.equal(card.text, '# Hi');
    assert.equal(card.truncated, undefined);
    const code = fileCard(ctx(true), ts, 0);
    assert.equal(code.preview, 'text');
    assert.equal(code.truncated, true);

    // Not a send_file card: no preview, no read (#187 behavior).
    reads.length = 0;
    const plain = fileCard(ctx(false), md, 0);
    assert.equal(plain.preview, undefined);
    assert.equal(plain.text, undefined);
    assert.deepEqual(reads, []);

    // Outside the folders: card only, nothing read, not even a stat (#209).
    const stats: string[] = [];
    const outCard = fileCard(ctx(true, facts(sizes, {}, new Set(), stats, texts, reads)), out, 0);
    assert.equal(outCard.outside, true);
    assert.equal(outCard.text, undefined);
    assert.deepEqual(reads, [], 'no text read outside');
    assert.deepEqual(stats, [], 'no stat outside');

    // Over the limit: flagged, nothing read.
    const big = fileCard(ctx(true, facts({ [A]: 5000 }, {}, undefined, [], texts, reads)), md, 0);
    assert.equal(big.tooLarge, true);
    assert.equal(big.text, undefined);
    assert.deepEqual(reads, [], 'no text read over the limit');
    // A large text file on a card that is not a send_file card is not flagged (#211).
    assert.equal(fileCard(ctx(false, facts({ [A]: 5000 })), md, 0).tooLarge, undefined);

    // Missing: card only.
    const gone = fileCard(ctx(true, facts({ [A]: null }, {}, undefined, [], texts, reads)), md, 0);
    assert.equal(gone.missing, true);
    assert.equal(gone.text, undefined);
    assert.deepEqual(reads, []);

    // Not yet stat-ed: nothing read until the size is known.
    const unknown = fileCard(ctx(true, facts({}, {}, undefined, [], texts, reads)), md, 0);
    assert.equal(unknown.text, undefined);
    assert.deepEqual(reads, []);

    // An image keeps its thumbnail, marked as a preview; other types keep only the card.
    const png = link(SHOT);
    const shot = fileCard(ctx(true, facts({ [SHOT]: 10 }, { [SHOT]: 'k' })), png, 0);
    assert.equal(shot.preview, 'image');
    assert.equal(shot.image?.key, 'k');
    const pdf = fileCard(ctx(true, facts({ [PDF]: 10 })), link(PDF), 0);
    assert.equal(pdf.preview, undefined);
    assert.equal(pdf.text, undefined);
  });

  test('send_file HTML previews (#243): the text, and local images inside the folders by src', () => {
    assert.deepEqual(
      htmlImageSources(
        `<IMG alt=x SRC="chart.png"><img src='img/a&amp;b.png'><img src=c.gif>
         <img src="chart.png"><img src="https://x.test/r.png"><img src="//x.test/r.png">
         <img src="data:image/png;base64,AA"><img src="/abs.png"><img src="file:///etc/x.png">
         <img alt="no src"><img src="">`,
      ),
      ['chart.png', 'img/a&b.png', 'c.gif'],
      'relative sources only, decoded, without repeats',
    );
    // Trimmed, as the webview reads `src`; images the preview never shows are not counted (#243 review).
    assert.deepEqual(
      htmlImageSources(
        `<img src=" spaced.png "><!-- <img src="comment.png"> --><template><img src="t.png"></template>
         <script>"<img src='s.png'>"</script><noscript><img src="n.png"></noscript><title><img src=x.png></title>
         <img src="after.png"><!-- unclosed <img src="tail.png">`,
      ),
      ['spaced.png', 'after.png'],
    );
    // Quoted attribute values are read whole; tags that only start like a hidden one hide nothing (#243 review).
    assert.deepEqual(
      htmlImageSources(
        `<img alt="a -> b" src="gt.png"><img alt="see src=wrong.png" src="right.png">
         <img alt="<!-- not a comment" src="q.png"><style-guide></style-guide><script-loader>
         <img src=unquoted.png/><img-like src="no.png"><img src="first.png" src="second.png">`,
      ),
      ['gt.png', 'right.png', 'q.png', 'unquoted.png/', 'first.png'],
    );

    const HTML = abs('repo', 'out', 'page.html');
    const CHART = abs('repo', 'out', 'chart.png');
    const SUB = abs('repo', 'out', 'img', 'a b.png');
    const UP = abs('repo', 'logo.png');
    const AWAY = abs('elsewhere', 'x.png');
    const BIG = abs('repo', 'out', 'big.png');
    const relAway = path.relative(path.dirname(HTML), AWAY).split(path.sep).join('/');
    const html = [
      '<img src=" chart.png?v=1 ">',
      '<img src="img/a%20b.png">',
      '<img src="../logo.png">',
      `<img src="${relAway}">`,
      '<img src="big.png">',
      '<img src="notes.txt">',
      '<img src="https://x.test/r.png">',
    ].join('');
    const link = fileSource({ type: 'resource_link', uri: fileUri(HTML), name: 'page.html' })!;
    const sizes = {
      [HTML]: html.length,
      [CHART]: 30,
      [SUB]: 30,
      [UP]: 30,
      [AWAY]: 30,
      [BIG]: 5000,
    };
    const thumbs = { [CHART]: 'k1', [SUB]: 'k2', [UP]: 'k3', [AWAY]: 'k4', [BIG]: 'k5' };
    const stats: string[] = [];
    const ctx = (budget?: PreviewBudget): Parameters<typeof fileCard>[0] => ({
      roots: [abs('repo')],
      limitBytes: 1000,
      facts: facts(sizes, thumbs, undefined, stats, { [HTML]: { text: html, truncated: false } }),
      preview: true,
      ...(budget ? { budget } : {}),
    });
    const card = fileCard(ctx(), link, 0);
    assert.equal(card.preview, 'html');
    assert.equal(card.text, html);
    assert.deepEqual(
      card.htmlImages,
      { 'chart.png?v=1': 'k1', 'img/a%20b.png': 'k2', '../logo.png': 'k3' },
      'inside the folders and within the limit only',
    );
    assert.ok(!stats.includes(AWAY), 'nothing outside the folders is looked at');
    assert.deepEqual(chatImageKeysOfCard(card), ['k1', 'k2', 'k3'], 'their data is sent');

    // Images take from the preview budget after the text; one that does not fit shows as missing, without making
    // the budget sticky: later previews still get what is left (#243 review).
    const tight = new PreviewBudget(html.length + 40 + 40 + 10);
    assert.deepEqual(fileCard(ctx(tight), link, 0).htmlImages, {
      'chart.png?v=1': 'k1',
      'img/a%20b.png': 'k2',
    });
    assert.equal(tight.take(10), true, 'the rest is still there');
    assert.equal(fileCard(ctx(new PreviewBudget(html.length)), link, 0).htmlImages, undefined);

    // At most HTML_PREVIEW_MAX_IMAGES images.
    const many = Array.from({ length: HTML_PREVIEW_MAX_IMAGES + 4 }, (_, i) => `i${String(i)}.png`);
    const manyHtml = many.map((src) => `<img src="${src}">`).join('');
    const manyFacts = facts(
      {
        [HTML]: manyHtml.length,
        ...Object.fromEntries(many.map((m) => [abs('repo', 'out', m), 4])),
      },
      Object.fromEntries(many.map((m) => [abs('repo', 'out', m), m])),
      undefined,
      [],
      { [HTML]: { text: manyHtml, truncated: false } },
    );
    const capped = fileCard(
      { roots: [abs('repo')], limitBytes: 1000, facts: manyFacts, preview: true },
      link,
      0,
    );
    assert.equal(Object.keys(capped.htmlImages ?? {}).length, HTML_PREVIEW_MAX_IMAGES);

    // Images whose size is not known yet take their places, and nothing past them is read (#243 review).
    const reads: string[] = [];
    const pending: FileFacts = {
      ...facts({ [HTML]: manyHtml.length }, {}, undefined, [], {
        [HTML]: { text: manyHtml, truncated: false },
      }),
      thumbnail: (p) => {
        reads.push(p);
        return undefined;
      },
    };
    const cold = fileCard(
      { roots: [abs('repo')], limitBytes: 1000, facts: pending, preview: true },
      link,
      0,
    );
    assert.equal(cold.htmlImages, undefined);
    assert.deepEqual(reads, [], 'nothing is read before its size is known');
    // Missing images do not take places, but at most HTML_PREVIEW_MAX_LOOKUPS paths are looked at.
    const lots = Array.from(
      { length: HTML_PREVIEW_MAX_LOOKUPS * 3 },
      (_, i) => `m${String(i)}.png`,
    );
    const lotsHtml = lots.map((src) => `<img src="${src}">`).join('');
    const looked: string[] = [];
    const missing = facts(
      {
        [HTML]: lotsHtml.length,
        ...Object.fromEntries(lots.map((m) => [abs('repo', 'out', m), null])),
      },
      {},
      undefined,
      looked,
      { [HTML]: { text: lotsHtml, truncated: false } },
    );
    fileCard({ roots: [abs('repo')], limitBytes: 100_000, facts: missing, preview: true }, link, 0);
    assert.equal(looked.filter((p) => p !== HTML).length, HTML_PREVIEW_MAX_LOOKUPS);

    // Embedded HTML is previewed without images (nothing to resolve them against).
    const embedded = fileCard(
      { roots: [abs('repo')], limitBytes: 1000, preview: true },
      { kind: 'embedded', name: 'page.html', mimeType: 'text/html', text: '<img src="chart.png">' },
      0,
    );
    assert.equal(embedded.preview, 'html');
    assert.equal(embedded.text, '<img src="chart.png">');
    assert.equal(embedded.htmlImages, undefined);
  });

  test('send_file items preview their files; tool call cards do not (#241)', () => {
    const repo = abs('repo');
    const store = newStore(repo);
    const report = path.join(repo, 'out', 'report.md');
    const link = { type: 'resource_link', uri: fileUri(report), name: 'report.md' };
    const texts = { [report]: { text: '# Report', truncated: false } };
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images: new ImageRegistry(),
      fileFacts: facts({ [report]: 8 }, {}, undefined, [], texts),
    };
    store.apply('s', [
      {
        type: 'ToolCallUpsert',
        toolCallId: 'c1',
        replace: true,
        patch: {
          title: 'Read',
          status: 'completed',
          content: [{ type: 'content', content: link }],
          locations: [],
        },
      },
    ]);
    assert.ok(store.addSentFiles('s', [link]));
    const items = chatItems(ctx, store.get('s')!);
    const tool = items.find((i) => i.kind === 'tool');
    assert.ok(tool?.kind === 'tool');
    const toolCard = tool.blocks.flatMap((b) => (b.type === 'file' ? [b.card] : []))[0];
    assert.equal(toolCard?.preview, undefined);
    assert.equal(toolCard?.text, undefined);
    const files = items.find((i) => i.kind === 'files');
    assert.ok(files?.kind === 'files');
    assert.equal(files.files[0]?.preview, 'markdown');
    assert.equal(files.files[0].text, '# Report');
  });

  test('preview budget: sticky, per item within the chat (#241 review)', () => {
    const chat = new PreviewBudget(100);
    const item = new PreviewBudget(70, chat);
    assert.equal(item.take(60), true);
    assert.equal(item.take(20), false, 'over the item budget');
    assert.equal(item.take(5), false, 'sticky: nothing after it either');
    const next = new PreviewBudget(70, chat);
    assert.equal(next.take(30), true, 'the chat still has 40');
    assert.equal(next.take(20), false, 'over the chat budget');
    assert.equal(new PreviewBudget(70, chat).take(1), false, 'sticky for the chat too');
    // tryTake (#243 review): takes from both when it fits; when not, nothing is taken and nothing becomes sticky.
    const chat2 = new PreviewBudget(100);
    const item2 = new PreviewBudget(70, chat2);
    assert.equal(item2.tryTake(80), false, 'over the item budget');
    assert.equal(item2.tryTake(60), true, 'not sticky');
    assert.equal(new PreviewBudget(70, chat2).tryTake(50), false, 'over the chat budget');
    assert.equal(new PreviewBudget(70, chat2).take(40), true, 'the chat kept its 40');
    assert.ok(PREVIEW_ITEM_MAX_CHARS >= 2 * PREVIEW_TEXT_MAX_BYTES, 'two full previews fit');
    assert.ok(PREVIEW_CHAT_MAX_CHARS >= PREVIEW_ITEM_MAX_CHARS);
  });

  test('send_file previews: the newest get the chat budget; nothing past it is read (#241 review)', () => {
    const repo = abs('repo');
    const store = newStore(repo);
    const size = 250 * 1024;
    const sizes: Record<string, number> = {};
    const texts: Record<string, { text: string; truncated: boolean }> = {};
    const reads: string[] = [];
    const sent = (name: string) => {
      const file = path.join(repo, name);
      sizes[file] = size;
      texts[file] = { text: name, truncated: false };
      return { type: 'resource_link', uri: fileUri(file), name };
    };
    // Oldest first; each item 500 KB (within its 512 KB), two of them fill most of the chat's 1 MB.
    assert.ok(store.addSentFiles('s', [sent('old1.txt'), sent('old2.txt')]));
    assert.ok(store.addSentFiles('s', [sent('mid1.txt'), sent('mid2.txt')]));
    assert.ok(store.addSentFiles('s', [sent('new1.txt'), sent('new2.txt')]));
    const ctx: ChatContext = {
      store,
      harnessDisplayName: () => 'Mock',
      images: new ImageRegistry(),
      fileFacts: facts(sizes, {}, undefined, [], texts, reads),
    };
    const items = chatItems(ctx, store.get('s')!).flatMap((i) => (i.kind === 'files' ? [i] : []));
    assert.deepEqual(
      items.map((i) => i.files.map((c) => c.text ?? (c.previewOmitted ? 'omitted' : '-'))),
      [
        ['omitted', 'omitted'],
        ['mid1.txt', 'mid2.txt'],
        ['new1.txt', 'new2.txt'],
      ],
    );
    assert.deepEqual(
      reads.map((r) => path.basename(r)).sort(),
      ['mid1.txt', 'mid2.txt', 'new1.txt', 'new2.txt'],
      'the omitted ones are not read',
    );
  });

  test('preview text cache: a file replaced with its time kept is read again (#241 review)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-previews-size-'));
    try {
      const file = path.join(dir, 'a.txt');
      await fs.writeFile(file, 'abc');
      const time = new Date('2026-01-01T00:00:00Z');
      await fs.utimes(file, time, time);
      let now = 0;
      const cache = new FileFactsCache(
        () => undefined,
        new ImageRegistry(),
        () => now,
      );
      const settle = () => new Promise((r) => setTimeout(r, 50));
      cache.stat(file);
      await settle();
      cache.text(file, [dir], 1e7);
      await settle();
      assert.equal(cache.text(file, [dir], 1e7)?.text, 'abc');
      await fs.writeFile(file, 'abcdef');
      await fs.utimes(file, time, time);
      now += 60_000; // the stat is stale
      cache.stat(file);
      await settle();
      cache.text(file, [dir], 1e7);
      await settle();
      assert.equal(cache.text(file, [dir], 1e7)?.text, 'abcdef');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('preview text cache: bounded in size, and no re-render loop when more is in use (#241 review)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-previews-bound-'));
    try {
      const files: string[] = [];
      for (let i = 0; i < 40; i++) {
        const f = path.join(dir, `f${String(i)}.txt`);
        await fs.writeFile(f, String(i % 10).repeat(PREVIEW_TEXT_MAX_BYTES));
        files.push(f);
      }
      let changes = 0;
      // The clock stands still: every text is in use, as when one render shows them all.
      const cache = new FileFactsCache(
        () => changes++,
        new ImageRegistry(),
        () => 0,
      );
      const settle = () => new Promise((r) => setTimeout(r, 100));
      const render = () =>
        files.map((f) => (cache.stat(f) ? cache.text(f, [dir], 1e7) : undefined));
      render();
      await settle();
      for (let i = 0; i < 3; i++) {
        render();
        await settle();
      }
      const held = render().filter(Boolean).length;
      assert.ok(
        held <= (8 * 1024 * 1024) / PREVIEW_TEXT_MAX_BYTES,
        `at most 8 MB held (${String(held)})`,
      );
      assert.ok(held > 0);
      const before = changes;
      for (let i = 0; i < 3; i++) {
        render();
        await settle();
      }
      assert.equal(changes, before, 'texts evicted while in use do not re-render');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('preview text cache: reads inside the roots, cuts long files, refuses binary and outside (#241)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-previews-'));
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'sunbeam-previews-out-'));
    try {
      const small = path.join(dir, 'a.md');
      const long = path.join(dir, 'long.txt');
      const binary = path.join(dir, 'b.txt');
      const outside = path.join(other, 'c.md');
      const link = path.join(dir, 'link.md');
      await fs.writeFile(small, '\uFEFF# Title\nbody');
      // A multi-byte character straddles the cut: it is held back, not decoded as U+FFFD.
      await fs.writeFile(long, 'x'.repeat(PREVIEW_TEXT_MAX_BYTES - 1) + 'é' + 'tail');
      await fs.writeFile(binary, Buffer.from([0x41, 0x00, 0x42]));
      await fs.writeFile(outside, 'secret');
      const env = path.join(dir, '.env');
      const disguised = path.join(dir, 'notes.txt');
      await fs.writeFile(env, 'TOKEN=secret');
      let symlinked = true;
      try {
        await fs.symlink(outside, link);
        await fs.symlink(env, disguised);
      } catch {
        symlinked = false; // Windows without the privilege.
      }
      let changes = 0;
      const cache = new FileFactsCache(() => changes++, new ImageRegistry());
      const settle = () => new Promise((r) => setTimeout(r, 50));
      const files = [small, long, binary, ...(symlinked ? [link, disguised] : [])];
      const read = () => files.map((f) => (cache.stat(f) ? cache.text(f, [dir], 1e7) : undefined));
      read();
      await settle();
      read();
      await settle();
      const [a, l, b, s, d] = read();
      assert.deepEqual(a, { text: '# Title\nbody', truncated: false }, 'BOM dropped');
      assert.equal(l?.truncated, true);
      assert.equal(l.text, 'x'.repeat(PREVIEW_TEXT_MAX_BYTES - 1));
      assert.equal(b, undefined, 'binary is not shown');
      if (symlinked) {
        assert.equal(s, undefined, 'a symlink out of the roots is refused');
        assert.equal(d, undefined, 'a symlink to a secret file inside the roots is refused');
      }
      // The outside file itself, with its own folder not among the roots.
      cache.stat(outside);
      await settle();
      assert.equal(cache.text(outside, [dir], 1e7), undefined);
      await settle();
      assert.equal(cache.text(outside, [dir], 1e7), undefined, 'refused outside');
      // Over the limit: never read.
      assert.equal(cache.text(small, [dir], 4), undefined);
      // A file that grew after its stat (#241 review): only what the stat said, marked truncated.
      const grown = path.join(dir, 'grown.txt');
      await fs.writeFile(grown, 'abc');
      cache.stat(grown);
      await settle();
      await fs.appendFile(grown, 'é and more');
      assert.equal(cache.text(grown, [dir], 1e7), undefined, 'read started');
      await settle();
      assert.deepEqual(cache.text(grown, [dir], 1e7), { text: 'abc', truncated: true });
      // Rendering again settles: no more changes.
      const before = changes;
      read();
      await settle();
      assert.equal(changes, before, 'no re-render loop');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(other, { recursive: true, force: true });
    }
  });
});
