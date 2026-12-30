/* ============================================================
   gl-bench/bench.ts — custo por cena do motor WebGL2, offscreen.

   Mesmo método do lab v2 (docs/design-refs/fundo-lab-v2): cada cena
   sozinha num canvas fora do DOM (1366x768 por padrão), 20 quadros de
   aquecimento e 5 lotes de 24 quadros, com um readPixels de 1 pixel
   no fim de cada lote para esperar a GPU terminar. O número soma CPU
   (física, uploads) e GPU. A composição do canvas na tela não entra.

   Diferença do lab: aqui roda o MOTOR DO APP (gl/engine.ts) com o
   REGISTRO DO APP (gl/registry.ts) — buffer reduzido, composite e
   troca de cena inclusos — e o sinal simulado passa pela cadeia real
   de gl/signal.ts.

   Parâmetros (query string):
     scenes=a,b   só essas chaves
     w=1857&h=1048
                  tamanho do canvas (padrão 1366x768; 1857x1048 é o
                  canvas real do CEO: monitor 1920x1080 com zoom 1,15)
     full         mede também, em resolução cheia, cada cena que usa
                  buffer reduzido (referência da alavanca maxRows)
     relief=L,F,S força o estilo do Relevo (linhas, forma, superfície;
                  ex.: relief=ridges,smooth,solid — campo inválido cai
                  no padrão, como no app)
     relief=all   mede o Relevo em TODAS as variantes numa rodada: o
                  original, mesh x 2 formas e ridges/contours/weave x
                  2 formas x 2 superfícies (15)
     every=<s>&from=<s>
                  com settle e shots, fotografa também DURANTE o settle, a
                  cada `every` s a partir de `from` (<base>-t<s>.png; com
                  every < 1, <base>-f<nnnn>.png, para montar vídeo): a
                  sequência de uma cena com estado numa rodada só
     at=<s>,<s>   com replay e shots: fotos nesses instantes do replay (s desde o
                  início), a cena desenhando os 8 s anteriores com o dt
                  gravado: replay-t<s>-<cena>.png
     lava=<look>  força o visual da Lava (original, glass, contour, matte; inválido
                  cai no original, como no app); lava=all mede as quatro numa
                  rodada, com um PNG de cada (lava-<look>.png)
     lavakick=<y> força a onda de calor do kick da Lava nessa altura (lados
                  menores a partir da base), na força máxima: a foto do pior
                  caso de brilho
     lavamask     junto de cada foto da Lava, <base>-mask.png do mesmo quadro:
                  R = cera, G = frente, B = trás (fração de cera, bordas
                  livres, defeitos por camada)
     settle=<s>   antes da foto, desenha esses segundos de sinal (até 60):
                  cena com estado próprio (ondas do kick da Lorem, giro da
                  Mandala) aparece com o estado desenvolvido
     shots        envia um PNG de cada cena/variante ao runner
                  (POST /shot?name=<chave>.png; Relevo com variante:
                  relief-<linhas>-<forma>-<superfície>.png)
     replay=fft-real-2609
                  troca o sim.ts pelo sinal REAL gravado no app
                  (src/gl/__fixtures__/fft-real-2609.json), evento a
                  evento com o dt gravado. Com shots, em vez do SHOT_T
                  fixo, fotografa os 2 PIORES instantes da reação antiga
                  do Relevo (maior F do original, a 5 s ou mais um do
                  outro): replay<n>-<chave ou relief-variante>.png. Sem
                  relief=, o Relevo sai em original (reação antiga),
                  ridges,smooth,solid e mesh,detailed,open (reação nova).
     cfg=ceo|default
                  cfg do sinal no replay: ceo (padrão, a que o CEO usa)
                  ou os defaults do app. Sem replay, sempre os defaults.
     xfade        mede cada cena COM a dissolução de troca de cena ativa
                  o quadro inteiro (retrato da cena anterior por cima,
                  gl/engine.ts): o custo extra da transição, por cena.
     ambient=1    mede cada cena no modo ambient (fora do Now Playing):
                  cena num buffer de tela cheia, redução a 1/4, desfoque
                  separável e composição com saturação/ganho (gl/ambient.ts).
                  A diferença para ambient=0 é o custo do passe; o shot sai
                  desfocado, como o app mostra na Home.
     sync         lê 1 pixel depois de CADA quadro, não só no fim do lote.
                  Necessário no llvmpipe (VM, sem GPU): o rasterizador por
                  bins descarta os quadros pendentes quando o próximo limpa
                  a tela inteira, e sem leitura por quadro só o último
                  quadro do lote é rasterizado. A cena direto na tela sai
                  barata demais; o ambient (que troca de framebuffer no
                  meio do quadro) não. Com sync os dois pagam o quadro
                  inteiro e a diferença é a do passe.

   O shot e a fração de pixels acesos saem de um quadro num instante
   FIXO do sinal simulado (SHOT_T), igual para todas as cenas e
   variantes: dá para comparar os PNGs lado a lado.

   Ao terminar: POST /result com o JSON e depois document.title =
   "BENCH " + JSON. O runner prefere o POST: o título do WebKit trunca
   em ~1000 caracteres, e a rodada relief=all passa disso.
   ============================================================ */

import { GlEngine } from "../../src/gl/engine";
import { SCENES } from "../../src/gl/registry";
import {
  LAVA_LOOKS,
  LAVA_LOOK_DEFAULT,
  LAVA_LOOK_KEYS,
  RELIEF_LINES,
  SCENE_KEYS,
  SCENE_LABELS,
  isLavaLook,
  sanitizeReliefStyle,
  setGlLavaLook,
  setGlReliefOverride,
  type LavaLook,
  type ReliefStyle,
  type SceneKey,
} from "../../src/gl/meta";
import { DEFAULT_GL_CFG, createGlSignal, stepGlSignal, type GlCfg, type GlSignal } from "../../src/gl/signal";
import {
  CEO_GL_CFG,
  decodeFixture,
  titleAt,
  worstInstants,
  type FftFixture,
  type FftReplay,
} from "../../src/gl/fftReplay";
import { reliefAmpFactor, reliefOriginalFactor } from "../../src/gl/reliefReaction";
import type { GlPalette } from "../../src/gl/palette";
import type { SceneDef } from "../../src/gl/scene";
import { lavaFieldFormat, setLavaDebugMask, setLavaKickProbe } from "../../src/gl/scenes/lava";
import { createSim, stepSim } from "./sim";

const QS = new URLSearchParams(location.search);
/** Tamanho do canvas; limitado a 4096 para não pedir buffer absurdo. */
const dim = (name: string, def: number) => {
  const v = parseInt(QS.get(name) ?? "", 10);
  return Number.isFinite(v) && v >= 64 && v <= 4096 ? v : def;
};
const W = dim("w", 1366);
const H = dim("h", 768);
/** Instante do shot, em segundos do sinal simulado: 15,75 s fica no
    pico de energia do ciclo de 32 s do sim.ts (máximo em t = 16 s) e
    ~0,1 s depois de um bumbo (tempo 24 a 92 BPM = 15,65 s) — graves e
    batida altos, terreno com relevo bem visível. */
const SHOT_T = 15.75;
/** Gravações disponíveis para ?replay= (import dinâmico: sem replay, a
    página não carrega os 234 KB da fixture). */
const REPLAYS: Record<string, () => Promise<FftFixture>> = {
  "fft-real-2609": () =>
    import("../../src/gl/__fixtures__/fft-real-2609.json").then((m) => m.default as unknown as FftFixture),
};
/** Com replay e at=, a cena desenha estes segundos antes de cada foto. */
const REPLAY_DRAW_S = 8;
/** Instantes fotografados no replay e a distância mínima entre eles (s). */
const REPLAY_SHOTS = 2;
const REPLAY_GAP_S = 5;
const WARM = 20;
const BATCHES = 5;
const PER_BATCH = 24;
const DT = 1 / 60;

/** Tema Copper (o padrão), canvas preto fixo como no app. */
const COPPER: GlPalette = {
  canvas: { r: 0, g: 0, b: 0 },
  ink: { r: 0xc6, g: 0x63, b: 0x3d },
  ink2: { r: 0xd8, g: 0x7a, b: 0x52 },
  soft: { r: 0x85, g: 0x82, b: 0x7b },
};

/** `pal=RRGGBB,RRGGBB` (ink,ink2) troca a paleta: ver a cena com a cor
    de uma capa real. Inválido ou ausente = Copper. */
function paletteFromQuery(v: string | null): GlPalette {
  const hex = (h: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(h.trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  };
  const [a, b] = (v ?? "").split(",");
  const ink = a ? hex(a) : null;
  const ink2 = b ? hex(b) : null;
  return ink ? { ...COPPER, ink, ink2: ink2 ?? ink } : COPPER;
}

interface SceneResult {
  key: string;
  label: string;
  /** Relevo: "<linhas>-<forma>-<superfície>"; Lava: o visual; ausente nas outras cenas. */
  variant?: string;
  /** Mediana dos 5 lotes, ms por quadro. */
  ms: number | null;
  min: number | null;
  max: number | null;
  /** Tamanho da saída da cena (o buffer reduzido, se houver). */
  out: string;
  /** Fração de pixels acesos no quadro de SHOT_T (sanidade: 0 = nada desenhado). */
  lit: number | null;
  glError: number;
  error: string | null;
  /** Observação da cena (Lava: formato do buffer do campo que o contexto aceitou). */
  note?: string;
}

const logEl = document.getElementById("log");
const log = (s: string) => {
  if (logEl) logEl.textContent += s + "\n";
  console.log("[gl-bench] " + s);
};
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** Entrega o resultado ao runner (POST, sem limite de tamanho) e sinaliza
    pelo título, que é o que o runner espera. */
async function finish(out: unknown): Promise<void> {
  const json = JSON.stringify(out);
  await fetch("/result", { method: "POST", body: json }).catch(() => {});
  document.title = "BENCH " + json;
}

function litFraction(gl: WebGL2RenderingContext, px: Uint8Array): number {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let on = 0;
  for (let i = 0; i < px.length; i += 4) if (Math.max(px[i], px[i + 1], px[i + 2]) > 12) on++;
  return on / (W * H);
}

async function postShot(name: string, px: Uint8Array): Promise<void> {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(W, H);
  const row = W * 4;
  for (let y = 0; y < H; y++) img.data.set(px.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  ctx.putImageData(img, 0, 0);
  const blob: Blob | null = await new Promise((r) => c.toBlob(r, "image/png"));
  if (blob) await fetch(`/shot?name=${encodeURIComponent(name)}`, { method: "POST", body: blob }).catch(() => {});
}

/** As 15 variantes do Relevo, na ordem do painel. "original" e "mesh"
    ignoram a superfície (sempre vazadas) e o original ignora a forma. */
function reliefVariants(): ReliefStyle[] {
  const out: ReliefStyle[] = [{ lines: "original", shape: "detailed", surface: "open" }];
  for (const shape of ["detailed", "smooth"] as const) out.push({ lines: "mesh", shape, surface: "open" });
  for (const lines of ["ridges", "contours", "weave"] as const)
    for (const shape of ["detailed", "smooth"] as const)
      for (const surface of ["open", "solid"] as const) out.push({ lines, shape, surface });
  return out;
}

const variantName = (st: ReliefStyle) => `${st.lines}-${st.shape}-${st.surface}`;
const lineLabel = (st: ReliefStyle) => RELIEF_LINES.find((l) => l.key === st.lines)?.label ?? st.lines;

interface PlanItem {
  key: string;
  label: string;
  relief?: ReliefStyle;
  lava?: LavaLook;
  shot: string;
}

async function run(): Promise<void> {
  const q = QS;
  const only = q.get("scenes")?.split(",").filter(Boolean);
  const wantFull = q.has("full");
  const xfade = q.has("xfade");
  const ambient = q.get("ambient") === "1";
  const syncEach = q.has("sync");
  const shots = q.has("shots");
  const settle = Math.max(0, Math.min(60, Number(q.get("settle") ?? 0) || 0));
  const reliefQ = q.get("relief");
  const lavaQ = q.get("lava");
  const lavaPlan: LavaLook[] | null =
    lavaQ === "all" ? [...LAVA_LOOK_KEYS] : lavaQ ? [isLavaLook(lavaQ) ? lavaQ : LAVA_LOOK_DEFAULT] : null;
  const every = Math.max(0, Number(q.get("every") ?? 0) || 0);
  const from = Math.max(0, Number(q.get("from") ?? 0) || 0);
  const lavaKickY = q.get("lavakick");
  setLavaKickProbe(lavaKickY !== null && Number.isFinite(Number(lavaKickY)) ? { y: Number(lavaKickY), amp: 1 } : null);
  const lavaMask = q.has("lavamask");
  const at = (q.get("at") ?? "").split(",").map(Number).filter((t) => Number.isFinite(t) && t > 0);
  const replayQ = q.get("replay");
  let replay: FftReplay | null = null;
  if (replayQ) {
    const load = REPLAYS[replayQ];
    if (!load) {
      await finish({ error: `replay desconhecido: ${replayQ} (há: ${Object.keys(REPLAYS).join(", ")})`, results: [] });
      return;
    }
    replay = decodeFixture(await load());
  }
  const cfg: GlCfg = replay && q.get("cfg") !== "default" ? CEO_GL_CFG : DEFAULT_GL_CFG;
  const reliefPlan: ReliefStyle[] | null =
    reliefQ === "all"
      ? reliefVariants()
      : reliefQ
        ? (() => {
            const [lines, shape, surface] = reliefQ.split(",");
            return [sanitizeReliefStyle({ lines, shape, surface })];
          })()
        : replay && shots
          ? [
              { lines: "original", shape: "detailed", surface: "open" },
              { lines: "ridges", shape: "smooth", surface: "solid" },
              { lines: "mesh", shape: "detailed", surface: "open" },
            ]
          : null;

  // Replay: o sinal de cada instante a fotografar, calculado uma vez
  // (a cadeia do app desde o 1º evento até o instante, dt gravado).
  const instants: { name: string; t: number; title: string; oldF: number; newF: number; sig: GlSignal }[] = [];
  if (replay) {
    const worst = worstInstants(replay, cfg, reliefOriginalFactor, REPLAY_SHOTS, REPLAY_GAP_S);
    worst.forEach((w, n) => {
      const sig = createGlSignal();
      const raw = { low: 0, mid: 0, high: 0 };
      for (let i = 0; i <= w.index; i++) {
        raw.low = replay.v[3 * i];
        raw.mid = replay.v[3 * i + 1];
        raw.high = replay.v[3 * i + 2];
        stepGlSignal(sig, replay.dt[i], true, raw, cfg);
      }
      instants.push({
        name: `replay${n + 1}`,
        t: +w.t.toFixed(2),
        title: titleAt(replay, w.index),
        oldF: +reliefOriginalFactor(sig).toFixed(3),
        newF: +reliefAmpFactor(sig).toFixed(3),
        sig,
      });
    });
    for (const x of instants) log(`${x.name}: ${x.title} @ ${x.t} s · F antigo ${x.oldF} · F novo ${x.newF}`);
  }

  // Registro do bench: o do app + variantes em resolução cheia (?full).
  const registry: Record<string, SceneDef> = { ...SCENES };
  const plan: PlanItem[] = [];
  for (const k of SCENE_KEYS) {
    if (only && !only.includes(k)) continue;
    if (k === "relief" && reliefPlan) {
      for (const st of reliefPlan) {
        plan.push({
          key: k,
          label: `${SCENE_LABELS[k]} · ${lineLabel(st)} · ${st.shape} · ${st.surface}`,
          relief: st,
          shot: `relief-${variantName(st)}.png`,
        });
      }
    } else if (k === "lava" && lavaPlan) {
      for (const look of lavaPlan) {
        const lbl = LAVA_LOOKS.find((m) => m.key === look)?.label ?? look;
        // Chave própria por visual: o motor recria a cena (estado do zero), e
        // as fotos das variantes saem do MESMO instante do ciclo.
        const vk = `lava#${look}`;
        registry[vk] = SCENES.lava;
        plan.push({ key: vk, label: `${SCENE_LABELS[k]} · ${lbl}`, lava: look, shot: `lava-${look}.png` });
      }
    } else {
      plan.push({ key: k, label: SCENE_LABELS[k], shot: `${k}.png` });
    }
    if (wantFull && SCENES[k].maxRows) {
      const fk = `${k}@full`;
      registry[fk] = { ...SCENES[k], maxRows: undefined, key: k };
      plan.push({ key: fk, label: `${SCENE_LABELS[k]} (resolução cheia)`, shot: `${k}-full.png` });
    }
  }

  const out: {
    ua: string;
    renderer: string;
    size: string;
    method: string;
    results: SceneResult[];
    replay?: { name: string; cfg: string; instants: { name: string; t: number; title: string; oldF: number; newF: number }[] };
    error?: string;
  } = {
    ua: navigator.userAgent,
    renderer: "",
    size: `${W}x${H}`,
    method: `${WARM} de aquecimento + ${BATCHES}x${PER_BATCH} quadros, readPixels por lote; ms = mediana dos lotes${q.has("xfade") ? "; com a dissolução ativa" : ""}${ambient ? "; modo ambient (desfoque na GPU)" : ""}${syncEach ? "; readPixels a cada quadro" : ""}`,
    results: [],
  };
  if (replay)
    out.replay = {
      name: replayQ!,
      cfg: cfg === CEO_GL_CFG ? "ceo" : "default",
      instants: instants.map(({ sig: _s, ...rest }) => rest),
    };

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  let engine: GlEngine;
  try {
    engine = new GlEngine(canvas, { scenes: registry, fadeTimeScale: xfade ? 1e-6 : 1 });
  } catch (e) {
    out.error = e instanceof Error ? e.message : String(e);
    await finish(out);
    return;
  }
  const gl = engine.gl;
  out.renderer = engine.rendererName();
  engine.resize(W, H);
  engine.setPalette(paletteFromQuery(q.get("pal")));
  // O primeiro quadro crava o modo: ambient=1 já mede o passe inteiro,
  // sem a rampa de 420 ms.
  engine.setMode(ambient ? "ambient" : "focused");
  const one = new Uint8Array(4);
  const full = new Uint8Array(W * H * 4);

  // xfade: uma cena anterior desenhada (o retrato sai dela) e, a partir
  // daí, toda cena entra com setScene(…, true) — o véu não termina.
  if (xfade && plan.length) {
    const prev = SCENE_KEYS.find((k) => k !== plan[0].key) ?? plan[0].key;
    try {
      engine.setScene(prev as SceneKey);
      engine.frame(createGlSignal(), DT);
    } catch (e) {
      log(`  xfade: cena anterior ${prev} falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const { key, label, relief, lava, shot } of plan) {
    const r: SceneResult = { key, label, ms: null, min: null, max: null, out: "", lit: null, glError: 0, error: null };
    if (relief) r.variant = variantName(relief);
    if (lava) r.variant = lava;
    out.results.push(r);
    log(`medindo ${label}…`);
    await tick();
    // A cena lê o estilo a cada quadro: o override vale já no aquecimento
    // (que absorve a compilação da variante nova).
    setGlReliefOverride(relief ?? null);
    setGlLavaLook(lava ?? LAVA_LOOK_DEFAULT);
    try {
      engine.setScene(key as SceneKey, xfade);
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      log(`  ERRO: ${r.error}`);
      continue;
    }
    const o = engine.outputSize;
    r.out = `${o.w}x${o.h}`;
    const sim = createSim();
    const sig = createGlSignal();
    // Replay: um evento gravado por quadro, em laço, com o dt gravado.
    let cursor = 0;
    const raw = { low: 0, mid: 0, high: 0 };
    const step = () => {
      if (replay) {
        const i = cursor;
        cursor = (cursor + 1) % replay.n;
        raw.low = replay.v[3 * i];
        raw.mid = replay.v[3 * i + 1];
        raw.high = replay.v[3 * i + 2];
        stepGlSignal(sig, replay.dt[i], true, raw, cfg);
      } else stepGlSignal(sig, DT, true, stepSim(sim, DT), cfg);
      engine.frame(sig, DT);
      if (syncEach) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
    };
    try {
      for (let i = 0; i < WARM; i++) step();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
      const times: number[] = [];
      for (let b = 0; b < BATCHES; b++) {
        const t0 = performance.now();
        for (let i = 0; i < PER_BATCH; i++) step();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
        times.push((performance.now() - t0) / PER_BATCH);
        await tick();
      }
      times.sort((a, b) => a - b);
      r.ms = +times[Math.floor(BATCHES / 2)].toFixed(3);
      r.min = +times[0].toFixed(3);
      r.max = +times[BATCHES - 1].toFixed(3);
      // Quadro do shot: sinal recomeçado e avançado até SHOT_T SEM desenhar,
      // e então UM quadro. O Relevo depende só do sinal, então o shot dele
      // é o mesmo em toda rodada; cena com estado próprio integrado segue
      // de onde a medição parou.
      if (replay && at.length) {
        // at=<s>,...: em cada instante, a cadeia do app desde o 1º evento e a
        // cena DESENHANDO os últimos REPLAY_DRAW_S segundos com o dt gravado
        // (cena com estado próprio, como o calor da Lava, chega aquecida).
        for (const t of at) {
          const sig = createGlSignal();
          const raw = { low: 0, mid: 0, high: 0 };
          let secs = 0;
          for (let i = 0; i < replay.n && secs < t; i++) {
            raw.low = replay.v[3 * i];
            raw.mid = replay.v[3 * i + 1];
            raw.high = replay.v[3 * i + 2];
            stepGlSignal(sig, replay.dt[i], true, raw, cfg);
            secs += replay.dt[i];
            if (secs >= t - REPLAY_DRAW_S) engine.frame(sig, replay.dt[i]);
          }
          r.glError = r.glError || gl.getError();
          r.lit = +litFraction(gl, full).toFixed(4);
          if (shots) await postShot(`replay-t${Math.round(t)}-${shot}`, full);
        }
      } else if (replay) {
        // Um quadro por instante pior; cópia do sinal (o frame não o
        // altera, mas a cena lê o objeto: cópia deixa o de referência limpo).
        for (const x of instants) {
          engine.frame({ ...x.sig }, DT);
          r.glError = r.glError || gl.getError();
          r.lit = +litFraction(gl, full).toFixed(4);
          if (shots) await postShot(`${x.name}-${shot}`, full);
        }
      } else {
        const shotSim = createSim();
        const shotSig = createGlSignal();
        for (let t = 0; t < SHOT_T; t += DT) stepGlSignal(shotSig, DT, true, stepSim(shotSim, DT), DEFAULT_GL_CFG);
        // Máscara da Lava do MESMO quadro: redesenha com o mesmo sinal (relógio
        // parado, a cera não anda) com a máscara ligada.
        const maskShot = async (name: string) => {
          if (!lavaMask || !key.startsWith("lava")) return;
          setLavaDebugMask(true);
          engine.frame(shotSig, DT);
          litFraction(gl, full);
          await postShot(name.replace(/\.png$/, "-mask.png"), full);
          setLavaDebugMask(false);
        };
        // settle=<s>: cena com estado próprio (ondas do kick, giro) ganha
        // esses segundos DESENHANDO antes da foto, com o sinal já aquecido.
        const frames = Math.round(settle / DT);
        let next = every > 0 ? from : Infinity;
        let nShot = 0;
        for (let f = 1; f <= frames; f++) {
          stepGlSignal(shotSig, DT, true, stepSim(shotSim, DT), DEFAULT_GL_CFG);
          engine.frame(shotSig, DT);
          if (shots && f * DT >= next - 1e-6) {
            litFraction(gl, full);
            // every < 1 s (quadros de vídeo): numera em sequência; senão, o segundo
            const name = shot.replace(
              /\.png$/,
              every < 1 ? `-f${String(nShot++).padStart(4, "0")}.png` : `-t${next.toFixed(0).padStart(2, "0")}.png`,
            );
            await postShot(name, full);
            await maskShot(name);
            next += every;
          }
        }
        engine.frame(shotSig, DT);
        r.glError = gl.getError();
        r.lit = +litFraction(gl, full).toFixed(4);
        if (shots) await postShot(shot, full);
        if (shots) await maskShot(shot);
      }
      if (key.startsWith("lava")) r.note = `campo ${lavaFieldFormat() ?? "?"}`;
      log(`  ${r.ms} ms (min ${r.min}, max ${r.max}) · saída ${r.out} · acesos ${(r.lit * 100).toFixed(1)}%`);
    } catch (e) {
      r.error = e instanceof Error ? e.message : String(e);
      log(`  ERRO: ${r.error}`);
    }
  }
  setGlReliefOverride(null);
  setGlLavaLook(LAVA_LOOK_DEFAULT);
  setLavaKickProbe(null);
  setLavaDebugMask(false);
  engine.dispose();
  await finish(out);
}

run().catch((e) => finish({ error: e instanceof Error ? e.message : String(e), results: [] }));
