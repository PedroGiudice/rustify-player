/* ============================================================
   lava.test.ts — a cor e a reação da Lava (scenes/lava.ts).

   - Rampa de calor: a claridade (L do OKLab) de cada parada é FIXA para
     qualquer capa; a capa decide só matiz e croma (doutrina da Tinta e da
     Riso, orçamento de brilho das cenas). L medido aqui com as matrizes do
     OKLab (Ottosson), escritas de novo neste arquivo: não reusa o conversor
     da cena.
   - Reação no sinal REAL gravado no app (fft-real-2609), pela cadeia do
     app (stepGlSignal), como em gl/sceneReaction.test.ts.
   ============================================================ */

import { describe, it, expect } from "vitest";
import fx from "../__fixtures__/fft-real-2609.json";
import { decodeFixture, type FftFixture } from "../fftReplay";
import { createGlSignal, stepGlSignal, DEFAULT_GL_CFG, type GlCfg } from "../signal";
import {
  LAVA_BACK_DL,
  LAVA_COLORS,
  LAVA_LOOK_COLORS,
  LAVA_LOOK_STOPS,
  LAVA_RAMP,
  createLavaState,
  lavaColors,
  lavaLookColors,
  stepLavaState,
} from "./lava";

/* ---------- OKLab, independente do código da cena ---------- */

const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
function oklabL(r: number, g: number, b: number): number {
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}
/** L, a, b do OKLab, com as matrizes do Ottosson. */
function oklab(r: number, g: number, b: number): [number, number, number] {
  const R = lin(r), G = lin(g), B = lin(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
/** Matiz (graus) e croma no OKLab. */
function oklabHC(r: number, g: number, b: number): { h: number; c: number } {
  const [, A, Bb] = oklab(r, g, b);
  return { h: ((Math.atan2(Bb, A) * 180) / Math.PI + 360) % 360, c: Math.hypot(A, Bb) };
}
const hueGap = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
/** sRGB 0..1 de um matiz HSL saturado (as capas do teste). */
function hueRgb(h: number, s = 0.75, l = 0.5): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4)];
}
const hex = (s: string): [number, number, number] => [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255) as [number, number, number];

describe("rampa de calor: L fixo do OKLab, qualquer capa", () => {
  const capas: [string, [number, number, number], [number, number, number]][] = [];
  for (let h = 0; h < 360; h += 15) capas.push([`matiz ${h}°`, hueRgb(h), hueRgb(h)]);
  capas.push(["verde-limão 9af425", hex("9af425"), hex("9af920")]);
  capas.push(["azul 2a6fdb", hex("2a6fdb"), hex("2a6fdb")]);
  capas.push(["laranja com segunda cor azul", hex("e0651e"), hex("2a6fdb")]);
  capas.push(["cinza (capa acromática)", [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]]);

  it.each(capas)("%s", (_n, ink, ink2) => {
    const out = new Float32Array(LAVA_COLORS * 3);
    lavaColors(ink, ink2, out);
    expect(out.every((v) => v >= -1e-4 && v <= 1 + 1e-4)).toBe(true);
    for (let k = 0; k < LAVA_RAMP.length; k++) {
      const front = oklabL(out[3 * k], out[3 * k + 1], out[3 * k + 2]);
      const back = oklabL(out[15 + 3 * k], out[15 + 3 * k + 1], out[15 + 3 * k + 2]);
      expect(front).toBeCloseTo(LAVA_RAMP[k].L, 2);
      expect(back).toBeCloseTo(LAVA_RAMP[k].L - LAVA_BACK_DL, 2);
    }
  });
});

describe("a capa decide o matiz e o croma da cera", () => {
  const body = (ink: [number, number, number]) => {
    const out = new Float32Array(LAVA_COLORS * 3);
    lavaColors(ink, ink, out);
    return oklabHC(out[6], out[7], out[8]); // parada 2: o corpo, sem giro
  };

  it.each([0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330])("capa de matiz %d°: o corpo sai no tom dela", (h) => {
    const ink = hueRgb(h);
    expect(hueGap(body(ink).h, oklabHC(...ink).h)).toBeLessThan(3);
  });

  it("capa mais saturada dá cera mais saturada; capa cinza, cera quase sem cor", () => {
    for (const h of [20, 140, 250]) expect(body(hueRgb(h, 0.9)).c).toBeGreaterThan(body(hueRgb(h, 0.15)).c + 0.03);
    expect(body([0.5, 0.5, 0.5]).c).toBeLessThan(0.03);
  });
});

describe("cor contínua: capa mudando devagar nunca faz a rampa saltar", () => {
  // O app troca de capa por morph: 1 s na troca de faixa, 10 s no ciclo da
  // paleta ("Da capa, alterna"). A rampa girava para um lado ou para o outro
  // do círculo por um sinal, e a segunda cor entrava por um limiar: capa
  // cruzando o amarelo-esverdeado (o pivô), o violeta (o antípoda) ou o
  // limiar da segunda cor fazia as paradas saltarem de cor num quadro
  // (revisão de 20/12/2026). Aqui a capa anda em passos de 0,25° de matiz e
  // nenhuma das 12 cores pode andar mais que LIMITE no OKLab entre dois
  // passos: 0,02 é da ordem da menor diferença de cor que se nota lado a
  // lado. (Medir por canal sRGB engana: canal perto de zero salta 0,08 com a
  // gama sem a cor mudar à vista.)
  const LIMITE = 0.02;
  type Rgb = [number, number, number];
  type ColorsFn = (ink: Rgb, ink2: Rgb, out: Float32Array) => void;
  function maxJump(steps: number, at: (t: number) => [Rgb, Rgb], fn: ColorsFn = lavaColors, n = LAVA_COLORS): number {
    const prev = new Float32Array(n * 3), cur = new Float32Array(n * 3);
    let worst = 0;
    for (let i = 0; i <= steps; i++) {
      const [ink, ink2] = at(i / steps);
      fn(ink, ink2, cur);
      if (i > 0)
        for (let j = 0; j < cur.length; j += 3) {
          const p = oklab(prev[j], prev[j + 1], prev[j + 2]), c = oklab(cur[j], cur[j + 1], cur[j + 2]);
          worst = Math.max(worst, Math.hypot(c[0] - p[0], c[1] - p[1], c[2] - p[2]));
        }
      prev.set(cur);
    }
    return worst;
  }
  const LARANJA = hex("e0651e"), AZUL = hex("2a6fdb");

  it("a capa dá a volta no círculo (uma cor só)", () => {
    expect(maxJump(1440, (t) => [hueRgb(360 * t), hueRgb(360 * t)])).toBeLessThan(LIMITE);
  });
  it("a capa dá a volta, segunda cor parada no azul", () => {
    expect(maxJump(1440, (t) => [hueRgb(360 * t), AZUL])).toBeLessThan(LIMITE);
  });
  it("a segunda cor dá a volta, capa parada no laranja", () => {
    expect(maxJump(1440, (t) => [LARANJA, hueRgb(360 * t)])).toBeLessThan(LIMITE);
  });
  it("a segunda cor (amarelo, vizinha do laranja) perde a saturação até o cinza", () => {
    expect(maxJump(400, (t) => [LARANJA, hueRgb(60, 0.75 * (1 - t))])).toBeLessThan(LIMITE);
  });
  // As variantes (Vidro, Contorno, Fosca) passam pelos mesmos quatro morphs.
  describe.each(["glass", "contour", "matte"] as const)("variante %s", (look) => {
    const fn: ColorsFn = (ink, ink2, out) => lavaLookColors(look, ink, ink2, out);
    const jump = (steps: number, at: (t: number) => [Rgb, Rgb]) => maxJump(steps, at, fn, LAVA_LOOK_COLORS);
    it("a capa dá a volta no círculo (uma cor só)", () => {
      expect(jump(1440, (t) => [hueRgb(360 * t), hueRgb(360 * t)])).toBeLessThan(LIMITE);
    });
    it("a capa dá a volta, segunda cor parada no azul", () => {
      expect(jump(1440, (t) => [hueRgb(360 * t), AZUL])).toBeLessThan(LIMITE);
    });
    it("a segunda cor dá a volta, capa parada no laranja", () => {
      expect(jump(1440, (t) => [LARANJA, hueRgb(360 * t)])).toBeLessThan(LIMITE);
    });
    it("a segunda cor perde a saturação até o cinza", () => {
      expect(jump(400, (t) => [LARANJA, hueRgb(60, 0.75 * (1 - t))])).toBeLessThan(LIMITE);
    });
  });
  it("a segunda cor vizinha entra de verdade no alto da rampa", () => {
    // senão a continuidade acima passaria com a segunda cor ignorada
    const so = new Float32Array(LAVA_COLORS * 3), com = new Float32Array(LAVA_COLORS * 3);
    lavaColors(LARANJA, LARANJA, so);
    lavaColors(LARANJA, hueRgb(60), com);
    const topo = (o: Float32Array) => oklabHC(o[12], o[13], o[14]).h; // parada 4, a mais quente
    expect(hueGap(topo(com), oklabHC(...hueRgb(60)).h)).toBeLessThan(4);
    expect(hueGap(topo(com), topo(so))).toBeGreaterThan(15);
  });
});

/** Sinal sintético: só o relógio e o grave, o resto zerado. */
function runState(frames: number, step: (s: ReturnType<typeof createGlSignal>, i: number) => void) {
  const s = createGlSignal();
  const st = createLavaState();
  for (let i = 0; i < frames; i++) {
    step(s, i);
    stepLavaState(st, s, 1 / 60);
  }
  return st;
}

describe("relógio da cena: o som muda a velocidade, nunca a posição", () => {
  // 20 s de relógio a 60 Hz. Sem grave a cera anda a 0,6 do relógio (o ritmo);
  // com o grave no talo o tempo todo, no máximo 50 % mais rápido (regra da
  // cena: "o calor no máximo acelera a cera em +50 %").
  const frio = runState(1200, (s) => { s.clock += 1 / 60; }).tau;
  const quente = runState(1200, (s) => { s.clock += 1 / 60; s.swell = 1; }).tau;

  it("sem grave: 0,6 s de cera por segundo de relógio", () => {
    expect(frio).toBeGreaterThan(11.8);
    expect(frio).toBeLessThan(12.05);
  });
  it("grave no talo: mais rápida, mas nunca além de +50 %", () => {
    expect(quente / frio).toBeGreaterThan(1.3);
    expect(quente / frio).toBeLessThanOrEqual(1.5);
  });
  it("salto de 30 s no relógio não vira salto da cera", () => {
    const st = runState(600, (s, i) => { s.clock += i === 300 ? 30 : 1 / 60; });
    // 10 s de cera normal (6 s de vídeo) + no máximo um quadro "longo" (0,25 s)
    expect(st.tau).toBeLessThan(0.6 * (600 / 60) + 0.25);
  });
  it("relógio que volta (sinal recomeçado): a cera para, não recua", () => {
    let before = 0;
    const st = runState(600, (s, i) => {
      if (i === 300) s.clock = 0;
      else s.clock += 1 / 60;
    });
    const half = runState(300, (s) => { s.clock += 1 / 60; }).tau;
    before = half;
    expect(st.tau).toBeGreaterThanOrEqual(before);
    expect(st.tau).toBeLessThan(0.6 * 10 + 0.01);
  });
});

const replay = decodeFixture(fx as unknown as FftFixture);
/** Ajustes do Tweaks do CEO lidos no app em 30/10/2026 (os de sceneReaction.test.ts). */
const CEO: GlCfg = { bassGain: 0.35, midGain: 0.05, trebleGain: 0.1, smoothing: 1, speed: 0.15, beatMode: "pulse", beatDepth: 0.7 };

function replayLava(cfg: GlCfg) {
  const s = createGlSignal();
  const st = createLavaState();
  const raw = { low: 0, mid: 0, high: 0 };
  const heat: number[] = [];
  let secs = 0, lastTau = 0, backwards = 0;
  for (let i = 0; i < replay.n; i++) {
    raw.low = replay.v[3 * i];
    raw.mid = replay.v[3 * i + 1];
    raw.high = replay.v[3 * i + 2];
    stepGlSignal(s, replay.dt[i], true, raw, cfg);
    stepLavaState(st, s, replay.dt[i]);
    secs += replay.dt[i];
    if (st.tau < lastTau) backwards++;
    lastTau = st.tau;
    if (secs > 3) heat.push(st.heat);
  }
  heat.sort((a, b) => a - b);
  const q = (p: number) => heat[Math.floor(p * (heat.length - 1))];
  return { p5: q(0.05), p50: q(0.5), p95: q(0.95), kicksPerMin: (st.kicks / secs) * 60, tau: st.tau, backwards, secs };
}

describe("reação no sinal real (fft-real-2609, 12 min)", () => {
  // Medido em dez/2026: CEO p5 0,00 / p50 0,08 / p95 0,52; padrão 0,00 / 0,30 /
  // 0,88; 33,6 kicks/min nos dois. Calor 0,5 = cera 25 % mais rápida e 2 % maior.
  it("ajustes do CEO: o calor anda (de ~0 a ~0,5) e o kick dispara", () => {
    const r = replayLava(CEO);
    expect(r.p5).toBeLessThan(0.05);
    expect(r.p95).toBeGreaterThan(0.4);
    expect(r.p95 - r.p5).toBeGreaterThan(0.35);
    expect(r.kicksPerMin).toBeGreaterThan(20);
    expect(r.kicksPerMin).toBeLessThan(60);
  });

  it("ajustes padrão: o calor anda (de ~0 a ~0,9) e o kick dispara", () => {
    const r = replayLava(DEFAULT_GL_CFG);
    expect(r.p5).toBeLessThan(0.05);
    expect(r.p95).toBeGreaterThan(0.75);
    expect(r.kicksPerMin).toBeGreaterThan(20);
    expect(r.kicksPerMin).toBeLessThan(60);
  });

  it("beat depth 0 ou batida desligada: nenhum kick", () => {
    expect(replayLava({ ...CEO, beatDepth: 0 }).kicksPerMin).toBe(0);
    expect(replayLava({ ...DEFAULT_GL_CFG, beatDepth: 0 }).kicksPerMin).toBe(0);
    expect(replayLava({ ...DEFAULT_GL_CFG, beatMode: "off" }).kicksPerMin).toBe(0);
  });

  it("o relógio da cena só anda para a frente e acelera com o calor, sem salto", () => {
    const ceo = replayLava(CEO);
    const def = replayLava(DEFAULT_GL_CFG);
    expect(ceo.backwards).toBe(0);
    expect(def.backwards).toBe(0);
    // ritmo 0,6 do relógio do sinal; o calor soma no máximo +50 %
    expect(Number.isFinite(def.tau)).toBe(true);
    expect(def.tau).toBeGreaterThan(0.6 * 0.5 * def.secs);
  });
});

describe("variantes: L fixo do OKLab por papel, a capa decide o matiz", () => {
  const capas: [string, [number, number, number], [number, number, number]][] = [];
  for (let h = 0; h < 360; h += 30) capas.push([`matiz ${h}°`, hueRgb(h), hueRgb(h)]);
  capas.push(["verde-limão 9af425", hex("9af425"), hex("9af920")]);
  capas.push(["azul 2a6fdb", hex("2a6fdb"), hex("2a6fdb")]);
  capas.push(["cinza (capa acromática)", [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]]);

  describe.each(["glass", "contour", "matte"] as const)("%s", (look) => {
    it.each(capas)("%s", (_n, ink, ink2) => {
      const out = new Float32Array(LAVA_LOOK_COLORS * 3);
      lavaLookColors(look, ink, ink2, out);
      expect(out.every((v) => v >= -1e-4 && v <= 1 + 1e-4)).toBe(true);
      const stops = LAVA_LOOK_STOPS[look];
      for (let k = 0; k < stops.length; k++)
        expect(oklabL(out[3 * k], out[3 * k + 1], out[3 * k + 2])).toBeCloseTo(stops[k].L, 2);
      // papéis não usados ficam pretos
      for (let k = stops.length; k < LAVA_LOOK_COLORS; k++) expect(out[3 * k] + out[3 * k + 1] + out[3 * k + 2]).toBe(0);
    });

    it("o papel sem giro de matiz sai no tom da capa", () => {
      const k = LAVA_LOOK_STOPS[look].findIndex((st) => st.dh === 0 || Math.abs(st.dh) <= 4);
      for (const h of [0, 60, 120, 200, 260, 320]) {
        const ink = hueRgb(h);
        const out = new Float32Array(LAVA_LOOK_COLORS * 3);
        lavaLookColors(look, ink, ink, out);
        const got = oklabHC(out[3 * k], out[3 * k + 1], out[3 * k + 2]);
        expect(hueGap(got.h, oklabHC(...ink).h)).toBeLessThan(6);
      }
    });
  });
});
