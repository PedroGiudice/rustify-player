// src/components/waveMask.ts — desenha as barras do perfil (lib/waveProfile)
// como máscara alfa num data URL. O seek aplica a mesma máscara em duas
// camadas de cor (resto e tocado), então tema e hover mudam a cor por CSS,
// sem redesenhar.
import { waveBars } from "../lib/waveProfile";

export const BAR_W = 2;
export const BAR_GAP = 1;

export interface WaveLayout {
  /** Tamanho do canvas em pixels de verdade. */
  w: number;
  h: number;
  /** Barras em pixels de verdade, inteiros: [x, y, largura, altura]. */
  rects: [number, number, number, number][];
}

/**
 * Onde cada barra cai, já em pixels de verdade (CSS x dpr, com o zoom do
 * Tweaks). Tudo inteiro: com o zoom 1,15 do dono, desenhar em px de CSS
 * escalados punha as bordas em meio pixel e as barras saíam macias, com o
 * vão entre elas borrado. A altura tem a mesma paridade da caixa, então a
 * barra fica exatamente no meio (nunca meio pixel acima). O bloco de barras
 * fica centrado na largura: o contorno começa e termina à mesma distância
 * das pontas do trilho, junto dos dois tempos.
 */
export function waveLayout(profile: ArrayLike<number>, width: number, height: number, dpr = 1): WaveLayout | null {
  if (width <= 0 || height <= 0) return null;
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (w <= 0 || h <= 0) return null;
  const barW = Math.max(1, Math.round(BAR_W * dpr));
  const gap = Math.max(1, Math.round(BAR_GAP * dpr));
  const step = barW + gap;
  const n = Math.max(1, Math.floor((w + gap) / step));
  const x0 = Math.max(0, Math.floor((w - (n * step - gap)) / 2));
  const rects: WaveLayout["rects"] = waveBars(profile, n).map((f, i) => {
    let bh = Math.min(h, Math.max(1, Math.round(f * h)));
    if ((h - bh) % 2 !== 0) bh = bh < h ? bh + 1 : bh - 1;
    return [x0 + i * step, (h - bh) / 2, barW, bh];
  });
  return { w, h, rects };
}

export function makeWaveMask(profile: ArrayLike<number>, width: number, height: number, dpr = 1): string | null {
  const layout = waveLayout(profile, width, height, dpr);
  if (!layout) return null;
  const canvas = document.createElement("canvas");
  canvas.width = layout.w;
  canvas.height = layout.h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = "#000";
  for (const [x, y, bw, bh] of layout.rects) ctx.fillRect(x, y, bw, bh);
  return canvas.toDataURL("image/png");
}
