export const BOT_NAME = 'Vixth Assist';
export const CREATOR_NAME = 'NovinhoDev';
export const CREATOR_INSTAGRAM = 'novinho.dev';

export const COMMAND_HELP = '.ayuda';
export const COMMAND_STICKER_SOUND = '.sts';
export const COMMAND_TIKTOK = '.tiktok';
export const COMMAND_IG = '.ig';

export const STICKER_META = {
  packName: BOT_NAME,
  publisher: `${CREATOR_NAME} (@${CREATOR_INSTAGRAM})`,
  emojis: ['🔊', '🎵'],
};

export const LIMITS = {
  stickerSize: 512,
  maxStaticBytes: 100_000,
  maxAnimatedBytes: 500_000,
  maxSoundBytes: 1_000_000,
  maxInputBytes: 16 * 1024 * 1024,
  maxSecondsNormal: 10,
  maxSecondsSound: 30,
  defaultSeconds: 10,
  maxAudioBytes: 400_000,
  maxVideoPixels: 4096 * 2304,
  maxImagePixels: 100_000_000,
};
