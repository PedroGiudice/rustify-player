/* ============================================================
   scenes/lava.ts — Lava: cera de lava lamp em tela inteira.

   Nasceu de um vídeo de lava lamp que o CEO apontou (dez/2026); os dois
   caminhos descartados antes desta (tubos de vidro, campo de ruído) e as
   medições estão em docs/contexto/20122026-cena-lava.md. A geometria (o
   ciclo de cada
   emissor, montes, corpos soltos e o regulador de cobertura) mora em
   lavaModel.ts, na CPU; aqui ficam o shader, a cor e a reação ao som.

   Duas camadas de cera que nunca se somam: a da frente é o que sobe da
   base, a de trás o que desce do topo. Encostar não funde.

   A PELE (rodada de luz, alvo: o close 06 do vídeo). A cor é uma rampa de
   calor em OKLCH em que claridade e matiz andam juntos: o fundo da rampa é
   brasa (escura, ~15° para o vermelho), o meio o tom de ink, o alto âmbar
   (~18° para o amarelo; no azul, do violeta ao ciano). O calor do pixel
   soma a espessura (quanto o campo passa do limiar), a ALTURA DENTRO DO
   CORPO (a base de cada massa esquenta e clareia, o topo esfria), o
   degradê da tela (mais quente embaixo), o kick e os médios. Aro pela
   direção da luz (de baixo): fundo e largo em cima, fino nos lados, e
   embaixo uma borda mais clara e quente. A camada de trás é a mesma cera,
   mais escura e puxada para a brasa; onde a frente a cobre, a frente fica
   mais quente (translucidez, crescendo devagar para dentro: um contorno
   só) e a de trás recebe sombra de contato larga, que cai acima do corpo
   da frente (a luz vem de baixo). Gota pequena não leva aro nem sombra.
   Halo curto e emissivo em volta da cera; o resto é preto puro.

   VARIANTES DA PELE (30/12/2026, em avaliação; gl/meta.ts LAVA_LOOKS): o
   CEO achou a pele acima "console anos 2000". A geometria e o campo são os
   mesmos; muda só o passe 2, um programa por variante (lookSkin), com a cor
   em lavaLookColors. "original" segue no FS_SKIN intacto (imagem idêntica
   byte a byte no gl-bench). Vidro: corpo transparente, aro fino + Fresnel
   pela espessura. Contorno: silhueta e duas isolinhas do campo. Fosca:
   brilho pela espessura, halo pela cauda do campo, grão de filme.

   TUBULAÇÃO:
     passe 1, a 1/FIELD_SCALE por eixo e A CADA FIELD_EVERY QUADROS: campo
       e altura-no-corpo das duas camadas (todas as elipses, shader
       desenrolado com índices constantes) numa coordenada com deformação
       de domínio lenta. RGBA16F quando o contexto renderiza nele (extensão
       e framebuffer completo, makeTarget confere); senão RGBA8 com tudo
       comprimido. O formato usado sai em lavaFieldFormat() e no JSON do
       gl-bench;
     passe 2, a cada quadro e em resolução cheia: lê o campo (perto da
       cera, com reconstrução B-spline cúbica em 4 leituras bilineares: a
       bilinear fazia escada de 4 px no pescoço e faixas nos montes) e
       sombreia; longe da cera sai preto antes da pele.
   No ambient parado a cena desenha direto a 1/4 (ambientDirect), com o
   campo de pelo menos FIELD_MIN_ROWS linhas.

   CUSTO (medido em dez/2026, ver scripts/gl-bench/README.md): na GPU da
   cmr-auto, desenhar em framebuffer próprio custa ~6 ms por quadro em
   1857x1048 qualquer que seja o tamanho do desenho (até 8x8 pixels custou
   o mesmo) e cresce com o tamanho da tela; a aritmética das elipses custa
   ~3 ms. Por isso o campo é refeito a cada 2 quadros: a cera anda ~0,7 px
   por quadro a 1048 linhas, e a forma a 30 Hz não aparece; a pele, o kick
   e a cor seguem a 60 Hz. Pixel longe da cera (e do halo) sai antes da
   pele (~2 ms a menos na mesma placa). Transform feedback no lugar do
   framebuffer custou 49 ms lá: descartado.

   REAÇÃO (relativa à faixa, curva de gl/react.ts):
     - graves (swell, por drive): viram CALOR por um envelope lento (tau
       1,5 s), que acelera a cera (a posição é integrada aqui, nunca
       relógio vezes sinal) e a incha ~4 %;
     - médios (midLift, por drive): miolo mais quente;
     - kick: detectado no onset, força pelo pulse (gl/kick.ts; beat depth 0
       ou beat desligado = nenhum evento): uma onda de calor sobe da base,
       sem flash;
     - agudos: não mexem na cena.
   ============================================================ */

import { FS_COMMON, HEAD, VS_TRI } from "../glsl";
import { makeProgram, makeTarget, type Program, type Target } from "../glkit";
import type { GlScene, SceneCtx, SceneDef, ScenePalette } from "../scene";
import type { GlSignal } from "../signal";
import { drive } from "../react";
import { createKickTrigger, stepKickTrigger, type KickTrigger } from "../kick";
import { srgbToOklch, writeOklch } from "../paintPalette";
import { glLavaLook, type LavaLook } from "../meta";
import {
  LAVA_ELLS,
  LAVA_S,
  LAVA_T,
  LAVA_WARP,
  createLavaModel,
  fitLava,
  lavaDeformed,
  stepLavaModel,
  type LavaModel,
} from "./lavaModel";

/* ---------- sondas do gl-bench ----------
   Estado de módulo, lido só pelo scripts/gl-bench (máscara de cobertura,
   pior caso de brilho, formato do buffer): é com elas que se confere o teto
   de brilho e a cobertura depois de qualquer mudança na cena. O bench as
   zera no fim da rodada; no app ninguém as liga. */

/** Formato do buffer do campo que o contexto aceitou (null = nunca criado). */
let fieldFormat: "RGBA16F" | "RGBA8" | null = null;
export function lavaFieldFormat(): "RGBA16F" | "RGBA8" | null {
  return fieldFormat;
}
/** Máscara de diagnóstico do gl-bench: R = cera (qualquer camada), G = frente,
    B = trás. */
let debugMask = false;
export function setLavaDebugMask(on: boolean): void {
  debugMask = on;
}
/** Força a onda de calor do kick numa altura (lado menor) e força 0..1: a
    foto do pior caso de brilho no gl-bench. null = a onda de verdade. */
let kickProbe: { y: number; amp: number } | null = null;
export function setLavaKickProbe(p: { y: number; amp: number } | null): void {
  kickProbe = p;
}

/* ---------- constantes nomeadas ---------- */

/** Ritmo contra o vídeo de referência: 0,6 = mais calma que o vídeo. Escolha
    do protótipo (a 1,0 a cera disputava atenção com a letra); o CEO ainda não
    julgou o ritmo no app. */
export const LAVA_RITMO = 0.6;
/** O calor (graves) no máximo acelera a cera em +50 %... */
export const LAVA_HEAT_SPEED = 0.5;
/** ...e a incha nisto. */
export const LAVA_HEAT_SWELL = 0.04;
/** Envelope do calor (s, tempo real): esquenta e esfria, não pulsa a cada
    bumbo (o swell sobe a cada batida). */
export const LAVA_HEAT_TAU = 1.5;
/** Médios no máximo somam isto ao calor do miolo. */
export const LAVA_MID_HEAT = 0.12;
/** Onda de calor do kick: velocidade (lado menor/s de relógio), tau (s) e
    ganho. O ganho é baixo para o pico de área ficar >= 0,01 abaixo do teto
    de 0,22 mesmo na capa mais clara (verde-limão). */
const KICK_WAVE_V = 0.8;
const KICK_WAVE_TAU = 0.9;
export const LAVA_KICK_GAIN = 0.03;
/** Deformação de domínio: amplitude (lado menor; mora no modelo, que mata e
    faz nascer os corpos além dela), frequência espacial e o período (s de
    vídeo) do caminho circular no ruído. Circular para ser periódico: o
    tempo do ruído não cresce sem limite numa sessão longa. */
const WARP_AMP = LAVA_WARP;
const WARP_FREQ = 1.6;
const WARP_PERIOD = 157;
/** O campo é calculado a 1/FIELD_SCALE da saída por eixo... */
export const FIELD_SCALE = 4;
/** ...mas com pelo menos FIELD_MIN_ROWS linhas: no ambient direto a cena
    desenha a 1/4 e o campo a 1/16 ficava com 56 linhas em pé (411x891),
    grosso demais (39 dB contra o caminho cheio; com o piso, ver README). */
const FIELD_MIN_ROWS = 128;
/** ...e refeito a cada FIELD_EVERY quadros (ver CUSTO no cabeçalho). */
export const FIELD_EVERY = 2;
/** Reserva em 8 bits: campo v = f/4 (0..4), altura-no-corpo v = h/4 + 0,5. */
const ENC8_F = 0.25;
const ENC8_H = 0.25;

/* Larguras em pixels a REF_ROWS linhas (a tela do CEO); o shader escala
   pela altura da saída. */
const REF_ROWS = 1048;
/** Aro fundo: largura em cima e nos lados. */
const PX_RIM_TOP = 42;
const PX_RIM_SIDE = 16;
/** Borda clara e quente embaixo. */
const PX_LIT = 34;
/** Sombra de contato da frente sobre a de trás. */
const PX_SHADOW = 28;
/** Quanto a sombra de contato escurece a camada de trás (0..1). */
const SHADOW_K = 0.5;
/** Brilho da lâmpada na borda de baixo: distância para dentro da borda,
    meia-largura (px a REF_ROWS) e ganho aditivo. Faixa estreita: o teto de
    brilho é por área de 48 px, e a faixa clara já mora ali. */
const PX_GLINT_AT = 22;
const PX_GLINT_W = 18;
const GLINT_GAIN = 0.2;
/** Alcance do halo (a queda some em 3x isto). */
const PX_HALO = 14;
/** Translucidez: onde a frente cobre a de trás ela esquenta até isto, e
    chega lá a esta distância para dentro da massa de trás. */
const TRANSLUCENT_HEAT = 0.22;
const PX_TRANSLUCENT = 40;
/** Corpo com raio abaixo disto não leva aro nem sombra (com 22 e com 40 a
    gotinha de ~45 px de raio ainda virava anel). */
const PX_SMALL = 55;
/** Campo abaixo disto: longe da cera e do halo, o pixel sai preto antes da
    pele (o halo some a ~42 px; ali o campo de um corpo médio já é < 0,1). */
const EARLY_F = 0.08;

/* ---------- cor: rampa de calor em OKLCH ---------- */

/** As 5 paradas da rampa (do frio ao quente): claridade (L do OKLab), giro de
    matiz (graus; negativo = brasa, positivo = âmbar) e croma relativo. O alto
    fica em L 0,575 pelo teto de brilho das cenas (área <= 0,22): o calor vem
    do MATIZ, não do brilho. */
export const LAVA_RAMP = [
  { L: 0.21, dh: -15, c: 0.8 }, // brasa: fundo, borda de cima
  { L: 0.3, dh: -7, c: 0.92 },
  { L: 0.43, dh: 0, c: 1.0 }, // corpo, tom de ink
  { L: 0.52, dh: 10, c: 0.98 },
  { L: 0.575, dh: 18, c: 0.92 }, // âmbar: miolo, borda de baixo
] as const;
/** A camada de trás: L menor e mais para a brasa (nunca para o marrom). */
export const LAVA_BACK_DL = 0.07;
const BACK_DH = -8;
const C_MAX = 0.16;
/** Abaixo desta claridade o teto de croma cai em proporção (ver lavaColors). */
const DARK_C_KNEE = 0.38;
/** O lado "quente" do círculo: girar para cá é ir para o âmbar (laranja ->
    amarelo, azul -> ciano, verde-limão -> amarelo); o oposto é a brasa. */
const WARM_PIVOT = 100;
/** O giro em direção ao pivô tem lado, e o lado vira no próprio pivô e no
    antípoda dele. Com o sinal seco, a capa cruzando o amarelo-esverdeado
    (100°) ou o violeta (280°) no meio de um morph fazia as paradas da rampa
    saltarem até 33° de matiz num quadro. O giro é by · clamp(TURN_SHARP ·
    sen(d)): inteiro fora de ±14,5° desses dois pontos, zero neles. */
const TURN_SHARP = 4;
/** A segunda cor (ink2) entra no alto da rampa AOS POUCOS, nunca por limiar
    (o limiar seco fazia o alto da rampa trocar de cor num quadro durante o
    ciclo da paleta): precisa de croma de verdade (de 0,02 a 0,04), de um tom
    vizinho mas distinto do de ink (de 15° a 35° de distância) e sai de novo
    quando o tom se afasta demais (de 90° a 150°). Cor oposta não é o "quente"
    da mesma cera, e a mistura pelo arco curto viraria de lado no antípoda. */
const INK2_C = [0.02, 0.04] as const;
const INK2_GAP_IN = [15, 35] as const;
const INK2_GAP_OUT = [90, 150] as const;

const hueDist = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
const smooth01 = (lo: number, hi: number, v: number) => {
  const t = v <= lo ? 0 : v >= hi ? 1 : (v - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
};
/** Gira `h` até `by` graus em direção a `toward` pelo arco mais curto (by < 0
    = para longe); contínuo em `h` (ver TURN_SHARP). */
function rotateToward(h: number, toward: number, by: number): number {
  const d = ((((toward - h) % 360) + 540) % 360) - 180;
  const side = Math.sin((d * Math.PI) / 180) * TURN_SHARP;
  return (((h + (side > 1 ? 1 : side < -1 ? -1 : side) * by) % 360) + 360) % 360;
}
const mixHue = (a: number, b: number, t: number) => {
  const d = ((((b - a) % 360) + 540) % 360) - 180;
  return (((a + d * t) % 360) + 360) % 360;
};

/** Cores: 5 paradas da frente, 5 da camada de trás, halo e halo quente. */
export const LAVA_COLORS = 12;

/**
 * As cores da Lava em sRGB 0..1, em `out` (36). A rampa gira em torno do
 * tom de ink; se ink2 é uma segunda cor de verdade e vizinha (ver INK2_*), o
 * alto da rampa vai até o tom dela em vez do âmbar sintético. Contínua nas
 * duas cores: o morph de capa do app nunca faz a rampa saltar.
 */
/** Peso da segunda cor no alto da rampa (0..1, contínuo; ver INK2_*). */
function ink2Weight(a: { h: number }, b: { h: number; c: number }): number {
  const gap = hueDist(a.h, b.h);
  return smooth01(INK2_C[0], INK2_C[1], b.c) * smooth01(INK2_GAP_IN[0], INK2_GAP_IN[1], gap) *
    (1 - smooth01(INK2_GAP_OUT[0], INK2_GAP_OUT[1], gap));
}

export function lavaColors(ink: ArrayLike<number>, ink2: ArrayLike<number>, out: Float32Array): void {
  const a = srgbToOklch(ink[0], ink[1], ink[2]);
  const b = srgbToOklch(ink2[0], ink2[1], ink2[2]);
  const w2 = ink2Weight(a, b);
  const c = Math.min(Math.max(a.c, 0.02), C_MAX);
  for (let back = 0; back < 2; back++)
    for (let k = 0; k < LAVA_RAMP.length; k++) {
      const st = LAVA_RAMP[k];
      let h = rotateToward(a.h, WARM_PIVOT, st.dh + (back ? BACK_DH : 0));
      if (w2 > 0 && st.dh > 0) h = mixHue(h, mixHue(a.h, b.h, st.dh / 18), w2);
      // Tom escuro tem pouca cor disponível na tela (azul a L 0,23 não chega a
      // croma 0,15): acima disso o encaixe na gama salta de um passo de matiz
      // para o outro. O teto de croma desce com a claridade.
      const L = st.L - (back ? LAVA_BACK_DL : 0);
      writeOklch(L, Math.min(c * st.c * (back ? 1.05 : 1), C_MAX * Math.min(1, L / DARK_C_KNEE)), h, out, (back * 5 + k) * 3);
    }
  writeOklch(0.19, Math.min(a.c, 0.1), rotateToward(a.h, WARM_PIVOT, -10), out, 30);
  writeOklch(0.24, Math.min(a.c, 0.11), rotateToward(a.h, WARM_PIVOT, 12), out, 33);
}

/* ---------- cor das variantes (Vidro, Contorno, Fosca) ----------
   Mesma doutrina da rampa: claridade FIXA por papel (L do OKLab), a capa dá
   o matiz (girado em direção ao âmbar pelo mesmo rotateToward contínuo) e o
   croma; a segunda cor entra pelo mesmo peso contínuo nos papéis quentes. */

/** Cores por variante; os papéis não usados ficam pretos. */
export const LAVA_LOOK_COLORS = 6;

type LookStop = { readonly L: number; readonly dh: number; readonly c: number };
/** Papéis de cor de cada variante, na ordem do uniform uLook[]. As claridades
    de luz (aro, linha, miolo) ficam abaixo do que a área de 48 px aguenta
    porque a luz é fina (Vidro, Contorno) ou porque o miolo é o único ponto
    claro (Fosca, L 0,54 contra o alto da rampa da Original, 0,575). */
export const LAVA_LOOK_STOPS: Readonly<Record<"glass" | "contour" | "matte", readonly LookStop[]>> = {
  glass: [
    { L: 0.86, dh: 10, c: 0.55 }, // 0 aro da frente
    { L: 0.6, dh: -4, c: 0.8 }, // 1 aro de trás
    { L: 0.17, dh: 0, c: 0.6 }, // 2 véu da frente
    { L: 0.13, dh: -8, c: 0.6 }, // 3 véu de trás
  ],
  contour: [
    { L: 0.84, dh: 10, c: 0.65 }, // 0 linha da frente
    { L: 0.55, dh: -6, c: 0.9 }, // 1 linha de trás
    { L: 0.15, dh: 0, c: 0.6 }, // 2 preenchimento da frente
    { L: 0.11, dh: -8, c: 0.6 }, // 3 preenchimento de trás
  ],
  matte: [
    { L: 0.56, dh: 8, c: 0.9 }, // 0 miolo da frente (o mais grosso)
    { L: 0.27, dh: -4, c: 1.0 }, // 1 borda da frente (o mais fino)
    { L: 0.42, dh: 4, c: 0.9 }, // 2 miolo de trás
    { L: 0.2, dh: -8, c: 1.0 }, // 3 borda de trás
    { L: 0.3, dh: -6, c: 0.9 }, // 4 halo da frente
    { L: 0.24, dh: -10, c: 0.9 }, // 5 halo de trás
  ],
};
/** Acima desta claridade o teto de croma também cai (tom claro saturado sai
    da gama do sRGB; o encaixe por busca binária é contínuo, o teto só evita
    pedir o impossível). */
const LIGHT_C_KNEE = 0.7;

/** As cores da variante em sRGB 0..1, em `out` (LAVA_LOOK_COLORS * 3). */
export function lavaLookColors(
  look: "glass" | "contour" | "matte",
  ink: ArrayLike<number>,
  ink2: ArrayLike<number>,
  out: Float32Array,
): void {
  const a = srgbToOklch(ink[0], ink[1], ink[2]);
  const b = srgbToOklch(ink2[0], ink2[1], ink2[2]);
  const w2 = ink2Weight(a, b);
  const c = Math.min(Math.max(a.c, 0.02), C_MAX);
  const stops = LAVA_LOOK_STOPS[look];
  out.fill(0);
  for (let k = 0; k < stops.length; k++) {
    const st = stops[k];
    let h = rotateToward(a.h, WARM_PIVOT, st.dh);
    if (w2 > 0 && st.dh > 0) h = mixHue(h, mixHue(a.h, b.h, st.dh / 18), w2);
    const cap = C_MAX * Math.min(1, st.L / DARK_C_KNEE, (1 - st.L) / (1 - LIGHT_C_KNEE));
    writeOklch(st.L, Math.min(c * st.c, cap), h, out, k * 3);
  }
}

/* ---------- estado na CPU ---------- */

export interface LavaState {
  /** Relógio da cena (s de vídeo). Float64: preciso por anos. */
  tau: number;
  /** Calor: drive(swell) por um envelope lento (0..1). */
  heat: number;
  lastClock: number;
  kick: KickTrigger;
  /** Onda de calor: altura (lado menor), pico e idade (s de relógio). */
  waveY: number;
  wavePeak: number;
  waveAge: number;
  /** Quantos kicks dispararam a onda (o teste do replay lê isto). */
  kicks: number;
}

export function createLavaState(): LavaState {
  return { tau: 0, heat: 0, lastClock: NaN, kick: createKickTrigger(), waveY: 9, wavePeak: 0, waveAge: 10, kicks: 0 };
}

const clamp01 = (v: number) => (v > 0 ? (v < 1 ? v : 1) : 0);

/** Avanço da cena num quadro. O som muda só VELOCIDADES; a posição (tau) é
    integrada aqui. Relógio que volta (sinal recomeçado) ou salta não vira
    salto da cera: conta como zero ou teto. */
export function stepLavaState(st: LavaState, sig: GlSignal, dt: number): void {
  let dc = sig.clock - st.lastClock;
  st.lastClock = sig.clock;
  dc = dc > 0 ? (dc < 0.25 ? dc : 0.25) : 0;
  if (dt > 0) st.heat += (drive(sig.swell) - st.heat) * (1 - Math.exp(-dt / LAVA_HEAT_TAU));
  st.tau += dc * LAVA_RITMO * (1 + LAVA_HEAT_SPEED * st.heat);
  if (stepKickTrigger(st.kick, sig.onset, dt)) {
    st.waveY = -0.15;
    st.wavePeak = 0;
    st.waveAge = 0;
    st.kicks++;
  }
  if (st.waveAge < 0.2) st.wavePeak = Math.max(st.wavePeak, clamp01(sig.pulse));
  if (st.waveAge < 1e3) st.waveAge += dc; // para de contar: sem crescer à toa
  if (st.waveY < 10) st.waveY += dc * KICK_WAVE_V;
}

/** Força da onda de calor agora (0 quando já saiu da tela). */
export function lavaWaveAmp(st: LavaState): number {
  return st.waveY < 3 ? st.wavePeak * Math.exp(-st.waveAge / KICK_WAVE_TAU) : 0;
}

/* ---------- shaders ---------- */

/** Hash 2D sem seno, o mesmo nos dois passes (o de seno com coordenada de
    pixel vira listra na GPU da cmr-auto). */
const GLSL_H21 = `float h21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`;

const E = Array.from({ length: LAVA_ELLS }, (_, i) => i);
const sumField = (u: string, d: string) =>
  E.map((i) => (lavaDeformed(i) ? `kernD(p, ${u}[${i}], ${d}[${i}])` : `kern(p, ${u}[${i}])`)).join("\n    + ");

/** Passe 1: campo e altura-no-corpo das duas camadas. */
const FS_FIELD = HEAD + `
uniform vec2 uRes;          // tamanho do buffer do campo
uniform vec2 uExt;          // tela em lados menores
uniform vec4 uA[${LAVA_ELLS}], uB[${LAVA_ELLS}];   // elipses (cx, cy, 1/rx, 1/ry)
uniform vec4 uDA[${LAVA_ELLS}], uDB[${LAVA_ELLS}]; // harmônicos 2θ e 3θ
uniform vec2 uWarp;         // ponto no círculo de tempo do ruído (periódico)
uniform vec4 uEnc;          // campo: v = f*x + y; altura-no-corpo: v = h*z + w
out vec4 outColor;

const float INV_S = ${(1 / LAVA_S).toFixed(6)};
const float INV_T = ${(1 / LAVA_T).toFixed(6)};

// Ruído de valor 2D por hash sem seno, sobre a GRADE (nunca sobre o pixel): o
// de seno com coordenada de pixel vira listra na GPU da cmr-auto. Só desloca
// a coordenada, lento e pequeno.
${GLSL_H21}
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}

// Cada núcleo devolve (peso, peso·área, peso·área·y normalizado). A soma do
// peso é o campo; a média de y ponderada por peso·área é a ALTURA DENTRO DO
// CORPO (-1 embaixo, +1 em cima). Ponderar pela área (rx·ry) faz o corpo
// grande mandar: só pelo peso, as gotinhas que brotam dentro de um monte
// viravam faixas horizontais na luz dele.
vec3 kern(vec2 p, vec4 e) {
  vec2 d = (p - e.xy) * e.zw;
  float t = max(0.0, 1.0 - dot(d, d) * INV_S);
  t = t * t * t;
  float ta = t / (e.z * e.w);
  return vec3(t, ta, ta * d.y);
}
// Raio deformado por harmônicos 2θ e 3θ (polinômios em x, y; sem atan). O
// piso r²/2 mantém a deformação só perto do corpo (os termos cúbicos crescem
// com r³ e, longe, acenderiam a tela inteira).
vec3 kernD(vec2 p, vec4 e, vec4 w) {
  vec2 d = (p - e.xy) * e.zw;
  float x2 = d.x * d.x, y2 = d.y * d.y;
  float r2 = x2 + y2;
  float s = r2 - w.x * (x2 - y2) - w.y * 2.0 * d.x * d.y
          - w.z * d.x * (x2 - 3.0 * y2) - w.w * d.y * (3.0 * x2 - y2);
  s = max(s, 0.5 * r2);
  float t = max(0.0, 1.0 - s * INV_S);
  t = t * t * t;
  float ta = t / (e.z * e.w);
  return vec3(t, ta, ta * d.y);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = vec2((uv.x - 0.5) * uExt.x, uv.y * uExt.y);
  // pele: deformação de domínio lenta, de baixa frequência
  vec2 wq = p * ${WARP_FREQ.toFixed(2)};
  p += (vec2(vn(wq + uWarp), vn(wq + vec2(11.3, 5.9) - uWarp.yx)) - 0.5) * ${(2 * WARP_AMP).toFixed(3)};
  vec3 sa = ${sumField("uA", "uDA")};
  vec3 sb = ${sumField("uB", "uDB")};
  float fa = sa.x * INV_T, fb = sb.x * INV_T;
  float ha = sa.z / max(sa.y, 1e-6), hb = sb.z / max(sb.y, 1e-6);
  outColor = vec4(vec2(fa, fb) * uEnc.x + uEnc.y, vec2(ha, hb) * uEnc.z + uEnc.w);
}`;

/** Leitura do campo na pele: B-spline cúbica (todas as variantes). */
const GLSL_FIELD_AT = `// Reconstrução B-spline cúbica em 4 leituras bilineares (Sigg e Hadwiger).
// A bilinear deixava a isolinha com quinas a cada texel (4 px): no pescoço
// fino, degraus visíveis. A B-spline é suave (C2) e alisa um pouco o campo.
vec4 cubicW(float v) {
  vec4 n = vec4(1.0, 2.0, 3.0, 4.0) - v;
  vec4 s = n * n * n;
  float x = s.x, y = s.y - 4.0 * s.x, z = s.z - 4.0 * s.y + 6.0 * s.x;
  return vec4(x, y, z, 6.0 - x - y - z) * (1.0 / 6.0);
}
vec4 fieldAt(vec2 uv) {
  vec2 st = uv * uFieldSize - 0.5;
  vec2 lo = vec2(0.5) / uFieldTex, hi = (uFieldSize - 0.5) / uFieldTex;
  vec2 f = fract(st);
  st -= f;
  vec4 xc = cubicW(f.x), yc = cubicW(f.y);
  vec4 c = st.xxyy + vec2(-0.5, 1.5).xyxy;
  vec4 s = vec4(xc.xz + xc.yw, yc.xz + yc.yw);
  // em texels da textura, presos à região (fora dela há campo velho)
  vec4 o = clamp((c + vec4(xc.yw, yc.yw) / s) / uFieldTex.xxyy, lo.xxyy, hi.xxyy);
  // textureLod: as leituras rodam dentro de um ramo (sem LOD implícito)
  vec4 s0 = textureLod(uField, o.xz, 0.0), s1 = textureLod(uField, o.yz, 0.0);
  vec4 s2 = textureLod(uField, o.xw, 0.0), s3 = textureLod(uField, o.yw, 0.0);
  float sx = s.x / (s.x + s.y), sy = s.z / (s.z + s.w);
  return mix(mix(s3, s2, sx), mix(s1, s0, sx), sy);
}`;

/** Passe 2: isolinha do campo ampliado e a pele. */
const FS_SKIN = HEAD + FS_COMMON + `
uniform sampler2D uField;
uniform vec2 uFieldSize;   // região do campo em uso (texels)
uniform vec2 uFieldTex;    // tamanho da textura (a região pode ser menor)
uniform vec4 uEnc;
uniform vec2 uExt;
uniform vec3 uRampF[5], uRampB[5];   // rampa de calor: brasa -> corpo -> âmbar
uniform vec3 uHalo, uHaloW;
uniform float uMidHeat, uDebug;
uniform vec2 uKick;                  // altura da onda de calor (lado menor) e força

${GLSL_H21}

${GLSL_FIELD_AT}

// Rampa de 5 paradas, linear por trecho (índices constantes, sem laço; com
// smoothstep em cada trecho a cena custava mais 10 %).
vec3 rampF(float w) {
  vec3 c = mix(uRampF[0], uRampF[1], clamp(w * 4.0, 0.0, 1.0));
  c = mix(c, uRampF[2], clamp(w * 4.0 - 1.0, 0.0, 1.0));
  c = mix(c, uRampF[3], clamp(w * 4.0 - 2.0, 0.0, 1.0));
  return mix(c, uRampF[4], clamp(w * 4.0 - 3.0, 0.0, 1.0));
}
vec3 rampB(float w) {
  vec3 c = mix(uRampB[0], uRampB[1], clamp(w * 4.0, 0.0, 1.0));
  c = mix(c, uRampB[2], clamp(w * 4.0 - 1.0, 0.0, 1.0));
  c = mix(c, uRampB[3], clamp(w * 4.0 - 2.0, 0.0, 1.0));
  return mix(c, uRampB[4], clamp(w * 4.0 - 3.0, 0.0, 1.0));
}

// Calor (0 = brasa, 1 = âmbar) de um pixel de cera. f = campo, hb = altura no
// corpo (-1 embaixo, +1 em cima), n = direção da borda (para dentro), d =
// pixels para dentro da borda, base = calor da tela no pixel, big = 0 em gota
// pequena. Quedas quadráticas por clamp, sem smoothstep nem normalize (custo).
float warmth(float f, float hb, vec2 n, float d, float k, float base, float big) {
  float th = clamp((f - 1.0) * ${(1 / 1.5).toFixed(4)}, 0.0, 1.0);
  // degradê por corpo, de baixo para cima, bem marcado; e o miolo grosso
  float w = base + 0.2 * th - 0.5 * clamp(hb, -1.0, 1.0) + uMidHeat * th;
  // aro pela direção da luz (de baixo): só onde o campo ainda sobe da borda
  // (dentro da massa, d = (f-1)/|g| "acusa" borda onde não há)
  float near = clamp((2.4 - f) * 0.714, 0.0, 1.0);
  float up = max(-n.y, 0.0);
  float down = max(n.y, 0.0);
  float rr = clamp(1.0 - d / ((${PX_RIM_SIDE.toFixed(1)} + ${(PX_RIM_TOP - PX_RIM_SIDE).toFixed(1)} * up) * k), 0.0, 1.0);
  float ll = clamp(1.0 - d / (${PX_LIT.toFixed(1)} * k), 0.0, 1.0);
  w -= rr * rr * (1.0 - down) * near * big * (0.22 + 0.38 * up);
  w += ll * ll * down * near * 0.45;
  return clamp(w, 0.0, 1.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float k = uRes.y / ${REF_ROWS.toFixed(1)};
  float y = uv.y * uExt.y;
  // Uma leitura bilinear decide; só perto da cera (onde a isolinha, o aro e
  // o halo dependem da forma) entram as 4 da B-spline. No preto (~60 % da
  // tela) fica 1 leitura: no llvmpipe a B-spline em tudo custava +5 ms.
  vec4 T = textureLod(uField, uv * uFieldSize / uFieldTex, 0.0);
  if (max(T.r, T.g) > ${(EARLY_F * 0.5).toFixed(3)} * uEnc.x + uEnc.y) T = fieldAt(uv);
  vec2 F = (T.rg - uEnc.y) / uEnc.x;              // campo: frente, trás
  vec2 Hb = (T.ba - uEnc.w) / uEnc.z;             // altura no corpo
  vec2 Fx = dFdx(F), Fy = dFdy(F);
  vec2 L = sqrt(Fx * Fx + Fy * Fy) + 1e-6;
  // Longe da cera e do halo: preto, sem a pele. O ramo vem DEPOIS das
  // derivadas (que precisam do quadrilátero inteiro) e é coerente em regiões
  // grandes (68 % da tela é preto), o caso em que o ramo compensa.
  if (max(F.x, F.y) < ${EARLY_F.toFixed(3)}) {
    outColor = vec4(mix(uCanvas, vec3(0.0), uDebug), 1.0);
    return;
  }
  vec2 D = (F - 1.0) / L;                          // pixels para dentro (fora: negativo)
  vec2 A = clamp(D + 0.5, 0.0, 1.0);
  // Raio do corpo pela inclinação do campo: na borda |∇f| = 4/r. Fora dela a
  // inclinação cai, e a gota pequena "parecia grande" a alguns pixels (a
  // sombra desenhava um anel): o fator f^(2/3), aproximado por f·(1,33-0,33f),
  // devolve a inclinação da borda. Só a frente precisa (a sombra é dela).
  float fA = clamp(F.x, 0.0, 1.0);
  vec2 big = smoothstep(${(PX_SMALL * 0.6).toFixed(1)}, ${PX_SMALL.toFixed(1)}, 4.0 / L / k * vec2(fA * (1.33 - 0.33 * fA), 1.0));

  float heat = exp(-y * 1.8);                      // tela mais quente embaixo
  float kz = (y - uKick.x) / 0.15;
  float glow = uKick.y * exp(-kz * kz);            // onda de calor do kick

  // halo emissivo curto, mais quente junto das bordas de baixo; fora, preto.
  // exp(-t) por (1 - t/3)³: some em t = 3 (~42 px a 1048 linhas)
  vec2 outD = max(-D, 0.0);
  vec2 qh = clamp(1.0 - outD / (${(3 * PX_HALO).toFixed(1)} * k), 0.0, 1.0);
  qh = qh * qh * qh;
  float hA = qh.x, hB = 0.6 * qh.y;
  vec2 nB = vec2(Fx.y, Fy.y) / L.y, nA = vec2(Fx.x, Fy.x) / L.x;
  float halo = max(hA, hB);
  vec3 haloC = mix(uHalo, uHaloW, clamp(hA > hB ? nA.y : nB.y, 0.0, 1.0));
  vec3 col = mix(uCanvas, haloC, halo * 0.4 * (0.7 + 0.3 * heat));

  float base = 0.56 + 0.12 * (heat - 0.5) + 0.15 * glow;   // calor da tela
  // trás: a mesma cera, mais escura e para a brasa; sombra de contato larga da
  // frente, sobretudo ACIMA dela (a luz vem de baixo; em volta inteira o corpo
  // dentro de uma massa de trás lia como escotilha), e só de corpo grande
  float shDir = 0.2 + 0.8 * max(-nA.y, 0.0);
  float sh = (1.0 - smoothstep(0.0, ${PX_SHADOW.toFixed(1)} * k, outD.x)) * big.x * shDir;
  float wb = warmth(F.y, Hb.y, nB, D.y, k, base, big.y);
  col = mix(col, rampB(wb) * (1.0 - ${SHADOW_K.toFixed(2)} * sh * sh), A.y);
  // frente por cima; translucidez onde cobre a de trás: cresce devagar para
  // dentro dela (~40 px), senão a borda de trás virava um 2º contorno
  float wf = warmth(F.x, Hb.x, nA, D.x, k, base, big.x);
  wf = min(1.0, wf + ${TRANSLUCENT_HEAT.toFixed(2)} * clamp(D.y / (${PX_TRANSLUCENT.toFixed(1)} * k), 0.0, 1.0));
  col = mix(col, rampF(wf), A.x);
  // brilho da lâmpada: faixa estreita logo para dentro da borda de baixo,
  // só em corpo grande e onde o campo ainda sobe da borda (ver warmth)
  float gd = clamp(1.0 - abs(D.x - ${PX_GLINT_AT.toFixed(1)} * k) / (${PX_GLINT_W.toFixed(1)} * k), 0.0, 1.0);
  float gn = clamp((2.4 - F.x) * 0.714, 0.0, 1.0) * max(nA.y, 0.0);
  col += A.x * big.x * gd * gd * (3.0 - 2.0 * gd) * gn * gn * gn * ${GLINT_GAIN.toFixed(2)} * mix(uRampF[4], vec3(1.0), 0.35);

  col *= 1.0 + ${LAVA_KICK_GAIN.toFixed(3)} * glow;
  col += (h21(gl_FragCoord.xy) - 0.5) / 255.0;    // dither de meio degrau
  outColor = vec4(clamp(mix(col, vec3(max(A.x, A.y), A.x, A.y), uDebug), 0.0, 1.0), 1.0);
}`;

/* ---------- pele das variantes ----------
   Mesmo campo, mesma leitura (GLSL_FIELD_AT), mesma saída antecipada no
   preto; muda só como a cera é pintada. Cada variante é um programa
   próprio, compilado na primeira vez que é escolhida: a Original segue com
   o FS_SKIN intacto (imagem idêntica) e nenhuma paga ramo da outra.

   LINHA NO AMBIENT: toda luz fina (aro do Vidro, linhas do Contorno) tem
   largura em px de referência (REF_ROWS) vezes k, com piso de LINE_MIN_PX
   pixels da saída. Quando o piso engrossa a linha (no ambient direto a
   cena desenha a 1/4: k = 0,25), a intensidade cai na mesma proporção, e
   a integral de brilho atravessando a linha fica a mesma da tela cheia. */

/** Largura mínima de meia linha, em pixels da saída (abaixo disso o
    perfil triangular serrilha). */
const LINE_MIN_PX = 0.7;
/** Vidro: meia-largura do aro (px a REF_ROWS), alcance do brilho que vaza
    para fora e os ganhos do aro, do Fresnel e do vazamento. */
const GLASS_HAIR = 1.4;
const GLASS_BLOOM = 12;
const GLASS_HAIR_GAIN = 1.0;
const GLASS_FRES_GAIN = 0.9;
const GLASS_BLOOM_GAIN = 0.15;
/** Vidro: quanto da camada de trás passa através da da frente. */
const GLASS_TRANSMIT = 0.6;
/** Contorno: níveis do campo das linhas (1 = silhueta). Numa elipse isolada
    o campo vale ((1 - ρ²/S)/T^(1/3))³, então 2,4 / 3,9 ficam em ρ ≈ 0,68 /
    0,38 do raio: linhas a ~1/3 do raio umas das outras. */
const CONTOUR_LEVELS = [1.0, 2.4, 3.9] as const;
/** Peso (opacidade) e meia-largura (px a REF_ROWS) de cada nível, caindo
    para dentro. */
const CONTOUR_W = [1.0, 0.55, 0.32] as const;
const CONTOUR_HW = [1.5, 1.2, 1.0] as const;
/** Linha interna só onde a distância até o nível vizinho passa disto (px a
    REF_ROWS): gota pequena não vira feixe de anéis (o CEO reprovou textura
    fina repetida). Some entre o primeiro e chega inteira no segundo. */
const CONTOUR_GAP = [16, 30] as const;
/** Raio de curvatura (px a REF_ROWS) abaixo do qual a linha interna some. */
const CONTOUR_RMIN = [18, 36] as const;
/** Contorno: o que a frente deixa passar da camada de trás. */
const CONTOUR_TRANSMIT = 0.45;
/** Fosca: ganho da espessura (1 = o miolo só no centro da esfera), ganho
    do halo e amplitude do grão (multiplicativo, ±metade disto). */
const MATTE_THICK = 1.0;
const MATTE_HALO_GAIN = 0.4;
const MATTE_GRAIN = 0.07;
/** Fosca: tamanho do grão (px a REF_ROWS; piso de 1 px da saída) e de
    quantos em quantos quadros ele muda (60/3 = 20 Hz, cadência de filme). */
const MATTE_GRAIN_PX = 2.5;
export const MATTE_GRAIN_EVERY = 3;

const f1 = (v: number) => v.toFixed(4);

/** Corpo de cada variante: escreve `col` a partir de F, D, A, L, k, glow. */
const LOOK_BODY: Record<"glass" | "contour" | "matte", string> = {
  // VIDRO. Corpo transparente, luz na borda. Fresnel pela espessura: o campo
  // de uma elipse isolada é ((1 - ρ²/S)/T^(1/3))³ com T^(1/3) = 1 - 1/S, então
  // cos²θ de uma esfera de mesmo campo é (S - 1)(F^(1/3) - 1). (1 - cosθ)³
  // vale 1 na borda e cai em ~10 % do raio: na gota e no pescoço, onde o campo
  // não sobe muito, a luz se acumula por dentro. Aro fino de largura
  // constante na tela por cima, e um vazamento curto para fora.
  glass: `
  vec2 hw = max(vec2(${f1(GLASS_HAIR)} * k), vec2(${f1(LINE_MIN_PX)}));
  vec2 hg = ${f1(GLASS_HAIR)} * k / hw;
  vec2 hair = clamp(1.0 - abs(D - hw) / hw, 0.0, 1.0) * hg;
  vec2 c2 = clamp(${f1(LAVA_S - 1)} * (pow(max(F, vec2(1e-3)), vec2(1.0 / 3.0)) - 1.0), 0.0, 1.0);
  vec2 fr = 1.0 - sqrt(c2);
  fr *= fr * fr;
  fr *= A;
  vec2 ob = clamp(1.0 + D / (${f1(GLASS_BLOOM)} * k), 0.0, 1.0);
  vec2 bloom = ob * ob * ob * (1.0 - A);
  // luz de baixo (a lâmpada): o aro que olha para baixo um pouco mais aceso
  vec2 lit = 0.6 + 0.4 * clamp(vec2(Fy.x / L.x, Fy.y / L.y), 0.0, 1.0);
  float gain = 0.8 + 0.25 * uHeat + 0.6 * glow;
  float fg = ${f1(GLASS_FRES_GAIN)} + 2.0 * uMidHeat;
  vec2 light = (hair * ${f1(GLASS_HAIR_GAIN)} + fr * fg + bloom * ${f1(GLASS_BLOOM_GAIN)}) * lit * gain;
  // véu por absorção: mais cor onde o corpo é grosso, quase nada na borda
  vec2 veil = A * (0.3 + 0.7 * sqrt(c2));
  vec3 back = uLook[1] * light.y * 0.65 + uLook[3] * veil.y;
  vec3 front = uLook[0] * light.x + uLook[2] * veil.x;
  col += back * (1.0 - ${f1(1 - GLASS_TRANSMIT)} * A.x) + front;`,

  // CONTORNO. Curvas de nível do próprio campo: a distância em pixels até o
  // nível é (F - nível)/|∇F|. Linha interna some onde a vizinha fica perto
  // (CONTOUR_GAP) e onde o campo quase não inclina (cume e sela: o nível
  // nascendo num ponto viraria mancha). Quando o pescoço rompe, as linhas se
  // reorganizam sozinhas: são isolinhas do mesmo campo.
  contour: `
  float gain = 0.82 + 0.22 * uHeat + 0.5 * glow;
  float inner = 1.0 + 2.5 * uMidHeat;
  // raio de curvatura da isolinha (px): 1/|div n|, n = ∇F/|∇F|. Anel recém-
  // nascido num cume e quina de sela têm raio pequeno: a linha interna some
  // ali (a silhueta nunca; é ela que mostra o pescoço rompendo)
  vec2 kap = abs(dFdx(Fx / L) + dFdy(Fy / L)) + 1e-4;
  vec2 curv = smoothstep(vec2(${f1(CONTOUR_RMIN[0])} * k), vec2(${f1(CONTOUR_RMIN[1])} * k), 1.0 / kap);
  vec2 lines = vec2(0.0);
${CONTOUR_LEVELS.map((lv, i) => {
  const gapGuard =
    i === 0
      ? ""
      : `
    vec2 sp${i} = ${f1(lv - CONTOUR_LEVELS[i - 1])} / L / k;
    w${i} *= smoothstep(vec2(${f1(CONTOUR_GAP[0])}), vec2(${f1(CONTOUR_GAP[1])}), sp${i})
          * smoothstep(vec2(0.002), vec2(0.005), L / k) * curv * inner;`;
  return `  {
    vec2 hw${i} = max(vec2(${f1(CONTOUR_HW[i])} * k), vec2(${f1(LINE_MIN_PX)}));
    vec2 w${i} = vec2(${f1(CONTOUR_W[i])}) * ${f1(CONTOUR_HW[i])} * k / hw${i};${gapGuard}
    lines += clamp(1.0 - abs((F - ${f1(lv)}) / L) / hw${i}, 0.0, 1.0) * w${i};
  }`;
}).join("\n")}
  lines *= gain;
  vec3 back = uLook[1] * lines.y * 0.8 + uLook[3] * A.y;
  vec3 front = uLook[0] * lines.x + uLook[2] * A.x;
  col += back * (1.0 - ${f1(1 - CONTOUR_TRANSMIT)} * A.x) + front;`,

  // FOSCA. Sem luz direcional: a cor vai da borda (fina, escura) ao miolo
  // (grosso, claro) pela ESPESSURA do corpo, a de uma esfera de mesmo campo:
  // cos²θ = 1 - ρ² = (S - 1)(F^(1/3) - 1) (ver o Vidro). Em cos² (não cos) o
  // degradê se espalha pelo raio todo em vez de colar na borda. Fora da
  // silhueta, a cauda do campo abaixo do limiar é o halo: some em F = EARLY_F
  // (sem degrau na saída antecipada) e para na borda num degrau nítido. Grão
  // de filme em blocos de ~2,5 px, multiplicativo (o preto segue preto).
  matte: `
  vec2 th = clamp(${f1(LAVA_S - 1)} * (pow(max(F, vec2(1e-3)), vec2(1.0 / 3.0)) - 1.0), 0.0, 1.0);
  vec2 t = clamp(th * ${f1(MATTE_THICK)} + 0.6 * uMidHeat + 0.25 * glow + 0.12 * uHeat, 0.0, 1.0);
  vec2 hq = clamp((F - ${f1(EARLY_F)}) * ${f1(1 / (1 - EARLY_F))}, 0.0, 1.0);
  vec2 halo = hq * hq * hq * (1.0 - A) * ${f1(MATTE_HALO_GAIN)} * (1.0 + 0.3 * uHeat + 0.8 * glow);
  col += uLook[5] * halo.y * 0.7;
  col = mix(col, mix(uLook[3], uLook[2], t.y), A.y);
  col += uLook[4] * halo.x;
  col = mix(col, mix(uLook[1], uLook[0], t.x), A.x);
  col *= 1.0 + ${f1(LAVA_KICK_GAIN)} * glow;
  float gs = max(1.0, ${f1(MATTE_GRAIN_PX)} * k);
  col *= 1.0 + (h21(floor(gl_FragCoord.xy / gs) + uGrain) - 0.5) * ${f1(MATTE_GRAIN)};`,
};

/** Passe 2 das variantes. */
function lookSkin(look: "glass" | "contour" | "matte"): string {
  return HEAD + FS_COMMON + `
uniform sampler2D uField;
uniform vec2 uFieldSize, uFieldTex;
uniform vec4 uEnc;
uniform vec2 uExt;
uniform vec3 uLook[${LAVA_LOOK_COLORS}];
uniform float uMidHeat, uDebug, uHeat;
uniform vec2 uKick, uGrain;

${GLSL_H21}

${GLSL_FIELD_AT}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float k = uRes.y / ${REF_ROWS.toFixed(1)};
  float y = uv.y * uExt.y;
  vec4 T = textureLod(uField, uv * uFieldSize / uFieldTex, 0.0);
  if (max(T.r, T.g) > ${(EARLY_F * 0.5).toFixed(3)} * uEnc.x + uEnc.y) T = fieldAt(uv);
  vec2 F = (T.rg - uEnc.y) / uEnc.x;
  vec2 Fx = dFdx(F), Fy = dFdy(F);
  vec2 L = sqrt(Fx * Fx + Fy * Fy) + 1e-6;
  if (max(F.x, F.y) < ${EARLY_F.toFixed(3)}) {
    outColor = vec4(mix(uCanvas, vec3(0.0), uDebug), 1.0);
    return;
  }
  vec2 D = (F - 1.0) / L;
  vec2 A = clamp(D + 0.5, 0.0, 1.0);
  float kz = (y - uKick.x) / 0.15;
  float glow = uKick.y * exp(-kz * kz);
  vec3 col = uCanvas;
${LOOK_BODY[look]}
  col += (h21(gl_FragCoord.xy) - 0.5) / 255.0;
  outColor = vec4(clamp(mix(col, vec3(max(A.x, A.y), A.x, A.y), uDebug), 0.0, 1.0), 1.0);
}`;
}

const COLOR_RAMP_F = 0;
const COLOR_RAMP_B = 15;

class Lava implements GlScene {
  private readonly progField: Program;
  /** Pele por variante (gl/meta.ts LAVA_LOOKS), compilada na 1ª escolha. */
  private readonly skins = new Map<LavaLook, Program>();
  private field: Target | null = null;
  /** Região do campo em uso: a textura só cresce, e o ambient direto (cena
      a 1/4) usa um pedaço dela, sem realocar a cada troca de modo. */
  private fw = 0;
  private fh = 0;
  /** Codificação no buffer: (escala, base) do campo e da altura-no-corpo. */
  private readonly enc = new Float32Array([1, 0, 1, 0]);
  private readonly st: LavaState = createLavaState();
  private readonly model: LavaModel = createLavaModel();
  private readonly colors = new Float32Array(LAVA_COLORS * 3);
  private readonly lookColors = new Float32Array(LAVA_LOOK_COLORS * 3);
  private readonly seen = new Float32Array(6).fill(NaN);
  private seenLook: LavaLook | null = null;
  /** Quadros desenhados com dt > 0 (cadência do grão da Fosca). */
  private frames = 0;
  /** Quadros desde o último campo (FIELD_EVERY); -1 = campo inválido. */
  private sinceField = -1;

  constructor(private readonly ctx: SceneCtx) {
    this.progField = makeProgram(ctx.gl, VS_TRI, FS_FIELD, { label: "lava/campo" });
    try {
      this.skin(glLavaLook());
    } catch (e) {
      this.progField.dispose();
      throw e;
    }
  }

  private skin(look: LavaLook): Program {
    let p = this.skins.get(look);
    if (p) return p;
    p = look === "original"
      ? makeProgram(this.ctx.gl, VS_TRI, FS_SKIN, { label: "lava/pele" })
      : makeProgram(this.ctx.gl, VS_TRI, lookSkin(look), { label: `lava/pele-${look}` });
    this.skins.set(look, p);
    return p;
  }

  /** Região do campo para o tamanho novo; a textura só é recriada quando
      não cabe (o ambient direto encolhe a cena a cada troca de modo). */
  resize(w: number, h: number): void {
    const sc = Math.max(1, Math.min(FIELD_SCALE, h / FIELD_MIN_ROWS));
    const fw = Math.max(2, Math.ceil(w / sc));
    const fh = Math.max(2, Math.ceil(h / sc));
    this.fw = fw;
    this.fh = fh;
    this.sinceField = -1;
    if (this.field && this.field.w >= fw && this.field.h >= fh) return;
    const tw = Math.max(fw, this.field?.w ?? 0);
    const th = Math.max(fh, this.field?.h ?? 0);
    this.field?.dispose();
    this.field = null;
    this.field = makeTarget(this.ctx.gl, tw, th, { half: this.ctx.caps.colorBufferFloat, filter: "linear" });
    if (this.field.half) this.enc.set([1, 0, 1, 0]);
    else this.enc.set([ENC8_F, 0, ENC8_H, 0.5]);
    fieldFormat = this.field.half ? "RGBA16F" : "RGBA8";
  }

  private syncColors(pal: ScenePalette, look: LavaLook): void {
    const s = this.seen;
    if (look === this.seenLook &&
        s[0] === pal.ink[0] && s[1] === pal.ink[1] && s[2] === pal.ink[2] &&
        s[3] === pal.ink2[0] && s[4] === pal.ink2[1] && s[5] === pal.ink2[2]) return;
    s[0] = pal.ink[0]; s[1] = pal.ink[1]; s[2] = pal.ink[2];
    s[3] = pal.ink2[0]; s[4] = pal.ink2[1]; s[5] = pal.ink2[2];
    this.seenLook = look;
    if (look === "original") lavaColors(pal.ink, pal.ink2, this.colors);
    else lavaLookColors(look, pal.ink, pal.ink2, this.lookColors);
  }

  frame(sig: GlSignal, pal: ScenePalette, dt: number, w: number, h: number): void {
    if (!this.field) this.resize(w, h);
    // leiaute pela PROPORÇÃO, com tolerância (LAVA_ASPECT_TOL): o ambient
    // direto desenha a mesma tela a 1/4, arredondada, e não pode reiniciar o
    // regulador nem os corpos soltos
    if (fitLava(this.model, w, h)) this.sinceField = -1;
    const field = this.field!;
    const st = this.st;
    stepLavaState(st, sig, dt);
    const look = glLavaLook();
    const C = this.skin(look);
    this.syncColors(pal, look);
    if (dt > 0) this.frames++;
    const gl = this.ctx.gl;
    const m = this.model;
    const e = this.enc;

    // 1) campo e altura-no-corpo, a 1/FIELD_SCALE e a cada FIELD_EVERY quadros
    if (this.sinceField < 0 || this.sinceField + 1 >= FIELD_EVERY) {
      this.sinceField = 0;
      stepLavaModel(m, st.tau, 1 + LAVA_HEAT_SWELL * st.heat);
      const half = LAVA_ELLS * 4;
      gl.bindFramebuffer(gl.FRAMEBUFFER, field.fb);
      gl.viewport(0, 0, this.fw, this.fh);
      const P = this.progField;
      P.use();
      P.v2("uRes", this.fw, this.fh);
      P.v2("uExt", m.ex, m.ey);
      gl.uniform4fv(P.loc("uA"), m.out, 0, half);
      gl.uniform4fv(P.loc("uB"), m.out, half, half);
      gl.uniform4fv(P.loc("uDA"), m.def, 0, half);
      gl.uniform4fv(P.loc("uDB"), m.def, half, half);
      // tempo do ruído num círculo de raio 1: periódico (WARP_PERIOD s) e com
      // a velocidade de antes, 2π/157 = 0,04 unidade de ruído por s de vídeo
      const ang = ((st.tau % WARP_PERIOD) / WARP_PERIOD) * 2 * Math.PI;
      P.v2("uWarp", 3.7 + Math.cos(ang) * 1.0, 1.9 + Math.sin(ang) * 1.0);
      P.v4("uEnc", e[0], e[1], e[2], e[3]);
      this.ctx.fullscreen();
      this.ctx.bindOutput();
    } else {
      this.sinceField++;
    }

    // 2) pele, a cada quadro e em resolução cheia
    C.use();
    C.common(sig, pal, w, h);
    gl.bindTexture(gl.TEXTURE_2D, field.tex);
    C.i("uField", 0);
    C.v2("uFieldSize", this.fw, this.fh);
    C.v2("uFieldTex", field.w, field.h);
    C.v4("uEnc", e[0], e[1], e[2], e[3]);
    C.v2("uExt", m.ex, m.ey);
    if (look === "original") {
      const c = this.colors;
      gl.uniform3fv(C.loc("uRampF"), c, COLOR_RAMP_F, 15);
      gl.uniform3fv(C.loc("uRampB"), c, COLOR_RAMP_B, 15);
      gl.uniform3f(C.loc("uHalo"), c[30], c[31], c[32]);
      gl.uniform3f(C.loc("uHaloW"), c[33], c[34], c[35]);
    } else {
      gl.uniform3fv(C.loc("uLook"), this.lookColors);
      C.f("uHeat", st.heat);
      // grão: semente inteira nova a cada MATTE_GRAIN_EVERY quadros (pequena,
      // o hash sem seno perde precisão com coordenada grande)
      const g = Math.floor(this.frames / MATTE_GRAIN_EVERY) % 997;
      C.v2("uGrain", (g * 37) % 251, (g * 61) % 241);
    }
    C.f("uMidHeat", LAVA_MID_HEAT * drive(sig.midLift));
    C.f("uDebug", debugMask ? 1 : 0);
    if (kickProbe) C.v2("uKick", kickProbe.y, kickProbe.amp);
    else C.v2("uKick", st.waveY, lavaWaveAmp(st));
    this.ctx.fullscreen();
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  dispose(): void {
    this.progField.dispose();
    for (const p of this.skins.values()) p.dispose();
    this.skins.clear();
    this.field?.dispose();
    this.field = null;
    fieldFormat = null;
  }
}

export const lava: SceneDef = {
  key: "lava",
  // Paridade medida no gl-bench (dez/2026, VM): a 1/4 direto contra o caminho
  // cheio, 55,5 dB e -0,2 % de brilho médio em 1857x1048; 50,8 dB e +0,6 % em
  // 411x891 (o piso FIELD_MIN_ROWS é o que fecha em pé).
  ambientDirect: true,
  create: (ctx) => new Lava(ctx),
};
