/* ============================================================
   lib/heroInk.ts — tinta e zona de leitura do herói do Now Playing
   (selo, título, artista, álbum, ficha técnica, estado vazio).

   O herói não tem superfície própria: o texto fica solto sobre o fundo
   animado. Até 08/12/2026 ele usava a escala do TEMA direto, e o print do
   CEO mostrou o título claro sobre a mancha quase branca da Riso, o selo e
   os valores da ficha ("48 kHz", "24 bits") sumindo. Com tema claro e
   WebGL era pior: canvas preto fixo e --fg-1 escuro do tema.

   Duas peças, a mesma conta (irmã de lib/lyricsInk.ts):
     - ZONA DE LEITURA: véu esfumado atrás do bloco de texto, na cor do
       canvas que está atrás (WebGL: preto = --scrim-rgb; 2D: o canvas do
       tema, então nunca escurece um tema claro). O alpha do platô é o
       daqui; a forma (elipse sem aresta) é do CSS (.np__reading::before).
     - ESCALA LOCAL: --np-fg-* medidos contra as superfícies plausíveis já
       compostas com o véu. Cada papel passa no pior ponto.

   Pior fundo do WebGL: as cenas pintam ink/ink2 sobre o preto com teto de
   luminância de ÁREA 0,22 (leva de 08/12), conferido no lab (Riso 0,19-0,20).
   Ponto e linha fina podem passar disso: não são área atrás de letra.
   No 2D o fundo é o canvas do tema com traço fino de ink (alpha baixo):
   o piso se mede contra o canvas, e o véu no tom do canvas acalma o traço.

   Variáveis próprias (--np-*), não --fg-*: o estado vazio tem botões
   sobre --bg-paper que precisam da escala do tema intacta.
   ============================================================ */

import { contrastRatio, cssColorToRgb, hexToHsl, relLuminance } from "./color";
import { walkToContrast } from "./lyricsInk";

type Rgb = { r: number; g: number; b: number };

export type HeroRole = "--np-fg-1" | "--np-fg-2" | "--np-fg-4" | "--np-fg-5" | "--np-fg-7";
export type HeroInkVar = HeroRole | "--np-tag-fg" | "--np-tag-bg" | "--np-veil";
type ThemeVar = "--fg-1" | "--fg-2" | "--fg-4" | "--fg-5" | "--fg-7";

/** Pior luminância de área atrás do texto com o WebGL: o teto que as cenas
    garantem (0,22). Medido no lab em 08/12: Riso 0,19-0,20, Tinta 0,14 na
    região do herói. */
export const GL_WORST_AREA_Y = 0.22;
/** Alpha do véu no platô. WebGL: o mínimo que leva o tom mais apagado da
    escala (--np-fg-5, 11-12 px) a 4,5:1 sobre o pior fundo. A fase 1 usava
    0,40 com a escala mais funda; no lab o véu lia como sombra na mancha.
    Escala mais clara + teto medido = 0,28. */
export const HERO_VEIL_GL = 0.28;
/** 2D: véu no tom do próprio canvas, só para calar o traço atrás da letra. */
export const HERO_VEIL_2D = 0.5;
/** Lavagem do acento no selo (a mesma 12 % do --blue-bg adaptativo). */
export const HERO_TAG_WASH = 0.12;

/** Papel de cada tom e o piso dele no pior ponto. O título é texto grande
    (3:1 bastaria); mira 4,5:1 para ter folga. */
export const HERO_MIN_RATIO: Readonly<Record<HeroRole | "--np-tag-fg", number>> = {
  "--np-fg-1": 4.5, // título, artista em foco
  "--np-fg-2": 4.5, // artista, valores da ficha
  "--np-fg-4": 4.5, // rótulos da ficha (kHz, bits, FLAC)
  "--np-fg-5": 4.5, // álbum, linha Saída/DSP, dica do estado vazio
  "--np-fg-7": 3, // separadores, sublinhado, ponto pausado (não é texto)
  "--np-tag-fg": 4.5, // texto e ponto do selo "Tocando agora"
};

/** Escala clara de desenho do herói sobre o véu escuro (WebGL). Neutra: a
    moldura é acromática; a cor vem do selo (acento da capa). Degraus de L
    HSL 0,96 / 0,91 / 0,87 / 0,84 / 0,69, que já passam no pior ponto com o
    véu (6,0 / 5,4 / 4,9 / 4,5 / 3,0:1). A hierarquia fina fica no tamanho
    e no peso; a cor só separa os degraus. */
export const HERO_LIGHT_INK: Readonly<Record<HeroRole, string>> = {
  "--np-fg-1": "#f5f5f5",
  "--np-fg-2": "#e8e8e8",
  "--np-fg-4": "#dedede",
  "--np-fg-5": "#d6d6d6",
  "--np-fg-7": "#b0b0b0",
};
/** Escala escura de reserva (o carbono do :root), para 2D claro sem tema lido. */
export const HERO_DARK_INK: Readonly<Record<HeroRole, string>> = {
  "--np-fg-1": "#171717",
  "--np-fg-2": "#262626",
  "--np-fg-4": "#525252",
  "--np-fg-5": "#737373",
  "--np-fg-7": "#b0b0b0",
};
/** Texto sobre o botão primário claro: espelho de --on-scrim-ink (o CSS
    usa o token; aqui só para o teste medir). */
export const HERO_ON_LIGHT = "#111111";

const ROLES: readonly HeroRole[] = ["--np-fg-1", "--np-fg-2", "--np-fg-4", "--np-fg-5", "--np-fg-7"];
const THEME_OF: Readonly<Record<HeroRole, ThemeVar>> = {
  "--np-fg-1": "--fg-1",
  "--np-fg-2": "--fg-2",
  "--np-fg-4": "--fg-4",
  "--np-fg-5": "--fg-5",
  "--np-fg-7": "--fg-7",
};
/** Abaixo disto texto claro vence o escuro (mesmo corte do lyricsInk). */
const DARK_SURFACE_Y = 0.18;
const GL_CANVAS: Readonly<Rgb> = { r: 0, g: 0, b: 0 };

const clamp255 = (v: number) => Math.round(Math.max(0, Math.min(255, v)));
export const rgbHex = (c: Rgb) => "#" + [c.r, c.g, c.b].map((v) => clamp255(v).toString(16).padStart(2, "0")).join("");
const lumOf = (c: Rgb) => relLuminance(rgbHex(c)) ?? 0;

/** Cinza sRGB com a luminância relativa pedida. */
export function grayForY(y: number): Rgb {
  const c = y <= 0.0031308 ? 12.92 * y : 1.055 * Math.pow(y, 1 / 2.4) - 0.055;
  const v = c * 255;
  return { r: v, g: v, b: v };
}

/** `top` com alpha sobre `under`, em sRGB (a conta do navegador). */
export function over(top: Rgb, alpha: number, under: Rgb): Rgb {
  const a = Math.max(0, Math.min(1, alpha));
  return {
    r: top.r * a + under.r * (1 - a),
    g: top.g * a + under.g * (1 - a),
    b: top.b * a + under.b * (1 - a),
  };
}

/** Cor CSS com alpha ("#rrggbb", "rgb()", "rgba()") → {rgb, alpha}. */
export function parseCssAlpha(value: string | null | undefined): { rgb: Rgb; alpha: number } | null {
  const v = (value ?? "").trim();
  const rgb = cssColorToRgb(v);
  if (!rgb) return null;
  const m = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/.exec(v);
  const alpha = m ? Math.max(0, Math.min(1, +m[1])) : 1;
  return { rgb, alpha };
}

const rgba = (c: Rgb, a: number) => `rgba(${clamp255(c.r)}, ${clamp255(c.g)}, ${clamp255(c.b)}, ${a})`;

/** Caminha um tom até o piso contra `baseY`, afastando-se do fundo. Tom
    que nasce do lado errado (claro sobre claro) parte do espelho dele. */
function toFloor(hex: string, lightText: boolean, baseY: number, target: number): string {
  const hsl = hexToHsl(hex);
  if (!hsl) return hex;
  const y = relLuminance(hex) ?? 0;
  const rightSide = lightText ? y >= baseY : y <= baseY;
  if (rightSide && contrastRatio(y, baseY) >= target) return hex;
  let l = hsl.l;
  if (lightText && y < baseY) l = Math.max(l, 1 - l);
  if (!lightText && y > baseY) l = Math.min(l, 1 - l);
  return walkToContrast(hsl.h, hsl.s, Math.round(l * 100) / 100, lightText ? 1 : -1, baseY, target);
}

export interface HeroInkInput {
  /** Motor WebGL montado (canvas preto fixo). */
  gl: boolean;
  /** --bg-canvas do tema (2D). */
  canvas: Rgb | null;
  /** Escala do tema (2D parte dela). */
  theme?: Partial<Record<ThemeVar, Rgb | null>>;
  /** --blue-fg: o acento que o selo usa. */
  accent: Rgb | null;
  /** --blue-bg (2D): lavagem ou container do tema, com alpha. */
  tagBg?: { rgb: Rgb; alpha: number } | null;
}

export interface HeroInk {
  vars: Partial<Record<HeroInkVar, string>>;
  /** Superfícies (já com o véu) contra as quais o texto foi medido. */
  surfaces: Rgb[];
  /** Pior superfície atrás do texto do selo. */
  tagSurface: Rgb;
}

/** Escala do herói + véu. null quando não há o que medir (2D sem canvas
    legível): o CSS cai na escala do tema. */
export function heroInk(i: HeroInkInput): HeroInk | null {
  const vars: Partial<Record<HeroInkVar, string>> = {};
  let surfaces: Rgb[];
  let veil: Rgb;
  let veilAlpha: number;
  let start: (r: HeroRole) => string;

  if (i.gl) {
    veil = GL_CANVAS;
    veilAlpha = HERO_VEIL_GL;
    surfaces = [GL_CANVAS, grayForY(GL_WORST_AREA_Y)].map((s) => over(veil, veilAlpha, s));
    start = (r) => HERO_LIGHT_INK[r];
  } else {
    if (!i.canvas) return null;
    veil = i.canvas;
    veilAlpha = HERO_VEIL_2D;
    surfaces = [i.canvas];
    const light = lumOf(i.canvas) < DARK_SURFACE_Y;
    start = (r) => {
      const t = i.theme?.[THEME_OF[r]];
      return t ? rgbHex(t) : (light ? HERO_LIGHT_INK : HERO_DARK_INK)[r];
    };
  }

  const ys = surfaces.map(lumOf);
  const lightText = Math.min(...ys) < DARK_SURFACE_Y;
  // Texto claro perde contraste na superfície mais clara; escuro, na mais escura.
  const worst = surfaces[ys.indexOf(lightText ? Math.max(...ys) : Math.min(...ys))];
  const baseY = lumOf(worst);
  for (const r of ROLES) vars[r] = toFloor(start(r), lightText, baseY, HERO_MIN_RATIO[r]);

  // Selo: o acento sobre a própria lavagem, sobre o pior ponto. Não passando,
  // o acento clareia (ou escurece) mantendo o matiz.
  const accent = i.accent ?? cssColorToRgb(vars["--np-fg-1"]!)!;
  let tagSurface: Rgb;
  if (i.gl) {
    tagSurface = over(accent, HERO_TAG_WASH, worst);
    vars["--np-tag-bg"] = rgba(accent, HERO_TAG_WASH);
  } else {
    const bg = i.tagBg ?? { rgb: accent, alpha: HERO_TAG_WASH };
    tagSurface = over(bg.rgb, bg.alpha, worst);
  }
  const tagY = lumOf(tagSurface);
  vars["--np-tag-fg"] = toFloor(rgbHex(accent), tagY < DARK_SURFACE_Y, tagY, HERO_MIN_RATIO["--np-tag-fg"]);
  vars["--np-veil"] = rgba(veil, veilAlpha);
  return { vars, surfaces, tagSurface };
}

/** Razão de contraste entre um tom e uma superfície (para teste e relatório). */
export function ratioOn(hex: string, surface: Rgb): number {
  return contrastRatio(relLuminance(hex) ?? 0, lumOf(surface));
}
