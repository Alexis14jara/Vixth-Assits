#!/data/data/com.termux/files/usr/bin/bash
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Instalando Node.js en Termux..."
  pkg update -y && pkg install -y nodejs-lts
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Instalando FFmpeg en Termux..."
  pkg install -y ffmpeg
fi

if ! command -v yt-dlp >/dev/null 2>&1; then
  echo "Instalando yt-dlp en Termux..."
  pkg install -y yt-dlp || { pkg install -y python && pip install -U yt-dlp; }
fi

if [ ! -d "node_modules" ]; then
  echo "Instalando dependencias..."
  npm install
fi

node src/index.js "$@"
