import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BufferJSON,
  generateWAMessageFromContent,
  getMediaKeys,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';

const FIELD_STICKER = 26;
const FIELD_STICKER_AUDIO = 26;
const FIELD_SOUND_WRAPPER = 134;
const FIELD_FUTURE_PROOF_MESSAGE = 1;
const SIDECAR_CHUNK = 64 * 1024;
const SOUND_TAG = Buffer.from([0xb2, 0x08]);

export const SOUND_STICKER_BYTES = Symbol.for('vixth-assist.sound-wrapper');
export const STICKER_AUDIO = 'soundStickerAudio';

function varint(value) {
  const bytes = [];
  let v = value;
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v) byte |= 0x80;
    bytes.push(byte);
  } while (v);
  return Buffer.from(bytes);
}

function lengthField(field, payload) {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

/**
 * Construye el payload Protobuf del sticker con sonido:
 * Message.134 (FutureProofMessage) -> 1 (Message) -> 26 (StickerMessage + 26 AudioMessage)
 */
export function buildSoundStickerWrapper(sticker, audio) {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ]);
  const innerMessage = lengthField(FIELD_STICKER, stickerBytes);
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage);
}

let encoderInstalled = false;
export function installSoundStickerEncoder() {
  if (encoderInstalled) return;
  const original = proto.Message.encode;
  proto.Message.encode = function encode(message, writer) {
    const wrapper = message?.[SOUND_STICKER_BYTES];
    if (!wrapper) return original.call(proto.Message, message, writer);
    const { stickerMessage: _onlyForBaileysStanza, ...rest } = message;
    const out = original.call(proto.Message, rest, writer);
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper);
    return out;
  };
  encoderInstalled = true;
}

function lengthFields(data) {
  const fields = [];
  let pos = 0;
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      if (pos >= data.length) throw new Error('Protobuf truncado');
      byte = data[pos++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return result;
  };
  while (pos < data.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) readVarint();
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const size = readVarint();
      fields.push([field, data.subarray(pos, pos + size)]);
      pos += size;
    } else {
      throw new Error(`Wire type no soportado: ${wire}`);
    }
    if (pos > data.length) throw new Error('Protobuf truncado');
  }
  return fields;
}

const findFieldBytes = (data, field) =>
  lengthFields(data).find(([num]) => num === field)?.[1];

export function readSoundSticker(messageBytes) {
  try {
    const wrapper = findFieldBytes(messageBytes, FIELD_SOUND_WRAPPER);
    const inner = wrapper && findFieldBytes(wrapper, FIELD_FUTURE_PROOF_MESSAGE);
    const stickerBytes = inner && findFieldBytes(inner, FIELD_STICKER);
    if (!stickerBytes) return undefined;
    const audioBytes = findFieldBytes(stickerBytes, FIELD_STICKER_AUDIO);
    return {
      sticker: proto.Message.StickerMessage.decode(stickerBytes),
      audio: audioBytes ? proto.Message.AudioMessage.decode(audioBytes) : undefined,
    };
  } catch {
    return undefined;
  }
}

export function stickerAudio(sticker) {
  return sticker?.[STICKER_AUDIO];
}

let decoderInstalled = false;
export function installSoundStickerDecoder() {
  if (decoderInstalled) return;
  const original = proto.Message.decode;
  proto.Message.decode = function decode(...args) {
    const [source, length] = args;
    let bytes;
    if (source instanceof Uint8Array) bytes = source;
    else if (source && typeof length === 'number' && source.buf) {
      bytes = source.buf.subarray(source.pos, source.pos + length);
    }
    const msg = original.apply(proto.Message, args);
    if (
      bytes &&
      !msg.stickerMessage &&
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(SOUND_TAG) >= 0
    ) {
      const sound = readSoundSticker(bytes);
      if (sound) {
        if (sound.audio) sound.sticker[STICKER_AUDIO] = sound.audio;
        msg.stickerMessage = sound.sticker;
      }
    }
    return msg;
  };
  decoderInstalled = true;
}

export async function createStreamingSidecar(audio, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!iv || !cipherKey || !macKey) {
    throw new Error('No se pudieron derivar las claves del audio.');
  }
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const hash = createHash('sha256').update(encrypted).update(mac).digest();
  const expected = Buffer.from(fileEncSha256);
  if (hash.length !== expected.length || !timingSafeEqual(hash, expected)) {
    throw new Error('El hash del audio cifrado no coincide.');
  }
  const parts = [];
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
    parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

const uploadOptions = (socket) => ({
  upload: socket.waUploadToServer,
  mediaUploadTimeoutMs: 60_000,
});

export async function uploadStickerAudio(socket, audio) {
  const sound = await prepareWAMessageMedia(
    { audio, mimetype: 'audio/ogg; codecs=opus', seconds: 1 },
    uploadOptions(socket)
  );
  const audioMessage = sound.audioMessage;
  if (!audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
    throw new Error('No se pudo preparar la subida del audio.');
  }
  audioMessage.streamingSidecar = await createStreamingSidecar(
    audio,
    audioMessage.mediaKey,
    audioMessage.fileEncSha256
  );
  return audioMessage;
}

/**
 * Sube el WebP animado y el audio Ogg/Opus y envía el sticker con sonido mediante relayMessage.
 */
export async function sendSoundSticker(socket, jid, { sticker, audio, durationMs, quoted }) {
  if (!socket.user?.id) throw new Error('El bot aún no está conectado a WhatsApp.');

  const [visual, audioMessage] = await Promise.all([
    prepareWAMessageMedia(
      { sticker, isAnimated: true, width: 512, height: 512 },
      uploadOptions(socket)
    ),
    uploadStickerAudio(socket, audio),
  ]);

  if (!visual.stickerMessage) throw new Error('No se pudo preparar el sticker visual.');
  audioMessage.seconds = Math.max(1, Math.ceil(durationMs / 1000));

  const message = generateWAMessageFromContent(jid, visual, {
    userJid: socket.user.id,
    quoted,
  });
  const content = message.message;
  if (!content?.stickerMessage || !message.key?.id) {
    throw new Error('No se pudo construir el mensaje del sticker.');
  }

  content.stickerMessage.isAnimated = true;
  content[SOUND_STICKER_BYTES] = buildSoundStickerWrapper(content.stickerMessage, audioMessage);

  installSoundStickerEncoder();
  await socket.relayMessage(jid, content, { messageId: message.key.id });
  return { id: message.key.id, audio: audioMessage };
}

export class SoundMemory {
  constructor(dir, limit = 500) {
    this.items = new Map();
    this.limit = limit;
    this.file = join(dir, 'sound-memory.json');
    this.saveTimer = undefined;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'), BufferJSON.reviver);
      for (const [id, audio] of saved) {
        if (id && audio) this.items.set(id, audio);
      }
    } catch {
      // Sin historial previo
    }
  }

  get(id) {
    return id ? this.items.get(id) : undefined;
  }

  remember(id, audio) {
    if (!id || !audio?.mediaKey || !audio?.directPath) return;
    this.items.delete(id);
    this.items.set(id, audio);
    while (this.items.size > this.limit) {
      this.items.delete(this.items.keys().next().value);
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 2000);
    this.saveTimer.unref?.();
  }

  flush() {
    clearTimeout(this.saveTimer);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.items], BufferJSON.replacer));
      renameSync(tmp, this.file);
    } catch {
      // Ignorar si no hay permiso de escritura
    }
  }
}
