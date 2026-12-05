import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export class BotUserError extends Error {
  constructor(message, code = 'ERROR') {
    super(message);
    this.name = 'BotUserError';
    this.code = code;
  }
}

function findWinGetFfmpeg(exe) {
  try {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const packagesDir = join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (!existsSync(packagesDir)) return undefined;
    for (const pkg of readdirSync(packagesDir)) {
      if (!pkg.startsWith('Gyan.FFmpeg')) continue;
      const pkgPath = join(packagesDir, pkg);
      for (const sub of readdirSync(pkgPath)) {
        const candidate = join(pkgPath, sub, 'bin', exe);
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {
    // Ignorar errores de lectura de directorio
  }
  return undefined;
}

function findBinary(envVar, name) {
  const fromEnv = process.env[envVar];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;

  if (process.platform === 'win32') {
    const exe = `${name}.exe`;
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const candidates = [
      join('C:\\ffmpeg\\bin', exe),
      join('C:\\Program Files\\ffmpeg\\bin', exe),
      join(localAppData, 'Microsoft', 'WinGet', 'Links', exe),
      join(homedir(), 'scoop', 'shims', exe),
      join('C:\\ProgramData\\chocolatey\\bin', exe),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    const wingetBin = findWinGetFfmpeg(exe);
    if (wingetBin) return wingetBin;
  }
  return name;
}

export const FFMPEG_BIN = findBinary('FFMPEG_PATH', 'ffmpeg');
export const FFPROBE_BIN = findBinary('FFPROBE_PATH', 'ffprobe');
export const PARALLEL = Math.max(1, Math.min(4, availableParallelism()));

export function runExec(file, args, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const MAX_BUF = 4 * 1024 * 1024;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignorar si ya terminó
      }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      if (stdoutLen < MAX_BUF) {
        stdoutChunks.push(chunk);
        stdoutLen += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrLen < MAX_BUF) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      }
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error.code === 'ENOENT') {
        reject(
          new BotUserError(
            `No se encontró "${file}". Instala FFmpeg (en Termux: pkg install ffmpeg | en Windows: winget install Gyan.FFmpeg).`,
            'NO-FFMPEG'
          )
        );
      } else {
        reject(new BotUserError(`Error ejecutando "${file}": ${error.message}`, 'FFMPEG'));
      }
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (code === 0 && !timedOut) {
        resolve({ stdout, stderr });
        return;
      }
      if (timedOut) {
        reject(
          new BotUserError(
            'El procesamiento tardó demasiado tiempo. Prueba con un clip más corto.',
            'TIMEOUT'
          )
        );
        return;
      }
      reject(
        new BotUserError(
          `Error de FFmpeg: ${(stderr || `código ${code}`).trim().slice(-400)}`,
          'FFMPEG'
        )
      );
    });
  });
}

export function ffmpeg(args, timeoutMs = 90_000) {
  return runExec(FFMPEG_BIN, ['-hide_banner', '-nostdin', '-y', ...args], timeoutMs);
}

export async function withTempDir(work) {
  const dir = await mkdtemp(join(tmpdir(), 'vixth-assist-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function probe(filePath) {
  let out;
  try {
    ({ stdout: out } = await runExec(
      FFPROBE_BIN,
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,avg_frame_rate', '-of', 'json', filePath],
      20_000
    ));
  } catch (err) {
    if (err instanceof BotUserError && err.code === 'NO-FFMPEG') throw err;
    throw new BotUserError('No pude leer ese archivo. Puede estar dañado o en un formato no compatible.', 'ILEGIBLE');
  }

  const data = JSON.parse(out);
  const video = data.streams?.find((s) => s.codec_type === 'video');
  const duration = Number(data.format?.duration);
  const [num, den] = (video?.avg_frame_rate ?? '').split('/').map(Number);
  const fps = num && den ? num / den : undefined;

  return {
    hasVideo: Boolean(video),
    hasAudio: Boolean(data.streams?.some((s) => s.codec_type === 'audio')),
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    width: video?.width,
    height: video?.height,
    fps: fps && Number.isFinite(fps) && fps > 0 && fps < 1000 ? fps : undefined,
  };
}

export async function checkFfmpeg() {
  const problems = [];
  const [encRes, probeRes] = await Promise.allSettled([
    runExec(FFMPEG_BIN, ['-hide_banner', '-encoders'], 5_000),
    runExec(FFPROBE_BIN, ['-version'], 5_000),
  ]);

  if (encRes.status === 'fulfilled') {
    for (const enc of ['libwebp_anim', 'libwebp', 'libopus']) {
      if (!new RegExp(`\\s${enc}\\s`).test(encRes.value.stdout)) {
        problems.push(`FFmpeg no incluye el códec requerido "${enc}".`);
      }
    }
  } else {
    const err = encRes.reason;
    problems.push(err instanceof Error ? err.message : String(err));
  }

  if (probeRes.status === 'rejected') {
    const err = probeRes.reason;
    problems.push(err instanceof Error ? err.message : String(err));
  }

  return problems;
}
