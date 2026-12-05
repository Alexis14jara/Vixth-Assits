import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LIMITS, STICKER_META } from './config.js';
import { BotUserError, ffmpeg, probe, withTempDir } from './ffmpeg.js';
import { addStickerMetadata, inspectWebp } from './webp.js';

const METADATA_RESERVE = 2_000;
const SILENCE_DB = -50;

/**
 * Escalones de calidad [fps, calidad WebP, resolución de trabajo]
 * para garantizar que la animación quepa dentro del límite de WhatsApp.
 */
const QUALITY_LADDER = [
  [15, 60, 512],
  [12, 50, 512],
  [10, 45, 448],
  [10, 35, 384],
  [8, 30, 320],
  [6, 25, 256],
  [5, 20, 192],
];

function checkInputSize(buf) {
  if (!buf?.length) throw new BotUserError('El archivo multimedia está vacío.', 'VACIO');
  if (buf.length > LIMITS.maxInputBytes) {
    throw new BotUserError('El archivo supera los 16 MB permitidos.', 'TAMANO');
  }
}

function checkResolution(info, maxPixels, kind) {
  const w = info.width ?? 0;
  const h = info.height ?? 0;
  if (w * h > maxPixels || Math.max(w, h) > 16384) {
    throw new BotUserError(
      `La resolución del ${kind} (${w}×${h}) es demasiado alta.`,
      'RESOLUCION'
    );
  }
}

function framingFilter(fit, fps) {
  const S = LIMITS.stickerSize;
  const parts = [fps ? `fps=${fps}` : ''];
  if (fit === 'cortar') {
    parts.push(`scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${S}:${S}`);
  } else {
    parts.push(`scale=${S}:${S}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`);
  }
  parts.push('setsar=1');
  return parts.filter(Boolean).join(',');
}

function stepFilter(fit, [fps, , detail], w, h) {
  const S = LIMITS.stickerSize;
  const parts = [`fps=${fps}`];
  if (detail < S) {
    const dw = Math.max(2, Math.round((w * detail) / S / 2) * 2);
    const dh = Math.max(2, Math.round((h * detail) / S / 2) * 2);
    parts.push(`scale=${dw}:${dh}:flags=area`, `scale=${w}:${h}:flags=bicubic`);
  }
  if (fit === 'entero') {
    parts.push('format=rgba', `pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0`, 'format=yuva420p');
  } else {
    parts.push('format=yuv420p');
  }
  return parts.join(',');
}

function seekArgs(start) {
  return start > 0 ? ['-ss', start.toFixed(3)] : [];
}

/**
 * Extrae y normaliza el audio a Ogg/Opus mono 48 kHz empezando exactamente en t=0.
 */
export async function extractAudioOgg(sourcePath, start, seconds, outputPath) {
  const fadeOut = Math.max(0, seconds - 0.12).toFixed(3);
  const { stderr } = await ffmpeg(
    [
      '-loglevel', 'info',
      ...seekArgs(start),
      '-t', seconds.toFixed(3),
      '-i', sourcePath,
      '-map', '0:a:0', '-vn', '-sn', '-dn',
      '-ac', '1', '-ar', '48000',
      '-af', `aresample=async=1:first_pts=0,afade=t=in:d=0.02,afade=t=out:st=${fadeOut}:d=0.12,volumedetect`,
      '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio',
      '-map_metadata', '-1', '-f', 'ogg', outputPath,
    ],
    60_000
  );

  const audio = await readFile(outputPath);
  if (!audio.length) throw new BotUserError('No se pudo extraer audio válido.', 'SIN-AUDIO');
  if (audio.length > LIMITS.maxAudioBytes) {
    throw new BotUserError('El audio es demasiado pesado. Usa un fragmento más corto.', 'AUDIO-GRANDE');
  }
  const match = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr);
  const maxVol = match?.[1] === '-inf' ? -Infinity : Number(match?.[1]);
  const silent = match !== null && maxVol <= SILENCE_DB;
  return { audio, silent };
}

/**
 * Convierte cualquier audio/nota de voz (ogg, mp3, m4a, wav, mp4) a Ogg/Opus compatible con stickers.
 */
export async function normalizeAudioBuffer(audioBuffer, maxSeconds = LIMITS.maxSecondsSound) {
  checkInputSize(audioBuffer);
  return withTempDir(async (dir) => {
    const src = join(dir, 'audio-in');
    const out = join(dir, 'audio.ogg');
    await writeFile(src, audioBuffer);
    const info = await probe(src);
    if (!info.hasAudio) throw new BotUserError('El archivo no contiene ninguna pista de audio.', 'SIN-AUDIO');
    const seconds = Math.max(0.5, Math.min(maxSeconds, info.durationSec ?? maxSeconds));
    const { audio, silent } = await extractAudioOgg(src, 0, seconds, out);
    return { audio, silent, durationMs: Math.round(seconds * 1000) };
  });
}

/**
 * Convierte una imagen estática (JPG/PNG/WebP) + un audio en un sticker animado con sonido.
 * WhatsApp exige que los stickers con sonido sean WebP animados (>= 2 cuadros); por eso alternamos
 * mínimamente la transparencia de una esquina de 2×2 px para evitar que libwebp colapse los cuadros.
 */
export async function imageAndAudioToSoundSticker(imageBuffer, audioBuffer, options = {}) {
  checkInputSize(imageBuffer);
  checkInputSize(audioBuffer);
  const fit = options.fit ?? 'cortar';
  const meta = options.meta ?? STICKER_META;

  const { audio, silent, durationMs } = await normalizeAudioBuffer(
    audioBuffer,
    options.maxSeconds ?? LIMITS.maxSecondsSound
  );
  if (silent) {
    throw new BotUserError('El audio está completamente en silencio.', 'AUDIO-MUDO');
  }

  const seconds = Math.min(LIMITS.maxSecondsSound, Math.max(1, durationMs / 1000));
  const S = LIMITS.stickerSize;

  // Si ya es un sticker WebP animado válido de 512x512 y menor al límite, solo le ponemos metadatos.
  try {
    const existing = inspectWebp(imageBuffer);
    if (
      existing.animated &&
      existing.frames >= 2 &&
      existing.width === S &&
      existing.height === S &&
      imageBuffer.length <= LIMITS.maxSoundBytes - METADATA_RESERVE
    ) {
      return {
        sticker: addStickerMetadata(imageBuffer, meta),
        audio,
        durationMs: Math.max(durationMs, existing.durationMs),
        animated: true,
        hasAudio: true,
      };
    }
  } catch {
    // No es WebP o no cumple requisitos; lo convertimos con FFmpeg abajo.
  }

  const sticker = await withTempDir(async (dir) => {
    const imgIn = join(dir, 'image-in');
    const webpOut = join(dir, 'sticker.webp');
    await writeFile(imgIn, imageBuffer);

    const info = await probe(imgIn);
    if (!info.hasVideo) throw new BotUserError('No se encontró una imagen válida.', 'SIN-IMAGEM');
    checkResolution(info, LIMITS.maxImagePixels, 'imagen');

    const baseScale =
      fit === 'cortar'
        ? `scale=${S}:${S}:force_original_aspect_ratio=increase:flags=lanczos,crop=${S}:${S}`
        : `scale=${S}:${S}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

    const filter =
      `${baseScale},format=rgba,` +
      `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(eq(mod(N,2),1)*lt(X,2)*lt(Y,2),alpha(X,Y)*0.96,alpha(X,Y))'`;

    for (const quality of [80, 60, 40]) {
      await ffmpeg(
        [
          '-loglevel', 'error',
          '-loop', '1', '-framerate', '2', '-t', seconds.toFixed(2),
          '-i', imgIn,
          '-vf', filter,
          '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(quality),
          '-compression_level', '4', '-loop', '0', '-f', 'webp', webpOut,
        ],
        60_000
      );
      const raw = await readFile(webpOut);
      if (raw.length <= LIMITS.maxSoundBytes - METADATA_RESERVE) {
        return addStickerMetadata(raw, meta);
      }
    }
    throw new BotUserError('La imagen resultó demasiado pesada para el sticker.', 'LIMITE-1MB');
  });

  const webpInfo = inspectWebp(sticker);
  return {
    sticker,
    audio,
    durationMs: Math.max(durationMs, webpInfo.durationMs),
    animated: true,
    hasAudio: true,
  };
}

/**
 * Convierte un video o GIF en un sticker animado con sonido para WhatsApp.
 */
export async function videoToSoundSticker(videoBuffer, options = {}) {
  checkInputSize(videoBuffer);
  const fit = options.fit ?? 'cortar';
  const meta = options.meta ?? STICKER_META;
  const start = Math.max(0, options.startSeconds ?? 0);

  return withTempDir(async (dir) => {
    const src = join(dir, 'video-in');
    const audioOut = join(dir, 'audio.ogg');
    await writeFile(src, videoBuffer);

    const info = await probe(src);
    if (!info.hasVideo) {
      throw new BotUserError('Ese archivo no tiene video ni imagen.', 'SIN-VIDEO');
    }
    if (!info.hasAudio) {
      throw new BotUserError(
        'Este video/GIF no tiene pista de audio. Para crear un sticker con sonido envíame un video con audio, o responde a un audio/nota de voz con una imagen y escribe .sts',
        'SIN-AUDIO'
      );
    }
    checkResolution(info, LIMITS.maxVideoPixels, 'video');

    const total = info.durationSec;
    if (total && start >= total - 0.2) {
      throw new BotUserError(
        `El video solo dura ${total.toFixed(1)} s; elige un segundo inicial menor.`,
        'TRECHO'
      );
    }

    const wanted = Math.min(
      LIMITS.maxSecondsSound,
      Math.max(0.5, options.maxSeconds ?? LIMITS.defaultSeconds)
    );
    const seconds = Math.min(wanted, (total ?? start + wanted) - start);
    if (seconds < 0.2) {
      throw new BotUserError('El fragmento elegido es demasiado corto (mínimo 0.2 s).', 'TRECHO');
    }

    const limit = LIMITS.maxSoundBytes - METADATA_RESERVE;
    const baseFps = Math.min(15, Math.round(info.fps ?? 15)) || 15;

    // Extrae el audio en paralelo mientras decodificamos el video base
    const audioPromise = extractAudioOgg(src, start, seconds, audioOut);

    // Primer paso rápido: recorte/encuadre y recodificación ligera a x264 para acelerar escalones
    // Si libx264 no está disponible en algún entorno, hacemos fallback directo desde src.
    let intermediate = src;
    let interSeek = seekArgs(start);
    let interDur = ['-t', seconds.toFixed(3)];
    let w = LIMITS.stickerSize;
    let h = LIMITS.stickerSize;

    const baseMp4 = join(dir, 'base.mp4');
    try {
      await ffmpeg(
        [
          '-loglevel', 'error',
          ...seekArgs(start),
          '-t', seconds.toFixed(3),
          '-i', src,
          '-map', '0:v:0', '-an', '-sn', '-dn',
          '-vf', framingFilter(fit, baseFps),
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv444p',
          baseMp4,
        ],
        120_000
      );
      const baseInfo = await probe(baseMp4);
      w = baseInfo.width ?? LIMITS.stickerSize;
      h = baseInfo.height ?? LIMITS.stickerSize;
      intermediate = baseMp4;
      interSeek = [];
      interDur = [];
    } catch {
      // Fallback directo sin libx264 (útil en builds mínimos de FFmpeg)
      intermediate = src;
    }

    let sticker;
    for (let i = 0; i < QUALITY_LADDER.length; i++) {
      const step = QUALITY_LADDER[i];
      const outWebp = join(dir, `out-${i}.webp`);
      const filter =
        intermediate === baseMp4
          ? stepFilter(fit, step, w, h)
          : `${framingFilter(fit, step[0])},${stepFilter(fit, step, LIMITS.stickerSize, LIMITS.stickerSize)}`;

      await ffmpeg(
        [
          '-loglevel', 'error',
          ...interSeek,
          ...interDur,
          '-i', intermediate,
          '-an', '-vf', filter,
          '-c:v', 'libwebp_anim', '-lossless', '0',
          '-quality', String(step[1]), '-compression_level', '4',
          '-loop', '0', '-f', 'webp', outWebp,
        ],
        120_000
      );

      const { size } = await stat(outWebp);
      if (size <= limit) {
        sticker = addStickerMetadata(await readFile(outWebp), meta);
        break;
      }
    }

    if (!sticker) {
      throw new BotUserError(
        'No pude comprimir la animación por debajo de 1 MB. Prueba con un clip más corto (por ejemplo: .sts 5).',
        'LIMITE-1MB'
      );
    }

    const webpInfo = inspectWebp(sticker);
    if (!webpInfo.animated || webpInfo.frames < 2) {
      throw new BotUserError(
        'El video es demasiado corto o estático para generar una animación.',
        'SIN-ANIMACION'
      );
    }

    const { audio, silent } = await audioPromise;
    if (silent) {
      throw new BotUserError(
        'El video tiene pista de audio pero está completamente en silencio.',
        'AUDIO-MUDO'
      );
    }

    return {
      sticker,
      audio,
      durationMs: Math.max(webpInfo.durationMs, Math.round(seconds * 1000)),
      trimmed: (total ?? 0) > start + seconds + 0.05,
      clipSeconds: seconds,
      startSeconds: start,
      animated: true,
      hasAudio: true,
    };
  });
}
