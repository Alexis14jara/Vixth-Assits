import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proto } from '@whiskeysockets/baileys';

import { buildHelpMessage, parseCommand } from '../src/commands.js';
import { extractFirstUrl, validatePlatformUrl } from '../src/downloader.js';
import {
  buildPublicityCaption,
  findPublicityImage,
  maybeSendPublicity,
  shouldSendPublicity,
} from '../src/publicity.js';
import {
  buildSoundStickerWrapper,
  installSoundStickerDecoder,
  installSoundStickerEncoder,
  readSoundSticker,
  SOUND_STICKER_BYTES,
  stickerAudio,
} from '../src/sound-sticker.js';
import { addStickerMetadata, inspectWebp, readStickerMetadata } from '../src/webp.js';

function createMinimalVp8lWebp(width = 512, height = 512) {
  // Cabecera mínima VP8L (5 bytes bitstream header + 1 byte dummy) para pruebas unitarias de RIFF/EXIF
  const vp8l = Buffer.alloc(6);
  vp8l[0] = 0x2f; // signature byte VP8L
  const bits = ((height - 1) << 14) | (width - 1);
  vp8l.writeUInt32LE(bits >>> 0, 1);

  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8L', 0, 'ascii');
  chunkHeader.writeUInt32LE(vp8l.length, 4);

  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, vp8l]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

test('buildHelpMessage primero se presenta y luego muestra la guía', () => {
  const msg = buildHelpMessage();
  const introIdx = msg.indexOf('Vixth Assist');
  const creatorIdx = msg.indexOf('NovinhoDev');
  const igIdx = msg.indexOf('novinho.dev');
  const guideIdx = msg.indexOf('.sts');

  assert.ok(introIdx >= 0, 'Debe mencionar Vixth Assist');
  assert.ok(creatorIdx > introIdx, 'Debe mencionar al creador NovinhoDev');
  assert.ok(igIdx > introIdx, 'Debe mencionar el instagram novinho.dev');
  assert.ok(guideIdx > igIdx, 'La presentación debe ir antes que la guía de .sts');
});

test('parseCommand reconoce .ayuda y variantes de .sts', () => {
  assert.deepEqual(parseCommand('.ayuda'), { type: 'help' });
  assert.deepEqual(parseCommand('  .AYUDA  '), { type: 'help' });
  assert.equal(parseCommand('hola'), null);

  assert.deepEqual(parseCommand('.sts'), {
    type: 'sts',
    fit: 'cortar',
    startSeconds: 0,
    maxSeconds: 10,
  });
  assert.deepEqual(parseCommand('.sts entero 15'), {
    type: 'sts',
    fit: 'entero',
    startSeconds: 0,
    maxSeconds: 15,
  });
  assert.deepEqual(parseCommand('.sts 0:05 12'), {
    type: 'sts',
    fit: 'cortar',
    startSeconds: 5,
    maxSeconds: 12,
  });
  assert.deepEqual(parseCommand('.sts 99'), {
    type: 'sts',
    fit: 'cortar',
    startSeconds: 0,
    maxSeconds: 30,
  });

  assert.deepEqual(parseCommand('.tiktok https://vm.tiktok.com/ZM123/'), {
    type: 'tiktok',
    url: 'https://vm.tiktok.com/ZM123/',
  });
  assert.deepEqual(parseCommand('.IG https://www.instagram.com/reel/ABC123/'), {
    type: 'ig',
    url: 'https://www.instagram.com/reel/ABC123/',
  });
});

test('validatePlatformUrl valida enlaces de TikTok e Instagram', () => {
  assert.equal(
    validatePlatformUrl('https://vm.tiktok.com/ZM123/', 'tiktok'),
    'https://vm.tiktok.com/ZM123/'
  );
  assert.equal(
    validatePlatformUrl('https://www.instagram.com/reel/XYZ/', 'ig'),
    'https://www.instagram.com/reel/XYZ/'
  );
  assert.throws(() => validatePlatformUrl('https://youtube.com/watch?v=1', 'tiktok'));
  assert.throws(() => validatePlatformUrl('https://tiktok.com/@u/video/1', 'ig'));
  assert.throws(() => validatePlatformUrl('', 'tiktok'));
  assert.equal(
    extractFirstUrl('Mira esto https://www.instagram.com/reel/123/ increíble'),
    'https://www.instagram.com/reel/123/'
  );
});

test('publicidad aplica sorteo 10%/90% y envía imagen de publicity/ con contacto', async () => {
  assert.equal(shouldSendPublicity(() => 0.05), true);
  assert.equal(shouldSendPublicity(() => 0.0999), true);
  assert.equal(shouldSendPublicity(() => 0.1), false);
  assert.equal(shouldSendPublicity(() => 0.75), false);

  const caption = buildPublicityCaption();
  assert.match(caption, /desde 0/i);
  assert.match(caption, /a (?:tu )?medida/i);
  assert.match(caption, /novinho\.dev/i);

  const dir = await mkdtemp(join(tmpdir(), 'vixth-pub-'));
  try {
    await writeFile(join(dir, 'LEEME.txt'), 'ignorar');
    await writeFile(join(dir, 'banner.png'), Buffer.from([137, 80, 78, 71]));

    const img = await findPublicityImage(dir);
    assert.ok(img);
    assert.equal(img.fileName, 'banner.png');
    assert.equal(img.mimetype, 'image/png');

    const sentPayloads = [];
    const fakeSock = {
      sendMessage: async (jid, content, opts) => {
        sentPayloads.push({ jid, content, opts });
        return { key: { id: 'ad-1' } };
      },
    };

    const skipped = await maybeSendPublicity(fakeSock, '123@s.whatsapp.net', null, {
      randomFn: () => 0.5,
      dir,
    });
    assert.equal(skipped, null);
    assert.equal(sentPayloads.length, 0);

    const sent = await maybeSendPublicity(fakeSock, '123@s.whatsapp.net', null, {
      randomFn: () => 0.02,
      dir,
    });
    assert.equal(sent.key.id, 'ad-1');
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].content.mimetype, 'image/png');
    assert.match(sentPayloads[0].content.caption, /novinho\.dev/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('webp EXIF metadata se escribe y lee correctamente sin sound-sha256', () => {
  const raw = createMinimalVp8lWebp(512, 512);
  const withMeta = addStickerMetadata(raw, {
    packName: 'Vixth Assist',
    publisher: 'NovinhoDev (@novinho.dev)',
    emojis: ['🔊'],
  });
  const info = inspectWebp(withMeta);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);

  const meta = readStickerMetadata(withMeta);
  assert.equal(meta['sticker-pack-name'], 'Vixth Assist');
  assert.equal(meta['sticker-pack-publisher'], 'NovinhoDev (@novinho.dev)');
  assert.equal(meta['sound-sha256'], undefined);
});

test('SoundSticker encoder y decoder hacen roundtrip en proto.Message (campo 134 -> 1 -> 26)', () => {
  installSoundStickerEncoder();
  installSoundStickerDecoder();

  const sticker = {
    url: 'https://mmg.whatsapp.net/sticker.webp',
    mimetype: 'image/webp',
    width: 512,
    height: 512,
    isAnimated: true,
    mediaKey: Buffer.alloc(32, 7),
  };
  const audio = {
    url: 'https://mmg.whatsapp.net/audio.ogg',
    mimetype: 'audio/ogg; codecs=opus',
    seconds: 4,
    mediaKey: Buffer.alloc(32, 9),
  };

  const wrapper = buildSoundStickerWrapper(sticker, audio);
  const messageObj = {
    stickerMessage: sticker,
    [SOUND_STICKER_BYTES]: wrapper,
  };

  const encoded = proto.Message.encode(messageObj).finish();
  const parsedRaw = readSoundSticker(encoded);
  assert.ok(parsedRaw, 'readSoundSticker debe leer el envelope 134');
  assert.equal(parsedRaw.sticker.mimetype, 'image/webp');
  assert.equal(parsedRaw.audio?.mimetype, 'audio/ogg; codecs=opus');

  const decoded = proto.Message.decode(encoded);
  assert.ok(decoded.stickerMessage, 'El decoder debe restaurar stickerMessage');
  assert.equal(decoded.stickerMessage.isAnimated, true);
  const recoveredAudio = stickerAudio(decoded.stickerMessage);
  assert.ok(recoveredAudio, 'Debe recuperar el audio adjunto');
  assert.equal(recoveredAudio.seconds, 4);
  assert.equal(recoveredAudio.mimetype, 'audio/ogg; codecs=opus');
});
