import { randomUUID } from 'node:crypto';

function makeChunk(type, payload) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([header, payload, pad]);
}

/**
 * Inspecciona los bloques RIFF de un archivo WebP sin decodificar píxeles.
 */
export function inspectWebp(data) {
  if (
    !Buffer.isBuffer(data) ||
    data.length < 20 ||
    data.toString('ascii', 0, 4) !== 'RIFF' ||
    data.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('El archivo generado no es un WebP válido.');
  }
  if (data.readUInt32LE(4) + 8 !== data.length) {
    throw new Error('Tamaño RIFF de WebP inconsistente.');
  }

  let offset = 12;
  let width = 0;
  let height = 0;
  let animated = false;
  let frames = 0;
  let durationMs = 0;

  while (offset + 8 <= data.length) {
    const type = data.toString('ascii', offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > data.length) throw new Error('Bloque WebP truncado.');

    if (type === 'VP8X') {
      animated = (data[body] & 0x02) !== 0;
      width = data.readUIntLE(body + 4, 3) + 1;
      height = data.readUIntLE(body + 7, 3) + 1;
    } else if (type === 'ANMF') {
      frames++;
      durationMs += data.readUIntLE(body + 12, 3);
    } else if ((type === 'VP8 ' || type === 'VP8L') && !width) {
      if (type === 'VP8L') {
        const bits = data.readUInt32LE(body + 1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
      } else {
        width = data.readUInt16LE(body + 6) & 0x3fff;
        height = data.readUInt16LE(body + 8) & 0x3fff;
      }
      frames = 1;
    }
    offset = body + size + (size % 2);
  }

  if (offset !== data.length) throw new Error('Final del archivo WebP inconsistente.');
  if (!animated && !frames) frames = 1;
  return { width, height, animated, frames, durationMs };
}

/**
 * Inyecta metadatos EXIF de WhatsApp (pack name, publisher, emojis) en el WebP.
 * Omite sound-sha256 deliberadamente para mantener compatibilidad total en iOS, Android y Web.
 */
export function addStickerMetadata(webp, meta) {
  const info = inspectWebp(webp);
  const json = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': randomUUID(),
      'sticker-pack-name': meta.packName ?? 'Vixth Assist',
      'sticker-pack-publisher': meta.publisher ?? 'NovinhoDev (@novinho.dev)',
      emojis: meta.emojis ?? ['🔊'],
    }),
    'utf8'
  );

  // Cabecera TIFF little-endian mínima con la etiqueta 0x5741 (WhatsApp) apuntando al offset 22
  const tiff = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  tiff.writeUInt32LE(json.length, 14);
  const exifChunk = makeChunk('EXIF', Buffer.concat([tiff, json]));

  const chunks = [];
  let offset = 12;
  let hasVp8x = false;
  let hasAlpha = false;

  while (offset < webp.length) {
    const type = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (type === 'ALPH' || type === 'VP8L') hasAlpha = true;
    if (type !== 'EXIF') chunks.push(Buffer.from(webp.subarray(offset, end)));
    if (type === 'VP8X') hasVp8x = true;
    offset = end;
  }

  if (!hasVp8x) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = hasAlpha ? 0x10 : 0x00;
    vp8x.writeUIntLE(info.width - 1, 4, 3);
    vp8x.writeUIntLE(info.height - 1, 7, 3);
    chunks.unshift(makeChunk('VP8X', vp8x));
  }

  // Activa flag EXIF (bit 3 = 0x08) en VP8X
  chunks[0][8] = chunks[0][8] | 0x08;

  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks, exifChunk]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

export function readStickerMetadata(webp) {
  const at = webp.indexOf('EXIF', 12, 'ascii');
  if (at < 0) return undefined;
  const size = webp.readUInt32LE(at + 4);
  const payload = webp.subarray(at + 8, at + 8 + size);
  const jsonLen = payload.readUInt32LE(14);
  return JSON.parse(payload.subarray(22, 22 + jsonLen).toString('utf8'));
}
