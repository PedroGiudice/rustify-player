/* ============================================================
   ui-lab/lab/presets.ts — os ajustes que o CEO usa de fato.

   Lidos em 08/12/2026 de uma CÓPIA do localStorage do app na cmr-auto
   (~/.local/share/dev.cmr.rustifyplayer/localstorage, SQLite, por scp;
   nada falou com o app). `fetch_fixtures.py --localstorage` refaz a
   leitura e grava fixtures-real/localstorage.json, que o lab usa no lugar
   deste arquivo quando `fx=real`. Só ficam aqui as chaves que mudam a
   tela; a ponte vai desligada (no lab ela não existe).
   ============================================================ */

export const CEO_TWEAKS: Record<string, unknown> = {
  fontUI: "Baumans",
  fontMono: "Righteous",
  scale: 1.1,
  density: "normal",
  sidebar: "icons",
  type: "body",
  glow: 0.05,
  lyricsGlass: 1,
  lyricsVisible: true,
  bgInk: "#171717",
  eqSpectrumOverlay: true,
  bgBassGain: 0.4,
  bgMidGain: 0.35,
  bgTrebleGain: 0.1,
  bgSmoothing: 1,
  bgSpeed: 0.4,
  bgBeatMode: "pulse",
  bgBeatDepth: 0.05,
  loudnessNorm: true,
  loudnessTarget: -12,
  adaptiveInk: true,
  bgInkCycle: true,
  adaptiveAccent: true,
  remoteBridge: false,
  bgEngine: "webgl",
  bgScene: "riso",
  reliefLines: "contours",
  reliefShape: "detailed",
  reliefSurface: "solid",
  __dirty: ["lyricsGlass", "glow"],
};

/** Outras chaves do localStorage que mudam a tela. */
export const CEO_STORAGE: Record<string, string> = {
  "kv-volume": "1",
  "kv-pinned-playlists": JSON.stringify(["Trance", "Rap & Hip-Hop", "Funk & Soul"]),
  "kv-crate-dest": "Rap & Hip-Hop",
  "kv-crate-tidal-dest": "Funk & Soul",
  "rustify-lyrics-card": JSON.stringify({ x: 646.40625, y: 19.625, w: 759, h: 777 }),
  "rustify-norm-enabled": "true",
};
