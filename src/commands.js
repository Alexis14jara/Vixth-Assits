import {
  BOT_NAME,
  COMMAND_HELP,
  COMMAND_IG,
  COMMAND_STICKER_SOUND,
  COMMAND_TIKTOK,
  CREATOR_INSTAGRAM,
  CREATOR_NAME,
  LIMITS,
} from './config.js';

/**
 * Construye el mensaje de .ayuda:
 * Primero se presenta (nombre, creador, Instagram) y luego brinda la guía paso a paso.
 */
export function buildHelpMessage() {
  return [
    `👋 ¡Hola! Soy *${BOT_NAME}*, tu asistente para crear *stickers con sonido* y descargar videos en WhatsApp.`,
    `👨‍💻 Creado por *${CREATOR_NAME}*`,
    `📸 Instagram: *@${CREATOR_INSTAGRAM}* (https://instagram.com/${CREATOR_INSTAGRAM})`,
    '',
    `━━━━━━━━━━━━━━━━━━━━`,
    `📖 *GUÍA PARA CREAR STICKERS CON SONIDO*`,
    '',
    `🎬 *Opción 1 — Desde un Video (la más rápida):*`,
    `1. Envía un *video* con el texto \`${COMMAND_STICKER_SOUND}\` en el comentario/pie de foto.`,
    `2. O responde a un video ya enviado escribiendo \`${COMMAND_STICKER_SOUND}\`.`,
    '',
    `🖼️ *Opción 2 — Imagen o Sticker + Audio:*`,
    `• Responde a un *audio o nota de voz* enviando una *imagen* con \`${COMMAND_STICKER_SOUND}\` en el comentario.`,
    `• También puedes enviar primero una *imagen* (o *sticker*) y luego un *audio*, y responder a uno de ellos con \`${COMMAND_STICKER_SOUND}\`.`,
    '',
    `⚙️ *Opciones extra del comando \`${COMMAND_STICKER_SOUND}\`:*`,
    `• \`${COMMAND_STICKER_SOUND} entero\` — Mantiene la imagen/video completo sin recortar los bordes.`,
    `• \`${COMMAND_STICKER_SOUND} 5\` — Limita la duración a 5 segundos (máximo ${LIMITS.maxSecondsSound} s).`,
    `• \`${COMMAND_STICKER_SOUND} 0:08 12\` — Empieza en el segundo 8 y toma 12 segundos.`,
    '',
    `━━━━━━━━━━━━━━━━━━━━`,
    `📥 *DESCARGAR VIDEOS (TikTok e Instagram)*`,
    `• \`${COMMAND_TIKTOK} [LINK]\` — Descarga y envía un video de TikTok.`,
    `• \`${COMMAND_IG} [LINK]\` — Descarga y envía un Reel o video de Instagram.`,
    `💡 _Luego puedes responder al video descargado con \`${COMMAND_STICKER_SOUND}\` para convertirlo en sticker con sonido._`,
    '',
    `💡 *Notas:*`,
    `• El audio del sticker debe tener sonido audible (máx. ${LIMITS.maxSecondsSound} segundos).`,
    `• El archivo para sticker no debe superar los 16 MB.`,
    `• Para ver esta guía en cualquier momento escribe \`${COMMAND_HELP}\`.`,
  ].join('\n');
}

function parseTimestamp(token) {
  if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token);
  const mmss = /^(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(token);
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  return undefined;
}

/**
 * Analiza un texto de mensaje para detectar `.ayuda` o `.sts [opciones]`.
 * Devuelve `null` si no es un comando reconocido.
 */
export function parseCommand(rawText) {
  const text = (rawText ?? '').trim();
  if (!text) return null;

  const parts = text.split(/\s+/);
  const head = parts[0].toLowerCase();

  if (head === COMMAND_HELP) {
    return { type: 'help' };
  }

  if (head === COMMAND_TIKTOK) {
    return { type: 'tiktok', url: parts[1] ?? '' };
  }

  if (head === COMMAND_IG) {
    return { type: 'ig', url: parts[1] ?? '' };
  }

  if (head === COMMAND_STICKER_SOUND) {
    let fit = 'cortar';
    const numbers = [];

    for (const token of parts.slice(1)) {
      const lower = token.toLowerCase();
      if (lower === 'entero' || lower === 'completo' || lower === 'ajustar') {
        fit = 'entero';
        continue;
      }
      if (lower === 'cortar' || lower === 'recortar') {
        fit = 'cortar';
        continue;
      }
      const time = parseTimestamp(lower);
      if (time !== undefined) {
        numbers.push(time);
      }
    }

    let startSeconds = 0;
    let maxSeconds = LIMITS.defaultSeconds;

    if (numbers.length === 1) {
      // Un solo número: duración deseada (ej: `.sts 5` -> 5s desde el inicio)
      maxSeconds = Math.min(LIMITS.maxSecondsSound, Math.max(1, numbers[0]));
    } else if (numbers.length >= 2) {
      // Dos números: inicio y duración (ej: `.sts 0:05 10`)
      startSeconds = Math.max(0, numbers[0]);
      maxSeconds = Math.min(LIMITS.maxSecondsSound, Math.max(1, numbers[1]));
    }

    return {
      type: 'sts',
      fit,
      startSeconds,
      maxSeconds,
    };
  }

  return null;
}
