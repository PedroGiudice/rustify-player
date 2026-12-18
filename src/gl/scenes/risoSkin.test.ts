/* ============================================================
   risoSkin.test.ts — a pele da Riso (pedido do CEO, 31/10/2026;
   refeita em 08/12/2026 para morar na escala, não no campo).

   O que se trava aqui:
     - o teto de escala de cada mancha: nasce na escala da separação
       (sem salto), sai com velocidade zero, chega ao fundo em
       SKIN_ATTACK s, só desce enquanto vale e solta até SKIN_LIFE s;
       parado (escala 1) não muda nada;
     - a pele nasce nas duas pontas de um par que deixa de estar no
       mesmo pedaço, e só nelas;
     - no sinal REAL gravado no app (fft-real-2609) com os ajustes do CEO,
       medido numa grade própria (80x45, mais fina que a da cena): tocando,
       nada volta a fundir em até 2 s depois de separar (sem pele: 28 % das
       separações), o tempo num blob só cai, nenhum salto de área novo; e
       parado a cena é idêntica à sem pele.
   ============================================================ */

import { describe, it, expect } from "vitest";
import fx from "../__fixtures__/fft-real-2609.json";
import { decodeFixture, type FftFixture } from "../fftReplay";
import { createGlSignal, stepGlSignal, type GlCfg } from "../signal";
import { risoReaction } from "./riso";
import {
  ageRisoSkin, createRisoSkin, findRisoSplits, labelPieces, risoBalls, risoExtentX, risoExtentY, risoField, skinCeiling, skinOfAge,
  RISO_FLUXO, RISO_N, RISO_ZOOM, SKIN_ATTACK, SKIN_HOLD, SKIN_LIFE, SKIN_STEP_S,
} from "./risoSkin";

const FRAME = 1 / 60;

describe("Riso: teto de escala da pele", () => {
  it("escala por mancha: o vetor muda só o raio de cada uma; escalar igual a vetor igual", () => {
    const a = risoBalls(2.7, 16 / 9, 1.1, new Float32Array(15));
    const b = risoBalls(2.7, 16 / 9, [1.1, 1.1, 1.1, 1.1, 1.1], new Float32Array(15));
    expect([...b]).toEqual([...a]);
    const c = risoBalls(2.7, 16 / 9, [1, 1.1, 1.1, 1.1, 1.1], new Float32Array(15));
    expect(c[0]).toBe(a[0]);
    expect(c[1]).toBe(a[1]);
    expect(c[2]).toBeCloseTo(a[2] / 1.1, 6);
  });

  it("força pela idade: cheia até SKIN_HOLD, some em S, zero em SKIN_LIFE", () => {
    expect(skinOfAge(0)).toBe(1);
    expect(skinOfAge(SKIN_HOLD)).toBe(1);
    expect(skinOfAge((SKIN_HOLD + SKIN_LIFE) / 2)).toBeCloseTo(0.5);
    expect(skinOfAge(SKIN_LIFE)).toBe(0);
    expect(skinOfAge(Infinity)).toBe(0);
  });

  it("teto: nasce na escala da separação, sai parado e chega ao fundo em SKIN_ATTACK s", () => {
    const base = 1.12;
    expect(skinCeiling(base, 0)).toBe(base);
    // velocidade quase zero no primeiro quadro (nem salto nem tranco)
    expect(base - skinCeiling(base, FRAME)).toBeLessThan(0.001);
    // fundo = repouso menos a inflação da separação
    const floor = 1 - (base - 1);
    expect(Math.abs(skinCeiling(base, SKIN_ATTACK) - floor)).toBeLessThan(0.025 * (base - floor));
    let prev = base;
    for (let a = 0; a <= SKIN_ATTACK * 2; a += FRAME) {
      const v = skinCeiling(base, a);
      expect(v).toBeLessThanOrEqual(prev + 1e-12);
      prev = v;
    }
    // parado (escala 1 na separação): o teto é o repouso, nada muda
    for (const a of [0, 0.3, 1, 5]) expect(skinCeiling(1, a)).toBe(1);
  });

  it("com pele a mancha nunca passa do grave, não salta e não reinfla quando o grave volta", () => {
    const st = createRisoSkin();
    ageRisoSkin(st, 1.1, FRAME);
    expect(st.scale[0]).toBe(1.1);
    st.base[0] = st.cap[0] = st.scale[0];
    st.age[0] = 0;
    let prev = st.scale[0];
    let maxStep = 0;
    // o grave cai e volta ao alto enquanto a pele vale
    for (let t = 0; t < SKIN_HOLD; t += FRAME) {
      const g = t < 0.5 ? 1.1 - 0.16 * t : t < 1 ? 1.02 : 1.15;
      ageRisoSkin(st, g, FRAME);
      expect(st.scale[0]).toBeLessThanOrEqual(g + 1e-12);
      maxStep = Math.max(maxStep, Math.abs(st.scale[0] - prev));
      prev = st.scale[0];
      if (t > 1) expect(st.scale[0]).toBeLessThanOrEqual(1.02 + 1e-12);
    }
    expect(maxStep).toBeLessThan(0.01);
    // e solta devagar até seguir o grave de novo
    for (let t = SKIN_HOLD; t < SKIN_LIFE + 0.1; t += FRAME) {
      ageRisoSkin(st, 1.15, FRAME);
      maxStep = Math.max(maxStep, Math.abs(st.scale[0] - prev));
      prev = st.scale[0];
    }
    expect(st.scale[0]).toBe(1.15);
    expect(maxStep).toBeLessThan(0.01);
    // as manchas sem pele seguiram o grave o tempo todo
    expect(st.scale[1]).toBe(1.15);
  });
});

describe("Riso: a pele nasce na separação", () => {
  it("a grade cabe no rascunho em paisagem e em retrato (o S24 usa o mesmo motor)", () => {
    const out = new Int32Array(RISO_N);
    for (const asp of [0.46, 1, 16 / 9, 3]) {
      const st = createRisoSkin();
      labelPieces(st, risoBalls(1.3, asp, 1, new Float32Array(15)), asp, out);
      for (let i = 0; i < RISO_N; i++) expect(out[i], `aspecto ${asp}, mancha ${i}`).toBeGreaterThan(0);
    }
  });

  // Duas manchas grandes que se afastam; as outras três longe, num canto.
  const scene = (gap: number) => {
    const b = new Float32Array(15);
    const put = (i: number, x: number, y: number, r: number) => b.set([x, y, r], 3 * i);
    put(0, -gap / 2, 0, 0.17);
    put(1, gap / 2, 0, 0.17);
    put(2, 0.75, 0.4, 0.05);
    put(3, -0.75, 0.4, 0.05);
    put(4, 0.75, -0.4, 0.05);
    return b;
  };

  it("juntas não há pele; ao se separarem, as duas pontas do par ganham pele na escala de agora", () => {
    const st = createRisoSkin();
    for (let t = 0; t < 0.5; t += SKIN_STEP_S) {
      ageRisoSkin(st, 1.1, SKIN_STEP_S);
      findRisoSplits(st, scene(0.3), 16 / 9);
    }
    expect(st.comp[0]).toBe(st.comp[1]);
    for (let i = 0; i < RISO_N; i++) expect(st.age[i]).toBe(Infinity);
    ageRisoSkin(st, 1.1, SKIN_STEP_S);
    findRisoSplits(st, scene(0.6), 16 / 9);
    expect(st.comp[0]).not.toBe(st.comp[1]);
    expect(st.age[0]).toBe(0);
    expect(st.age[1]).toBe(0);
    expect(st.base[0]).toBe(1.1);
    // as que nunca estiveram com elas não ganham pele
    expect(st.age[2]).toBe(Infinity);
    // a escala segue contínua no quadro seguinte
    ageRisoSkin(st, 1.1, FRAME);
    expect(Math.abs(st.scale[0] - 1.1)).toBeLessThan(0.001);
    // e a pele some sozinha
    for (let t = 0; t < SKIN_LIFE; t += SKIN_STEP_S) ageRisoSkin(st, 1.1, SKIN_STEP_S);
    expect(st.scale[0]).toBe(1.1);
  });
});

/* ---------- replay do sinal real ---------- */

/** Ajustes do Tweaks do CEO lidos no app em 30/10/2026. */
const CEO_3010: GlCfg = {
  bassGain: 0.35, midGain: 0.05, trebleGain: 0.1, smoothing: 1, speed: 0.15, beatMode: "pulse", beatDepth: 0.7,
};
const ASP = 16 / 9;
const MW = 80, MH = 45;
const mInk = new Uint8Array(MW * MH), mLab = new Int32Array(MW * MH), mStack = new Int32Array(MW * MH);

/** Pedaços visíveis numa grade própria (tinta = campo > 1) e a área de
    tinta. Independe da grade que a cena usa. */
function countPieces(balls: Float32Array): { n: number; area: number } {
  mLab.fill(0);
  let area = 0;
  for (let j = 0; j < MH; j++)
    for (let i = 0; i < MW; i++) {
      const v = risoField(balls, ((i + 0.5) / MW - 0.5) * ASP * RISO_ZOOM, ((j + 0.5) / MH - 0.5) * RISO_ZOOM) > 1 ? 1 : 0;
      mInk[j * MW + i] = v;
      area += v;
    }
  let n = 0;
  for (let c0 = 0; c0 < MW * MH; c0++) {
    if (!mInk[c0] || mLab[c0]) continue;
    mLab[c0] = ++n;
    let sp = 0;
    mStack[sp++] = c0;
    while (sp) {
      const c = mStack[--sp];
      const ci = c % MW;
      for (let d = 0; d < 4; d++) {
        const q = d === 0 ? (ci + 1 < MW ? c + 1 : -1) : d === 1 ? (ci > 0 ? c - 1 : -1) : d === 2 ? c + MW : c - MW;
        if (q < 0 || q >= MW * MH || !mInk[q] || mLab[q]) continue;
        mLab[q] = n;
        mStack[sp++] = q;
      }
    }
  }
  return { n, area: area / (MW * MH) };
}

interface Run { oneBlob: number; splitsPerMin: number; quickRefuse: number; quickShare: number; maxJump: number }

/** Replay inteiro como a cena faz: o teto anda a cada evento, os pedaços
    se acham a ~20 quadros/s, a medição a ~5/s. `playing` = escala do
    grave como no app; parado = escala 1 (nada tocando, o relógio segue
    andando). `maxJump` = maior variação da área de tinta em 50 ms. */
function run(playing: boolean, withSkin: boolean): Run {
  const replay = decodeFixture(fx as unknown as FftFixture);
  const s = createGlSignal();
  const raw = { low: 0, mid: 0, high: 0 };
  const sk = createRisoSkin();
  const balls = new Float32Array(15);
  let secs = 0, stepAcc = 0, measAcc = 0, prevN = -1, prevA = -1, maxJump = 0, splits = 0, quick = 0, frames = 0, one = 0;
  const pending: number[] = [];
  for (let i = 0; i < replay.n; i++) {
    raw.low = replay.v[3 * i];
    raw.mid = replay.v[3 * i + 1];
    raw.high = replay.v[3 * i + 2];
    stepGlSignal(s, replay.dt[i], true, raw, CEO_3010);
    secs += replay.dt[i];
    const g = playing ? risoReaction(s).scale : 1;
    if (withSkin) ageRisoSkin(sk, g, replay.dt[i]);
    stepAcc += replay.dt[i];
    measAcc += replay.dt[i];
    if (stepAcc < SKIN_STEP_S) continue;
    risoBalls(s.clock * RISO_FLUXO, ASP, withSkin ? sk.scale : g, balls);
    if (withSkin) findRisoSplits(sk, balls, ASP);
    stepAcc = 0;
    const m = countPieces(balls);
    if (prevA >= 0) maxJump = Math.max(maxJump, Math.abs(m.area - prevA));
    prevA = m.area;
    if (measAcc < 0.2) continue;
    measAcc = 0;
    frames++;
    if (m.n <= 1) one++;
    if (prevN >= 0 && m.n > prevN) for (let k = 0; k < m.n - prevN; k++) { splits++; pending.push(secs); }
    if (prevN >= 0 && m.n < prevN)
      for (let k = 0; k < prevN - m.n; k++) {
        const t0 = pending.shift();
        if (t0 !== undefined && secs - t0 <= 2) quick++;
      }
    while (pending.length && secs - pending[0] > 2) pending.shift();
    prevN = m.n;
  }
  return {
    oneBlob: one / frames,
    splitsPerMin: (splits / secs) * 60,
    quickRefuse: (quick / secs) * 60,
    quickShare: quick / Math.max(1, splits),
    maxJump,
  };
}

describe("Riso: pele no sinal real (fft-real-2609, ajustes do CEO de 30/10)", () => {
  const T = 120_000;
  const before = { playing: run(true, false), still: run(false, false) };
  const after = { playing: run(true, true), still: run(false, true) };

  it("linha de base: tocando, um quarto das separações voltava a fundir em até 2 s", () => {
    expect(before.playing.quickShare).toBeGreaterThan(0.2);
    expect(before.still.quickRefuse).toBe(0);
  }, T);

  it("tocando: nada volta a fundir em até 2 s, e o tempo num blob só cai", () => {
    expect(after.playing.quickRefuse).toBe(0);
    expect(after.playing.oneBlob).toBeLessThan(before.playing.oneBlob - 0.015);
  }, T);

  it("sem salto de tamanho: a pele não cria variação de área maior que a do próprio grave", () => {
    expect(after.playing.maxJump).toBeLessThanOrEqual(before.playing.maxJump + 0.002);
    expect(after.still.maxJump).toBeLessThanOrEqual(before.still.maxJump + 0.002);
  }, T);

  it("parado: a cena é a mesma sem pele (o teto parte do repouso e fica nele)", () => {
    expect(after.still.oneBlob).toBe(before.still.oneBlob);
    expect(after.still.splitsPerMin).toBe(before.still.splitsPerMin);
    expect(after.still.quickRefuse).toBe(0);
  }, T);
});

/* Proporção em tela em pé (pedido do CEO, 18/12/2026). A cena media tudo
   pela ALTURA: no desktop (deitado) a maior mancha tem 54 % do lado menor;
   no S24 (411x891) a mesma conta dava 117 % da largura, e o fundo virava
   uma mancha só cobrindo a tela (captura do aparelho). A unidade passa a
   ser o lado MENOR: em pé, a composição é a de paisagem deitada. */
const S24 = 411 / 891;
const DESKTOP = 1857 / 1048;

describe("Riso: proporção deitada e em pé", () => {
  /** Fração da tela com tinta em repouso, média de 60 instantes do passeio,
      numa grade própria de células quadradas (48 no lado menor). */
  const cobertura = (asp: number) => {
    const b = new Float32Array(15);
    const ex = risoExtentX(asp) * RISO_ZOOM, ey = risoExtentY(asp) * RISO_ZOOM;
    const nx = Math.round(48 * risoExtentX(asp)), ny = Math.round(48 * risoExtentY(asp));
    let tinta = 0;
    for (let k = 0; k < 60; k++) {
      risoBalls(k * 1.7, asp, 1, b);
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++)
          if (risoField(b, ((i + 0.5) / nx - 0.5) * ex, ((j + 0.5) / ny - 0.5) * ey) > 1) tinta++;
    }
    return tinta / (60 * nx * ny);
  };

  it("em pé a tinta cobre a tela na medida do desktop, não a tela inteira", () => {
    // Desktop calibrado: cerca de metade da tela. No S24, antes de 18/12, a
    // mesma medida dava 0,94 (uma mancha só); o gl-bench contou 99 % dos
    // pixels acesos a 411x891.
    const d = cobertura(DESKTOP);
    expect(d).toBeGreaterThan(0.4);
    expect(d).toBeLessThan(0.65);
    const s = cobertura(S24);
    expect(s).toBeGreaterThan(0.3);
    expect(s).toBeLessThan(0.6);
  });

  /** Até onde os centros chegam, como fração da meia tela em cada eixo. */
  const alcance = (asp: number) => {
    const b = new Float32Array(15);
    let mx = 0, my = 0;
    for (let t = 0; t < 400; t += 0.05) {
      risoBalls(t, asp, 1, b);
      for (let i = 0; i < RISO_N; i++) {
        mx = Math.max(mx, Math.abs(b[3 * i]));
        my = Math.max(my, Math.abs(b[3 * i + 1]));
      }
    }
    return { x: mx / (risoExtentX(asp) / 2), y: my / (risoExtentY(asp) / 2) };
  };

  it("as manchas passeiam 80 % da meia tela no lado comprido e 52 % no curto", () => {
    const d = alcance(DESKTOP);
    expect(d.x).toBeCloseTo(0.8, 2);
    expect(d.y).toBeCloseTo(0.52, 2);
    const s = alcance(S24);
    expect(s.x).toBeCloseTo(0.52, 2);
    expect(s.y).toBeCloseTo(0.8, 2);
  });

  it("em pé, a grade acha os mesmos pedaços da paisagem deitada", () => {
    const deitada = 1 / S24;
    const pd = new Int32Array(RISO_N), pe = new Int32Array(RISO_N);
    let comMaisDeUm = 0;
    for (const t of [0.4, 1.3, 2.7, 5.1, 9.9, 14.2, 23.0, 31.7, 47.5, 60.2]) {
      const bd = risoBalls(t, deitada, 1, new Float32Array(15));
      // as mesmas manchas com x e y trocados, postas à mão
      const be = new Float32Array(15);
      for (let i = 0; i < RISO_N; i++) be.set([bd[3 * i + 1], bd[3 * i], bd[3 * i + 2]], 3 * i);
      // e é isso que a cena calcula em pé: a paisagem transposta, exata
      expect([...risoBalls(t, S24, 1, new Float32Array(15))], `t=${t}: manchas em pé`).toEqual([...be]);
      const nd = labelPieces(createRisoSkin(), bd, deitada, pd);
      const ne = labelPieces(createRisoSkin(), be, S24, pe);
      expect(ne, `t=${t}: número de pedaços`).toBe(nd);
      for (let i = 0; i < RISO_N; i++) {
        expect(pe[i], `t=${t}: mancha ${i} com tinta no centro`).toBeGreaterThan(0);
        for (let j = i + 1; j < RISO_N; j++)
          expect(pe[i] === pe[j], `t=${t}: manchas ${i} e ${j} juntas`).toBe(pd[i] === pd[j]);
      }
      if (nd > 1) comMaisDeUm++;
    }
    // senão o teste passaria com tudo fundido num pedaço só
    expect(comMaisDeUm).toBeGreaterThanOrEqual(3);
  });
});
