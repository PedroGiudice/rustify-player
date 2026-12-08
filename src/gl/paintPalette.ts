/* ============================================================
   gl/paintPalette.ts — as 6 camadas de cor da Tinta, sem GL.

   Por quê (11/10, no app): a Tinta usava ink e ink2 tal como vinham
   da capa. Capa clara e de um tom só (Zero, do Yung Buda: ink e ink2
   verde-limão quase iguais) acendeu o fundo inteiro — 93% dos pixels
   numa faixa de luminância 0,6-0,8, média 0,73, matiz único.

   Regra: o BRILHO de cada camada é fixo (degraus de L do OKLab, do
   quase preto a um claro com teto) e a capa decide só o TOM e a
   saturação. As camadas escuras levam o tom de ink; as claras, o de
   ink2. Quando ink2 não serve como segundo tom (cinza, ou a menos de
   25° de ink), as claras giram 20° na direção do creme (70°) e as
   escuras recuam 10° no sentido oposto: o fundo nunca sai
   monocromático, a luz sobre a tinta esquenta (como no esboço
   aprovado, vermelho com realce creme) e o verde escuro não vira oliva.

   Puro e testável; paintLayers não aloca (escreve em `out`).
   ============================================================ */

import { linToSrgb, oklchToLinInto, srgbToLin, srgbToOklch } from "../lib/color";

// Conversões OKLCH: fonte única em lib/color.ts (as mesmas matrizes).
export { srgbToOklch };
export type { Oklch } from "../lib/color";

export const PAINT_LAYERS = 6;

/** L do OKLab por camada, da mais funda à mais clara. Y (luminância
    relativa) fica perto de L³: ~0,003 na funda e ~0,2 na clara.

    08/12/2026 (legibilidade do Now Playing): a escada de 11/10 ia até
    0,79 (Y ~0,49) e, com a luz rasante e o reflexo, a zona clara chegava
    a Y 0,5 de área no gl-bench em qualquer capa, com média do quadro
    0,18; o título claro some em cima. As duas fundas ficam; as de cima
    encolhem para o teto 0,55 com degraus iguais (0,06 de L, ainda
    distintos a olho). Medido no gl-bench (VM, 1857x1048, 4 paletas):
    área mais clara 0,52 -> ~0,21, média 0,18 -> ~0,08. */
export const PAINT_L = [0.15, 0.3, 0.37, 0.43, 0.49, 0.55] as const;

/** Teto de croma: tinta saturada demais vira néon atrás da interface. */
const C_MAX_DARK = 0.2;
const C_MAX_LIGHT = 0.17;
/** Abaixo disso o acento não é segundo tom: está perto demais de ink. */
const MIN_HUE_GAP = 25;
const HUE_SHIFT = 20;
/** No mesmo caso, as escuras recuam do creme: o verde-limão escuro não
    vira oliva (CEO, 11/10: "mais saturado no verde"). */
const HUE_BACK = 10;
const CREAM_HUE = 70;

/** Luminância relativa (WCAG) de um sRGB 0..1. */
export function relLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);
}

const inGamut = (out: Float32Array, o: number) =>
  out[o] >= -1e-5 && out[o] <= 1 + 1e-5 && out[o + 1] >= -1e-5 && out[o + 1] <= 1 + 1e-5 && out[o + 2] >= -1e-5 && out[o + 2] <= 1 + 1e-5;

/** Escreve em out[o..o+2] o sRGB 0..1 de OKLCH(L, C, h), reduzindo o
    croma (busca binária) até caber no sRGB. L e h se preservam. A Riso
    usa o mesmo (gl/scenes/riso.ts, risoInks). */
export function writeOklch(L: number, C: number, h: number, out: Float32Array, o: number): void {
  oklchToLinInto(L, C, h, out, o);
  if (!inGamut(out, o)) {
    let lo = 0, hi = C;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) / 2;
      oklchToLinInto(L, mid, h, out, o);
      if (inGamut(out, o)) lo = mid;
      else hi = mid;
    }
    oklchToLinInto(L, lo, h, out, o);
  }
  for (let i = 0; i < 3; i++) {
    const v = out[o + i] < 0 ? 0 : out[o + i] > 1 ? 1 : out[o + i];
    out[o + i] = linToSrgb(v);
  }
}

const hueDist = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/** Interpola matiz pelo arco mais curto. */
function mixHue(a: number, b: number, t: number): number {
  let d = (((b - a) % 360) + 540) % 360 - 180;
  const h = a + d * t;
  return ((h % 360) + 360) % 360;
}

/** Gira `h` de `by` graus na direção (arco mais curto) de `toward`. */
function rotateToward(h: number, toward: number, by: number): number {
  const d = (((toward - h) % 360) + 540) % 360 - 180;
  return (((h + Math.sign(d || 1) * by) % 360) + 360) % 360;
}

const smooth = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * As 6 camadas da Tinta em sRGB 0..1, da mais funda à mais clara,
 * escritas em `out` (length >= 18). `ink` e `ink2` em sRGB 0..1.
 */
export function paintLayers(ink: ArrayLike<number>, ink2: ArrayLike<number>, out: Float32Array): void {
  const a = srgbToOklch(ink[0], ink[1], ink[2]);
  const b = srgbToOklch(ink2[0], ink2[1], ink2[2]);
  let hA = a.h;
  let hB = b.h;
  let cB = b.c;
  if (b.c < 0.03 || hueDist(a.h, b.h) < MIN_HUE_GAP) {
    hB = rotateToward(a.h, CREAM_HUE, HUE_SHIFT);
    hA = rotateToward(a.h, CREAM_HUE, -HUE_BACK);
    cB = a.c;
  }
  const cA = Math.min(a.c, C_MAX_DARK);
  cB = Math.min(cB, C_MAX_LIGHT);
  for (let k = 0; k < PAINT_LAYERS; k++) {
    const t = k / (PAINT_LAYERS - 1);
    const w = smooth(0.35, 0.85, t);
    const L = PAINT_L[k];
    // Camada funda tem menos croma (tinta escura é densa, não néon).
    const C = (cA * (1 - w) + cB * w) * (0.7 + 0.3 * Math.min(1, t * 2));
    writeOklch(L, C, mixHue(hA, hB, w), out, k * 3);
  }
}
