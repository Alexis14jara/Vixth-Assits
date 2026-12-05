import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { CREATOR_INSTAGRAM, CREATOR_NAME } from './config.js';

export const PUBLICITY_DIR = join(process.cwd(), 'publicity');
export const PUBLICITY_PROBABILITY = 0.1; // 10% enviar anuncio, 90% no enviarlo

const IMAGE_MIMES = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

/**
 * Sorteo del 10% para decidir si se envía el anuncio tras crear un sticker.
 */
export function shouldSendPublicity(randomFn = Math.random, probability = PUBLICITY_PROBABILITY) {
  return randomFn() < probability;
}

export function buildPublicityCaption() {
  return [
    `🤖 *¿Quieres un Bot de WhatsApp propio, desarrollado desde 0 y 100% a tu medida?*`,
    '',
    `✨ Automatiza respuestas, descargas, stickers, atención a clientes o funciones personalizadas para tu negocio o grupo.`,
    '',
    `👨‍💻 Desarrollado por *${CREATOR_NAME}*`,
    `📸 Contáctame por Instagram: *@${CREATOR_INSTAGRAM}*`,
    `🔗 https://instagram.com/${CREATOR_INSTAGRAM}`,
  ].join('\n');
}

/**
 * Busca la primera imagen disponible dentro de la carpeta `publicity/`.
 */
export async function findPublicityImage(dir = PUBLICITY_DIR) {
  if (!existsSync(dir)) return null;

  const files = readdirSync(dir)
    .filter((name) => IMAGE_MIMES.has(extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b));

  if (!files.length) return null;

  const fileName = files[0];
  const filePath = join(dir, fileName);
  const mimetype = IMAGE_MIMES.get(extname(fileName).toLowerCase());
  const buffer = await readFile(filePath);
  if (!buffer.length) return null;

  return { buffer, mimetype, fileName };
}

/**
 * Ejecuta el sorteo (10% sí / 90% no) y, si resulta ganador, envía el anuncio con la foto de `publicity/`.
 */
export async function maybeSendPublicity(
  sock,
  chatJid,
  quoted,
  { randomFn = Math.random, dir = PUBLICITY_DIR } = {}
) {
  if (!shouldSendPublicity(randomFn)) return null;

  const caption = buildPublicityCaption();
  const image = await findPublicityImage(dir).catch(() => null);

  if (image) {
    return sock.sendMessage(
      chatJid,
      {
        image: image.buffer,
        mimetype: image.mimetype,
        caption,
      },
      { quoted }
    );
  }

  return sock.sendMessage(chatJid, { text: caption }, { quoted });
}
