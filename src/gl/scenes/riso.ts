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
uniform vec3 uBall[5];     // centro (xy) e raio (z) de cada mancha, da CPU (risoSkin.ts)

const float ZOOM = ${RISO_ZOOM.toFixed(4)};

float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

void main() {
  float asp = uRes.x / uRes.y;
  vec2 q = (gl_FragCoord.xy / uRes - 0.5) * vec2(asp, 1.0) * ZOOM;

  // grão de impressão: a borda "ferve" 4 vezes por segundo
  float quadro = floor(uTime * 4.0);
  float g1 = h21(gl_FragCoord.xy + quadro);
  float g2 = h21(gl_FragCoord.xy * 1.3 + 7.0 + quadro);

  ${field("a", "q", "1.0")}
  float m1 = smoothstep(0.96, 1.04, fa + (g1 - 0.5) * 0.12);

  // segunda cor: só o miolo, fora de registro; o kick a desalinha
  vec2 desl = vec2(0.012, -0.008) + vec2(cos(uKickN * 2.4), sin(uKickN * 2.4)) * uShift;
  vec2 q2 = q + desl;
  ${field("b", "q2", "0.7225")}
  float m2 = smoothstep(1.55, 1.65, fb + (g2 - 0.5) * 0.15 + uCore);

  vec3 tinta2 = mix(uInk2, vec3(1.0), 0.5);
  vec3 col = 1.0 - (1.0 - uCanvas) * (1.0 - uInk * m1 * (0.82 + 0.18 * g2));
  col = 1.0 - (1.0 - col) * (1.0 - tinta2 * m2 * (0.78 + 0.22 * g1));
  col += (h21(gl_FragCoord.xy + fract(uTime) * 91.0) - 0.5) * 0.04;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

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
