import { existsSync, readdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';
import { BotUserError, FFMPEG_BIN, ffmpeg, runExec, withTempDir } from './ffmpeg.js';

const MAX_VIDEO_BYTES = 64 * 1024 * 1024;

function findWinGetYtDlp() {
  try {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const packagesDir = join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (!existsSync(packagesDir)) return undefined;
    for (const pkg of readdirSync(packagesDir)) {
      if (!pkg.toLowerCase().includes('yt-dlp')) continue;
      const pkgPath = join(packagesDir, pkg);
      const direct = join(pkgPath, 'yt-dlp.exe');
      if (existsSync(direct)) return direct;
      for (const sub of readdirSync(pkgPath)) {
        const nested = join(pkgPath, sub, 'yt-dlp.exe');
        if (existsSync(nested)) return nested;
      }
    }
  } catch {
    // Ignorar errores al inspeccionar directorios
  }
  return undefined;
}

function resolveYtDlpCommand() {
  const fromEnv = process.env.YTDLP_PATH || process.env.YT_DLP_PATH;
  if (fromEnv && existsSync(fromEnv)) return { bin: fromEnv, prefixArgs: [] };

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const candidates = [
      'C:\\yt-dlp\\yt-dlp.exe',
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
      join(homedir(), 'scoop', 'shims', 'yt-dlp.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\yt-dlp.exe',
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return { bin: candidate, prefixArgs: [] };
    }
    const wingetBin = findWinGetYtDlp();
    if (wingetBin) return { bin: wingetBin, prefixArgs: [] };
  }

  return { bin: 'yt-dlp', prefixArgs: [] };
}

export const YTDLP_CMD = resolveYtDlpCommand();

async function runYtDlp(args, timeoutMs = 120_000) {
  try {
    return await runExec(YTDLP_CMD.bin, [...YTDLP_CMD.prefixArgs, ...args], timeoutMs);
  } catch (err) {
    if (err instanceof BotUserError && err.code === 'NO-FFMPEG') {
      // Fallback: intentar python3 -m yt_dlp o python -m yt_dlp (útil en Termux / pip)
      for (const py of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
        try {
          return await runExec(py, ['-m', 'yt_dlp', ...args], timeoutMs);
        } catch {
          // Seguir intentando
        }
      }
      throw new BotUserError(
        'No se encontró "yt-dlp". Instálalo (en Windows: winget install yt-dlp.yt-dlp | en Termux: pkg install yt-dlp).',
        'NO-YTDLP'
      );
    }
    throw err;
  }
}

export async function checkYtDlp() {
  try {
    const { stdout } = await runYtDlp(['--version'], 5_000);
    return { ok: true, version: stdout.trim() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Valida que el enlace corresponda a la plataforma solicitada (TikTok o Instagram).
 */
export function validatePlatformUrl(rawUrl, platform) {
  const input = (rawUrl ?? '').trim();
  if (!input) {
    throw new BotUserError(
      platform === 'tiktok'
        ? 'Debes enviar un enlace de TikTok. Ejemplo: .tiktok https://vm.tiktok.com/...'
        : 'Debes enviar un enlace de Instagram. Ejemplo: .ig https://www.instagram.com/reel/...',
      'SIN-LINK'
    );
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new BotUserError('El enlace no es una URL válida.', 'LINK-INVALIDO');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BotUserError('El enlace debe comenzar con http:// o https://.', 'LINK-INVALIDO');
  }

  const host = parsed.hostname.toLowerCase();
  if (platform === 'tiktok') {
    const isTikTok =
      host === 'tiktok.com' ||
      host.endsWith('.tiktok.com') ||
      host === 'tiktokv.com' ||
      host.endsWith('.tiktokv.com');
    if (!isTikTok) {
      throw new BotUserError('Ese enlace no parece ser de TikTok.', 'LINK-PLATAFORMA');
    }
  } else if (platform === 'ig') {
    const isIg =
      host === 'instagram.com' ||
      host.endsWith('.instagram.com') ||
      host === 'instagr.am' ||
      host.endsWith('.instagr.am');
    if (!isIg) {
      throw new BotUserError('Ese enlace no parece ser de Instagram.', 'LINK-PLATAFORMA');
    }
  }

  return parsed.toString();
}

export function extractFirstUrl(text) {
  const match = /https?:\/\/\S+/i.exec(text ?? '');
  return match?.[0];
}

/**
 * Descarga un video de TikTok o Instagram usando yt-dlp y lo devuelve en Buffer MP4 listo para WhatsApp.
 */
export async function downloadSocialVideo(rawUrl, platform) {
  const url = validatePlatformUrl(rawUrl, platform);

  return withTempDir(async (dir) => {
    const outputTemplate = join(dir, 'media.%(ext)s');
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--max-filesize', '50M',
      '-f', 'bv*[vcodec^=avc1][ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
      '--merge-output-format', 'mp4',
      '-o', outputTemplate,
    ];

    if (isAbsolute(FFMPEG_BIN)) {
      args.push('--ffmpeg-location', FFMPEG_BIN);
    }

    args.push('--', url);

    try {
      await runYtDlp(args, 120_000);
    } catch (err) {
      if (err instanceof BotUserError && err.code === 'NO-YTDLP') throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (/no video formats found|there is no video/i.test(msg)) {
        throw new BotUserError(
          'Esa publicación no contiene un video descargable (puede ser solo imagen o privada).',
          'SIN-VIDEO'
        );
      }
      if (/private|login|cookies|sign in|403|404/i.test(msg)) {
        throw new BotUserError(
          'No pude descargar ese enlace (el video es privado, fue eliminado o requiere inicio de sesión).',
          'NO-DISPONIBLE'
        );
      }
      throw new BotUserError(
        'No pude descargar ese video con yt-dlp. Verifica que el enlace sea público y válido.',
        'DESCARGA-ERROR'
      );
    }

    const files = readdirSync(dir).filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
    if (!files.length) {
      throw new BotUserError('yt-dlp no generó ningún archivo de video.', 'SIN-ARCHIVO');
    }

    let filePath = join(dir, files[0]);
    const ext = extname(filePath).toLowerCase();

    if (ext !== '.mp4') {
      const mp4Path = join(dir, 'converted.mp4');
      await ffmpeg(
        [
          '-loglevel', 'error',
          '-i', filePath,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
          '-movflags', '+faststart',
          mp4Path,
        ],
        120_000
      );
      filePath = mp4Path;
    }

    const info = await stat(filePath);
    if (!info.size) {
      throw new BotUserError('El video descargado está vacío.', 'VACIO');
    }
    if (info.size > MAX_VIDEO_BYTES) {
      throw new BotUserError(
        'El video supera el límite de 64 MB para enviarlo por WhatsApp.',
        'TAMANO'
      );
    }

    const buffer = await readFile(filePath);
    return { buffer, mimetype: 'video/mp4', size: info.size };
  });
}
