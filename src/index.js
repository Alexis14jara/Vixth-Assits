import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { join } from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';

import { BOT_NAME, CREATOR_INSTAGRAM, CREATOR_NAME } from './config.js';
import { buildHelpMessage, parseCommand } from './commands.js';
import { imageAndAudioToSoundSticker, videoToSoundSticker } from './convert.js';
import { checkYtDlp, downloadSocialVideo, extractFirstUrl } from './downloader.js';
import { BotUserError, checkFfmpeg } from './ffmpeg.js';
import { maybeSendPublicity } from './publicity.js';
import {
  installSoundStickerDecoder,
  installSoundStickerEncoder,
  sendSoundSticker,
  SoundMemory,
  stickerAudio,
} from './sound-sticker.js';

const AUTH_DIR = join(process.cwd(), 'auth_vixth');
const DATA_DIR = join(process.cwd(), 'data');
const RECENT_TTL_MS = 5 * 60 * 1000;

const soundMemory = new SoundMemory(DATA_DIR);
const recentMedia = new Map(); // key: `${chatJid}::${senderJid}` -> { image?, audio?, updatedAt }
const botSentIds = new Set();

function rememberBotId(id) {
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 500) {
    const oldest = botSentIds.values().next().value;
    botSentIds.delete(oldest);
  }
}

function unwrapMessage(msg) {
  let current = msg;
  for (let i = 0; i < 6 && current; i++) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else if (current.editedMessage?.message) current = current.editedMessage.message;
    else break;
  }
  return current;
}

function getMessageText(content) {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    ''
  );
}

function getContextInfo(content) {
  if (!content) return undefined;
  return (
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.audioMessage?.contextInfo ||
    content.stickerMessage?.contextInfo
  );
}

function saveRecentMedia(chatJid, senderJid, kind, msgObj) {
  const key = `${chatJid}::${senderJid}`;
  const now = Date.now();
  const prev = recentMedia.get(key);
  const entry = prev && now - prev.updatedAt < RECENT_TTL_MS ? prev : { updatedAt: now };
  entry[kind] = { msgObj, at: now };
  entry.updatedAt = now;
  recentMedia.set(key, entry);

  // Limpieza básica si crece mucho
  if (recentMedia.size > 500) {
    for (const [k, v] of recentMedia) {
      if (now - v.updatedAt > RECENT_TTL_MS) recentMedia.delete(k);
    }
  }
}

function getRecentMedia(chatJid, senderJid, kind) {
  const key = `${chatJid}::${senderJid}`;
  const entry = recentMedia.get(key);
  if (!entry) return undefined;
  const item = entry[kind];
  if (!item || Date.now() - item.at > RECENT_TTL_MS) return undefined;
  return item.msgObj;
}

async function downloadBuffer(sock, msgObj, logger) {
  return downloadMediaMessage(
    msgObj,
    'buffer',
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );
}

class TaskQueue {
  constructor() {
    this.chain = Promise.resolve();
  }
  enqueue(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }
}

const jobQueue = new TaskQueue();

async function sendText(sock, jid, text, quoted) {
  const sent = await sock.sendMessage(jid, { text }, { quoted });
  rememberBotId(sent?.key?.id);
  return sent;
}

async function reactMsg(sock, key, emoji) {
  try {
    const sent = await sock.sendMessage(key.remoteJid, { react: { text: emoji, key } });
    rememberBotId(sent?.key?.id);
  } catch {
    // Algunas conversaciones no soportan reacciones; ignorar sin fallar.
  }
}

async function deliverSoundSticker(sock, chatJid, msg, result) {
  const sent = await sendSoundSticker(sock, chatJid, {
    sticker: result.sticker,
    audio: result.audio,
    durationMs: result.durationMs,
    quoted: msg,
  });
  rememberBotId(sent.id);
  soundMemory.remember(sent.id, sent.audio);
  await reactMsg(sock, msg.key, '✅');

  // Paso 3: sorteo del 10% para enviar anuncio con la imagen de publicity/
  try {
    const adMsg = await maybeSendPublicity(sock, chatJid, msg);
    if (adMsg?.key?.id) {
      rememberBotId(adMsg.key.id);
      console.log(`📢 Anuncio de publicidad enviado (sorteo 10%) en ${chatJid}`);
    }
  } catch (err) {
    console.error('Error enviando anuncio de publicidad:', err?.message || err);
  }
}

async function handleDownloadCommand({ sock, msg, content, cmd }) {
  const chatJid = msg.key.remoteJid;
  const ctx = getContextInfo(content);
  const quotedRaw = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : undefined;
  const url = cmd.url || extractFirstUrl(getMessageText(quotedRaw));

  await reactMsg(sock, msg.key, '⏳');
  const { buffer, mimetype } = await downloadSocialVideo(url, cmd.type);
  const platformLabel = cmd.type === 'tiktok' ? 'TikTok' : 'Instagram';
  const sent = await sock.sendMessage(
    chatJid,
    {
      video: buffer,
      mimetype,
      caption:
        `✅ Video de *${platformLabel}* descargado por *${BOT_NAME}*.\n` +
        `💡 _Responde a este video con \`.sts\` para convertirlo en sticker con sonido._`,
    },
    { quoted: msg }
  );
  rememberBotId(sent?.key?.id);
  await reactMsg(sock, msg.key, '✅');
}

async function handleStsCommand({ sock, msg, content, cmd, logger }) {
  const chatJid = msg.key.remoteJid;
  const senderJid = msg.key.participant || chatJid;
  const ctx = getContextInfo(content);
  const quotedRaw = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : undefined;
  const quotedKey = ctx?.stanzaId
    ? { remoteJid: chatJid, id: ctx.stanzaId, participant: ctx.participant }
    : undefined;
  const quotedMsgObj = quotedRaw ? { key: quotedKey ?? msg.key, message: quotedRaw } : undefined;

  // 1. Video directo o video citado
  const videoMsgObj = content.videoMessage
    ? { key: msg.key, message: content }
    : quotedRaw?.videoMessage
      ? quotedMsgObj
      : undefined;

  if (videoMsgObj) {
    await reactMsg(sock, msg.key, '⏳');
    const videoBuf = await downloadBuffer(sock, videoMsgObj, logger);
    const result = await videoToSoundSticker(videoBuf, {
      fit: cmd.fit,
      startSeconds: cmd.startSeconds,
      maxSeconds: cmd.maxSeconds,
    });
    await deliverSoundSticker(sock, chatJid, msg, result);
    return;
  }

  // 2. Imagen + Audio (enviados por respuesta o combinados de mensajes recientes)
  let imageMsgObj = content.imageMessage
    ? { key: msg.key, message: content }
    : quotedRaw?.imageMessage || quotedRaw?.stickerMessage
      ? quotedMsgObj
      : undefined;

  let audioMsgObj = quotedRaw?.audioMessage ? quotedMsgObj : undefined;

  // Si respondieron a un sticker que ya tiene audio (guardado o en memoria), rescatamos su audio si hace falta
  if (!audioMsgObj && quotedRaw?.stickerMessage) {
    const embedded =
      stickerAudio(quotedRaw.stickerMessage) || soundMemory.get(ctx?.stanzaId);
    if (embedded && content.imageMessage) {
      audioMsgObj = { key: quotedKey ?? msg.key, message: { audioMessage: embedded } };
    }
  }

  // Combinación en 2 pasos (envió imagen y luego audio, o viceversa, dentro de los últimos 5 min)
  if (imageMsgObj && !audioMsgObj) {
    audioMsgObj = getRecentMedia(chatJid, senderJid, 'audio');
  } else if (audioMsgObj && !imageMsgObj) {
    imageMsgObj = getRecentMedia(chatJid, senderJid, 'image');
  }

  if (imageMsgObj && audioMsgObj) {
    await reactMsg(sock, msg.key, '⏳');
    const [imgBuf, audBuf] = await Promise.all([
      downloadBuffer(sock, imageMsgObj, logger),
      downloadBuffer(sock, audioMsgObj, logger),
    ]);
    const result = await imageAndAudioToSoundSticker(imgBuf, audBuf, {
      fit: cmd.fit,
      maxSeconds: cmd.maxSeconds,
    });
    await deliverSoundSticker(sock, chatJid, msg, result);
    return;
  }

  // 3. No se encontró media válida para armar sticker con sonido
  await sendText(
    sock,
    chatJid,
    `⚠️ Para crear un sticker con sonido usando *.sts*, haz una de estas opciones:\n\n` +
      `1️⃣ Envía un *video con audio* poniendo \`.sts\` en el comentario (o responde a un video con \`.sts\`).\n` +
      `2️⃣ Responde a un *audio/nota de voz* con una *imagen* y pon \`.sts\` en el comentario.\n\n` +
      `Escribe *.ayuda* para ver la guía completa.`,
    msg
  );
}

async function resolvePairingOptions(isRegistered) {
  const args = process.argv.slice(2);
  const pairIdx = args.indexOf('--pair');
  const qrFlag = args.includes('--qr');

  if (isRegistered) return { mode: 'existing' };

  let phone = process.env.PAIR_NUMBER?.replace(/\D/g, '');
  if (pairIdx !== -1) {
    phone = (args[pairIdx + 1] ?? '').replace(/\D/g, '');
  }

  if (phone) return { mode: 'pair', phone };
  if (qrFlag || !input.isTTY) return { mode: 'qr' };

  const rl = createInterface({ input, output });
  try {
    let choice = pairIdx !== -1 ? '2' : '';
    if (!choice) {
      console.log('\n📲 Primera conexión a WhatsApp — Elige cómo vincular:');
      console.log('  [1] Código QR en terminal (ideal en PC / CMD)');
      console.log('  [2] Código de emparejamiento con número (ideal en Termux desde el mismo celular)');
      choice = (await rl.question('\nOpción [1/2] (Enter = 1): ')).trim();
    }
    if (choice === '2') {
      const rawPhone = await rl.question(
        'Ingresa tu número con código de país (sin +, espacios ni guiones, ej: 5491112345678): '
      );
      const cleaned = rawPhone.replace(/\D/g, '');
      if (cleaned.length < 8) {
        console.log('⚠️ Número inválido, se usará Código QR.');
        return { mode: 'qr' };
      }
      return { mode: 'pair', phone: cleaned };
    }
    return { mode: 'qr' };
  } finally {
    rl.close();
  }
}

function printBanner() {
  console.log('====================================================');
  console.log(`  ${BOT_NAME} — Bot de Stickers con Sonido (WhatsApp)`);
  console.log(`  Creador: ${CREATOR_NAME} | Instagram: @${CREATOR_INSTAGRAM}`);
  console.log('====================================================');
}

async function resolveWaVersion() {
  const timeoutMs = 5_000;
  try {
    const res = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), timeoutMs)
      ),
    ]);
    return res.version;
  } catch {
    console.log('⚠️ No se pudo consultar la última versión de WA Web; usando versión integrada.');
    return undefined;
  }
}

async function startBot(pairingConfig) {
  const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
  console.log('⏳ Cargando credenciales de sesión...');
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  console.log('⏳ Consultando versión de WhatsApp Web...');
  const version = await resolveWaVersion();

  installSoundStickerDecoder();
  installSoundStickerEncoder();

  console.log(
    pairingConfig.mode === 'pair'
      ? '⏳ Conectando con WhatsApp para generar código de emparejamiento...'
      : state.creds.registered
        ? '⏳ Conectando con tu sesión guardada de WhatsApp...'
        : '⏳ Conectando con WhatsApp para generar el código QR...'
  );

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger,
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    emitOwnEvents: true,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  let pairingRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (connection === 'connecting') {
      console.log('🔄 Conectando con los servidores de WhatsApp...');
    }

    if (qr && pairingConfig.mode === 'pair' && !state.creds.registered && !pairingRequested) {
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(pairingConfig.phone);
        const formatted = code?.match(/.{1,4}/g)?.join('-') ?? code;
        console.log('\n🔑 TU CÓDIGO DE EMPAREJAMIENTO:');
        console.log(`\n      >>>  ${formatted}  <<<\n`);
        console.log('En WhatsApp ve a:');
        console.log('  Dispositivos vinculados > Vincular un dispositivo > Vincular con número de teléfono\n');
      } catch (err) {
        console.error('❌ No se pudo generar el código de emparejamiento:', err?.message || err);
        console.log('Mostrando QR alternativo:\n');
        qrcode.generate(qr, { small: true });
      }
    } else if (qr && pairingConfig.mode !== 'pair') {
      console.log('\n📷 Escanea este código QR desde WhatsApp > Dispositivos vinculados:\n');
      qrcode.generate(qr, { small: true });
      console.log('\n⏳ Esperando escaneo del código QR...');
    }

    if (connection === 'open') {
      console.log(`\n✅ ${BOT_NAME} conectado correctamente a WhatsApp!`);
      console.log('   Comandos activos: .ayuda, .sts, .tiktok, .ig\n');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      if (loggedOut) {
        console.log('\n🚪 Sesión cerrada desde WhatsApp. Borra la carpeta "auth_vixth" y vuelve a iniciar.');
        process.exit(0);
      }
      console.log(`🔄 Conexión cerrada (código ${statusCode ?? 'desconocido'}). Reconectando en 3 s...`);
      setTimeout(() => startBot({ mode: 'existing' }), 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message || !msg.key?.remoteJid) continue;
      if (msg.key.remoteJid === 'status@broadcast') continue;
      if (botSentIds.has(msg.key.id)) continue;

      const content = unwrapMessage(msg.message);
      if (!content) continue;

      const chatJid = msg.key.remoteJid;
      const senderJid = msg.key.participant || chatJid;

      // Recordar audios e imágenes/stickers recientes por usuario para combinar con .sts
      if (content.audioMessage) {
        saveRecentMedia(chatJid, senderJid, 'audio', { key: msg.key, message: content });
      }
      if (content.imageMessage || content.stickerMessage) {
        saveRecentMedia(chatJid, senderJid, 'image', { key: msg.key, message: content });
      }
      if (content.stickerMessage) {
        const embedded = stickerAudio(content.stickerMessage);
        if (embedded) soundMemory.remember(msg.key.id, embedded);
      }

      const cmd = parseCommand(getMessageText(content));
      if (!cmd) continue;

      if (cmd.type === 'help') {
        console.log(`📩 Comando .ayuda recibido en ${chatJid}`);
        try {
          await sendText(sock, chatJid, buildHelpMessage(), msg);
        } catch (err) {
          console.error('Error enviando .ayuda:', err?.message || err);
        }
        continue;
      }

      if (cmd.type === 'tiktok' || cmd.type === 'ig') {
        console.log(`📥 Comando .${cmd.type} recibido en ${chatJid}`);
        jobQueue.enqueue(async () => {
          try {
            await handleDownloadCommand({ sock, msg, content, cmd });
            console.log(`✅ Video de ${cmd.type} enviado en ${chatJid}`);
          } catch (err) {
            await reactMsg(sock, msg.key, '❌');
            const friendly =
              err instanceof BotUserError
                ? `❌ ${err.message}`
                : '❌ Ocurrió un error descargando el video. Verifica el enlace e inténtalo de nuevo.';
            console.error(`Error en .${cmd.type}:`, err);
            await sendText(sock, chatJid, friendly, msg).catch(() => {});
          }
        });
        continue;
      }

      if (cmd.type === 'sts') {
        console.log(`🎬 Comando .sts recibido en ${chatJid}`);
        jobQueue.enqueue(async () => {
          try {
            await handleStsCommand({ sock, msg, content, cmd, logger });
            console.log(`✅ Sticker con sonido enviado en ${chatJid}`);
          } catch (err) {
            await reactMsg(sock, msg.key, '❌');
            const friendly =
              err instanceof BotUserError
                ? `❌ ${err.message}`
                : '❌ Ocurrió un error procesando tu sticker con sonido. Intenta con otro video o audio más corto.';
            console.error('Error en .sts:', err);
            await sendText(sock, chatJid, friendly, msg).catch(() => {});
          }
        });
      }
    }
  });
}

async function main() {
  printBanner();

  console.log('⏳ Verificando FFmpeg y yt-dlp...');
  const [ffmpegProblems, ytDlpStatus] = await Promise.all([checkFfmpeg(), checkYtDlp()]);
  if (ffmpegProblems.length) {
    console.log('\n⚠️ ATENCIÓN — Problemas con FFmpeg:');
    for (const p of ffmpegProblems) console.log(`   - ${p}`);
    console.log('\n   • En Windows (CMD): winget install Gyan.FFmpeg');
    console.log('   • En Termux (Android): pkg install ffmpeg\n');
  } else {
    console.log('✅ FFmpeg y códecs (libwebp_anim, libopus) verificados.');
  }

  if (ytDlpStatus.ok) {
    console.log(`✅ yt-dlp verificado (${ytDlpStatus.version}).`);
  } else {
    console.log('\n⚠️ ATENCIÓN — yt-dlp no encontrado (necesario para .tiktok e .ig):');
    console.log(`   - ${ytDlpStatus.error}`);
    console.log('   • En Windows (CMD): winget install yt-dlp.yt-dlp');
    console.log('   • En Termux (Android): pkg install yt-dlp\n');
  }

  const { state } = await useMultiFileAuthState(AUTH_DIR);
  const pairingConfig = await resolvePairingOptions(Boolean(state.creds.registered));
  await startBot(pairingConfig);
}

main().catch((err) => {
  console.error('❌ Error fatal iniciando Vixth Assist:', err);
  process.exit(1);
});
