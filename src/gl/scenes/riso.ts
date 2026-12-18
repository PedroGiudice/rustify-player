/* ============================================================
   scenes/riso.ts — Riso: manchas de tinta impressas em duas cores.

   Nasceu no Fizzle (11/10), esboço aprovado pelo CEO junto com a
   Tinta; o original fica em docs/design-refs/fundo-fizzle/
   riso.fizzle.js. Cinco metaballs que se fundem e se separam
   devagar, impressas como na risografia: a primeira cor (ink) é a
   mancha inteira, a segunda (ink2 clareado) só o miolo, um pouco
   fora de registro. As bordas são granuladas e "fervem" 4 vezes por
   segundo, como animação feita à mão. Sem textura fina repetida.

   Reação (relativa à faixa, como o Relevo — ver gl/signal.ts): graves
   (swell) crescem as manchas, cada kick (pulse) tira a segunda cor
   do lugar numa direção nova, os médios (midLift) engordam o miolo.
   O contador de kicks é integrado na CPU (stepKickCount).

   Pele (31/10, refeita em 08/12): o pedaço que acaba de se soltar não
   volta a fundir na hora quando o grave infla as manchas. Ela mora na
   escala de cada mancha (risoSkin.ts, testada no replay real), não no
   campo: o shader é a soma pura de metaballs, suave em todo lugar. A
   pele de 31/10 cortava o campo do par e riscava uma costura, e isso
   desenhava retas, fendas e círculos dentro das manchas (print do CEO,
   08/12). Câmera 2 % mais longe.

   Custo: gl-bench na cmr-auto (WebKitGTK, 1857x1048, 31/10, app aberto
   em paralelo): 3,3-3,5 ms por quadro sem pele no shader, 6,6-6,8 ms
   enquanto a pele de 31/10 valia. O shader de agora é a conta sem pele
   (sempre): espera-se os 3,3-3,5 ms, a confirmar no bench de lá.
   ============================================================ */

import { FS_COMMON, HEAD, VS_TRI } from "../glsl";
import { makeProgram, type Program } from "../glkit";
import type { GlScene, SceneCtx, SceneDef, ScenePalette } from "../scene";
import type { GlSignal } from "../signal";
import { drive } from "../react";
import { srgbToOklch, writeOklch } from "../paintPalette";
import { ageRisoSkin, createRisoSkin, findRisoSplits, risoBalls, RISO_FLUXO, RISO_ZOOM, SKIN_STEP_S, type RisoSkin } from "./risoSkin";

/* O shader é gerado desenrolado: 5 manchas em variáveis escalares, índices
   constantes. Com laço e vetor local (float f[5]) a GPU Intel da cmr-auto
   jogava o vetor para a memória (gl-bench, 31/10). */
const BALLS = [0, 1, 2, 3, 4];

/** Soma das 5 manchas no ponto `p` com raio² * `esc`. */
const field = (v: string, p: string, esc: string) =>
  BALLS.map((i) => `vec2 ${v}${i} = ${p} - uBall[${i}].xy;`).join("\n  ") +
  `\n  float f${v} = ` +
  BALLS.map((i) => `uBall[${i}].z * uBall[${i}].z / max(dot(${v}${i}, ${v}${i}), 1e-4)`).join("\n    + ") +
  `;\n  f${v} *= ${esc};`;

const FS = HEAD + FS_COMMON + `
uniform float uShift, uKickN, uCore;
uniform vec3 uMancha, uMiolo;  // as duas tintas, brilho fixo (risoInks)
uniform vec3 uBall[5];     // centro (xy) e raio (z) de cada mancha, da CPU (risoSkin.ts)

const float ZOOM = ${RISO_ZOOM.toFixed(4)};

// Grão por hash sem seno (Hoskins, o mesmo da Lorem). O de seno recebe
// aqui a coordenada do pixel (dot de até ~6e5): em float de 32 bits o
// argumento do sin sai quantizado e o grão vira hachura diagonal regular
// (retícula), visível no print do CEO de 08/12 na mancha e no miolo.
float h21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

void main() {
  // A unidade é o lado MENOR da tela (risoExtentX/Y em risoSkin.ts): deitada
  // dá (asp, 1), como sempre; em pé dá (1, 1/asp), e as manchas param de
  // medir mais que a largura do S24. Com ramo e o 1.0 escrito: a divisão
  // uRes.y / uRes.y não é garantida exata em toda GPU (pode sair y * 1/y).
  vec2 ext = uRes.x >= uRes.y ? vec2(uRes.x / uRes.y, 1.0) : vec2(1.0, uRes.y / uRes.x);
  vec2 q = (gl_FragCoord.xy / uRes - 0.5) * ext * ZOOM;

  // grão de impressão: a borda "ferve" 4 vezes por segundo (o quadro dá a
  // volta a cada ~1 min de relógio: entrada do hash pequena, sem perda)
  float quadro = mod(floor(uTime * 4.0), 251.0);
  float g1 = h21(gl_FragCoord.xy + quadro);
  float g2 = h21(gl_FragCoord.xy * 1.3 + 7.0 + quadro);

  ${field("a", "q", "1.0")}
  float m1 = smoothstep(0.96, 1.04, fa + (g1 - 0.5) * 0.12);

  // segunda cor: só o miolo, fora de registro; o kick a desalinha
  vec2 desl = vec2(0.012, -0.008) + vec2(cos(uKickN * 2.4), sin(uKickN * 2.4)) * uShift;
  vec2 q2 = q + desl;
  ${field("b", "q2", "0.7225")}
  float m2 = smoothstep(1.55, 1.65, fb + (g2 - 0.5) * 0.15 + uCore);

  // a mancha sobre o papel preto; o miolo impresso por cima dela, opaco
  // como a segunda passada da risografia (a sobreposição aditiva de antes
  // somava as duas tintas e o miolo chegava ao branco)
  vec3 col = 1.0 - (1.0 - uCanvas) * (1.0 - uMancha * m1 * (0.82 + 0.18 * g2));
  col = mix(col, uMiolo, m2 * (0.78 + 0.22 * g1));
  col += (h21(gl_FragCoord.xy + fract(uTime) * 91.0) - 0.5) * 0.04;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

/** Claridade (L do OKLab) fixa de cada tinta: a capa decide só o tom e o
    croma, como na Tinta (paintPalette.ts). Antes a mancha era o ink da capa
    e o miolo o ink2 meio caminho do branco somado por cima: capa clara ou
    sem cor dava um miolo quase branco (Y 0,79-0,93) e o título claro do Now
    Playing sumia em cima (print do CEO, 08/12). Com estes degraus a área
    mais clara fica em Y ~0,2 e a média do quadro abaixo de 0,1 (gl-bench). */
export const RISO_L_MANCHA = 0.47;
export const RISO_L_MIOLO = 0.59;
/** Teto de croma das duas tintas: saturada demais vira néon atrás do texto. */
const RISO_C_MAX = 0.15;
/** O miolo leva o croma da segunda tinta a 60 %: a mistura com branco de
    antes também desbotava. */
const MIOLO_C = 0.6;

/**
 * As duas tintas da Riso em sRGB 0..1, em `out` (6): mancha no tom de
 * `ink`, miolo no tom de `ink2` (ou no de `ink`, se `ink2` não tem cor).
 * Não aloca além do OKLCH intermediário.
 */
export function risoInks(ink: ArrayLike<number>, ink2: ArrayLike<number>, out: Float32Array): void {
  const a = srgbToOklch(ink[0], ink[1], ink[2]);
  const b = srgbToOklch(ink2[0], ink2[1], ink2[2]);
  writeOklch(RISO_L_MANCHA, Math.min(a.c, RISO_C_MAX), a.h, out, 0);
  const semCor = b.c < 0.02;
  writeOklch(RISO_L_MIOLO, Math.min((semCor ? a.c : b.c) * MIOLO_C, RISO_C_MAX), semCor ? a.h : b.h, out, 3);
}

export interface RisoReaction {
  /** Escala das manchas (1 = repouso). */
  scale: number;
  /** Quanto a segunda cor sai do registro no kick. */
  shift: number;
  /** Soma no campo do miolo: a segunda cor engorda. */
  core: number;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Só lê a reação relativa à faixa: grave alto e parado não move nada. */
export function risoReaction(sig: GlSignal): RisoReaction {
  return {
    scale: 1 + 0.15 * drive(sig.swell),
    shift: 0.035 * clamp01(sig.pulse),
    core: 0.3 * drive(sig.midLift),
  };
}

export interface KickCount {
  n: number;
  armed: boolean;
}

/** Sobe acima disto: conta um kick. */
export const KICK_ON = 0.5;
/** Desce abaixo disto: pode contar o próximo. */
export const KICK_REARM = 0.2;
/** O contador dá a volta aqui (o shader só usa o ângulo n·2,4). */
export const KICK_WRAP = 1000;

/** Borda de subida do pulso com histerese: um kick longo, ou que
    oscila perto do limiar, conta uma vez só. */
export function stepKickCount(k: KickCount, pulse: number): KickCount {
  if (k.armed && pulse > KICK_ON) return { n: (k.n + 1) % KICK_WRAP, armed: false };
  if (!k.armed && pulse < KICK_REARM) return { n: k.n, armed: true };
  return k;
}

class Riso implements GlScene {
  private readonly prog: Program;
  private kick: KickCount = { n: 0, armed: true };
  private readonly skin: RisoSkin = createRisoSkin();
  private readonly balls = new Float32Array(15);
  private readonly inks = new Float32Array(6);
  private skinAcc = 0;

  constructor(private readonly ctx: SceneCtx) {
    this.prog = makeProgram(ctx.gl, VS_TRI, FS, { label: "riso" });
  }

  resize(): void {}

  frame(sig: GlSignal, pal: ScenePalette, dt: number, w: number, h: number): void {
    this.kick = stepKickCount(this.kick, sig.onset);
    const r = risoReaction(sig);
    const asp = w / Math.max(1, h);
    // O teto de cada mancha anda todo quadro (nada salta); os pedaços se
    // acham a ~20 quadros/s, com os raios como estão desenhados.
    ageRisoSkin(this.skin, r.scale, dt);
    risoBalls(sig.clock * RISO_FLUXO, asp, this.skin.scale, this.balls);
    this.skinAcc += dt;
    if (this.skinAcc >= SKIN_STEP_S) {
      findRisoSplits(this.skin, this.balls, asp);
      this.skinAcc = 0;
    }
    const gl = this.ctx.gl;
    this.prog.use();
    this.prog.common(sig, pal, w, h);
    gl.uniform3fv(this.prog.loc("uBall"), this.balls);
    risoInks(pal.ink, pal.ink2, this.inks);
    const k = this.inks;
    gl.uniform3f(this.prog.loc("uMancha"), k[0], k[1], k[2]);
    gl.uniform3f(this.prog.loc("uMiolo"), k[3], k[4], k[5]);
    this.prog.f("uShift", r.shift);
    this.prog.f("uKickN", this.kick.n);
    this.prog.f("uCore", r.core);
    this.ctx.fullscreen();
  }

  dispose(): void {
    this.prog.dispose();
  }
}

export const riso: SceneDef = {
  key: "riso",
  create: (ctx) => new Riso(ctx),
};
