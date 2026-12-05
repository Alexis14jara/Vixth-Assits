# Vixth Assist

Bot de WhatsApp construido con **Node.js** y **Baileys** para generar **stickers con sonido** y descargar videos de TikTok e Instagram con **yt-dlp**.

- **Creador:** NovinhoDev
- **Instagram:** [@novinho.dev](https://instagram.com/novinho.dev)

## Comandos

- `.ayuda` — Vixth Assist se presenta y muestra la guía completa de uso.
- `.sts` — Convierte un video con audio (o una imagen/sticker + audio) en un sticker con sonido.
  - `.sts entero` — Mantiene el cuadro completo sin recortar bordes.
  - `.sts 5` — Limita a 5 segundos (máx. 30 s).
  - `.sts 0:08 12` — Toma 12 segundos empezando en el segundo 8.
- `.tiktok [LINK]` — Descarga y envía un video de TikTok usando `yt-dlp`.
- `.ig [LINK]` — Descarga y envía un Reel/video de Instagram usando `yt-dlp`.

## Publicidad automática (sorteo del 10%)

Después de crear y enviar un sticker con `.sts`, el bot realiza un sorteo (10% sí / 90% no) para enviar un anuncio ofreciendo bots desarrollados desde 0 y a medida con tu contacto de Instagram (`@novinho.dev`) y la imagen que coloques dentro de la carpeta `publicity/` (`.jpg`, `.png` o `.webp`).

## Requisitos

- **Node.js** 18.18 o superior (recomendado Node 20/22 LTS)
- **FFmpeg** con `libwebp_anim` y `libopus`
- **yt-dlp** (para `.tiktok` e `.ig`)
  - Windows (CMD): `winget install yt-dlp.yt-dlp`
  - Termux (Android): `pkg install yt-dlp`

## Activación rápida

- **Windows (CMD):** ejecuta `iniciar-windows.bat` o `npm install && npm start`
- **Termux (Android):** ejecuta `bash iniciar-termux.sh` (o `bash iniciar-termux.sh --pair`)
