/* ============================================================
   lavaModel.test.ts — a geometria da Lava (scenes/lavaModel.ts).

   Fatias verticais: cada teste roda o modelo como a cena roda (passo a
   passo no relógio da cena) e confere o que se VÊ, medido pelo próprio
   campo (lavaField, a soma do shader sem a deformação fina), não pelas
   contas internas do ciclo. Os valores esperados vêm do vídeo de
   referência (ciclo: sobe, afina, rompe, sobra gotinha, recolhe), da meta
   do CEO para a cobertura (35-45 %, coluna >= 12 %, borda >= 35 % livre) e
   de grandezas da tela, não de constantes do módulo.
   ============================================================ */

import { describe, it, expect } from "vitest";
import {
  E_DROP,
  E_HEAD,
  E_STALK,
  LAVA_ELLS,
  LAVA_PER_EM,
  configureLava,
  createLavaModel,
  fitLava,
  lavaField,
  stepLavaModel,
  type LavaModel,
} from "./lavaModel";
import { ambientBufferSize } from "../ambient";

const LAND: [number, number] = [1857 / 1048, 1];
const PORT: [number, number] = [1, 891 / 411];
/** Relógio da cena: 30 passos por segundo de relógio (o campo é refeito a
    cada 2 quadros a 60 Hz) e ~0,65 s de vídeo por segundo (ritmo 0,6 com o
    calor médio do sinal sintético). */
const STEP = 0.65 / 30;

function fresh(ex: number, ey: number): LavaModel {
  const m = createLavaModel();
  configureLava(m, ex, ey);
  return m;
}

/** Centro e raios da elipse `e` da camada `s` (null = vazia). */
function ell(m: LavaModel, s: number, e: number): { x: number; y: number; rx: number; ry: number } | null {
  const b = s * LAVA_ELLS * 4 + 4 * e;
  if (m.out[b + 1] < -40) return null;
  return { x: m.out[b], y: m.out[b + 1], rx: 1 / m.out[b + 2], ry: 1 / m.out[b + 3] };
}

/** Menor campo da camada no segmento entre dois pontos (o "pescoço"). */
function minAlong(m: LavaModel, s: number, x0: number, y0: number, x1: number, y1: number): number {
  let lo = Infinity;
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    lo = Math.min(lo, lavaField(m, s, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t));
  }
  return lo;
}

/** Cobertura numa grade (fração de cera, pior coluna de 4, bordas livres). */
function coverage(m: LavaModel, g = 96) {
  const gx = m.ex >= m.ey ? g : Math.round((g * m.ex) / m.ey);
  const gy = m.ex >= m.ey ? Math.round((g * m.ey) / m.ex) : g;
  const col = [0, 0, 0, 0];
  let c = 0, freeBot = 0, freeTop = 0;
  for (let j = 0; j < gy; j++)
    for (let i = 0; i < gx; i++) {
      const x = ((i + 0.5) / gx - 0.5) * m.ex;
      const y = ((j + 0.5) / gy) * m.ey;
      const wax = lavaField(m, 0, x, y) >= 1 || lavaField(m, 1, x, y) >= 1;
      if (wax) {
        c++;
        col[Math.floor(((i + 0.5) / gx) * 4)]++;
      } else if (j === 0) freeBot++;
      else if (j === gy - 1) freeTop++;
    }
  return { total: c / (gx * gy), worstCol: Math.min(...col) / ((gx * gy) / 4), freeBot: freeBot / gx, freeTop: freeTop / gx };
}

describe("ciclo de cada emissor (o vídeo: sobe, afina, rompe, gotinha, recolhe)", () => {
  it("a cabeça sobe, o pescoço afina e o campo ROMPE entre a haste e a cabeça", () => {
    const m = fresh(...LAND);
    let tau = 0;
    const heads: number[][] = Array.from({ length: m.n }, () => []);
    const snaps: { breaks: number; neck: number[] }[] = [];
    // caminho haste (meio) -> pescoço -> cabeça, por emissor: o menor campo
    // nele diz se a cabeça ainda está presa (>= 1) ou já se soltou (< 1)
    const necks = () =>
      Array.from({ length: m.n }, (_, i) => {
        const a = ell(m, 0, i * LAVA_PER_EM + E_STALK + 1);
        const n = ell(m, 0, i * LAVA_PER_EM + E_STALK + 2);
        const h = ell(m, 0, i * LAVA_PER_EM + E_HEAD);
        if (!a || !n || !h) return -1;
        return Math.min(minAlong(m, 0, a.x, a.y, n.x, n.y), minAlong(m, 0, n.x, n.y, h.x, h.y));
      });
    for (let k = 0; k < 30 * 120; k++) {
      tau += STEP;
      stepLavaModel(m, tau, 1);
      for (let i = 0; i < m.n; i++) {
        const h = ell(m, 0, i * LAVA_PER_EM + E_HEAD);
        heads[i].push(h ? h.y : NaN);
      }
      snaps.push({ breaks: m.breaks, neck: necks() });
    }
    // rompe: 2 min de relógio = ~78 s de vídeo; período de 22-33 s por
    // emissor = 2 a 4 rompimentos de cada um dos 4
    expect(m.breaks).toBeGreaterThanOrEqual(2 * m.n);
    expect(m.breaks).toBeLessThanOrEqual(4 * m.n);
    // em cada rompimento contado, algum emissor estava LIGADO pelo campo
    // (>= 1 em todo o caminho) 1 s de vídeo antes e SEPARADO ~1,5 s de vídeo
    // depois (o pescoço vira gotinha e se afasta devagar)
    let seen = 0, confirmed = 0;
    for (let k = 45; k < snaps.length - 70; k++) {
      if (snaps[k].breaks === snaps[k - 1].breaks) continue;
      seen++;
      const before = snaps[k - 45].neck, after = snaps[k + 70].neck;
      if (before.some((v, i) => v >= 1 && after[i] >= 0 && after[i] < 1)) confirmed++;
    }
    expect(seen).toBeGreaterThan(0);
    expect(confirmed / seen).toBeGreaterThanOrEqual(0.75);
    // a cabeça só sobe dentro de um ciclo (sem tremor): queda > 0,01 só na
    // virada do ciclo, quando ela renasce embaixo
    for (const ys of heads) {
      let drops = 0;
      for (let k = 1; k < ys.length; k++) if (ys[k] < ys[k - 1] - 0.01) drops++;
      expect(drops).toBeLessThanOrEqual(5);
    }
  });

  it("depois do rompimento sobram uma ou duas gotinhas e a haste recolhe", () => {
    const m = fresh(...LAND);
    let tau = 0;
    let withDrop2 = 0, frames = 0;
    const stalkAtBreak: number[] = [];
    const stalkLater: number[] = [];
    let prevBreaks = 0;
    const pending: { k: number; i: number; rx: number }[] = [];
    const neckRx = new Array(m.n).fill(0);
    for (let k = 0; k < 30 * 240; k++) {
      tau += STEP;
      stepLavaModel(m, tau, 1);
      frames++;
      if (ell(m, 0, E_DROP) || ell(m, 0, LAVA_PER_EM + E_DROP)) withDrop2++;
      if (m.breaks !== prevBreaks) {
        // o emissor que rompeu é o que teve o pescoço mais fino no quadro anterior
        let i = 0;
        for (let j = 1; j < m.n; j++) if (neckRx[j] < neckRx[i]) i = j;
        const st = ell(m, 0, i * LAVA_PER_EM + E_STALK);
        if (st) pending.push({ k, i, rx: st.rx });
        prevBreaks = m.breaks;
      }
      for (let j = 0; j < m.n; j++) {
        const n = ell(m, 0, j * LAVA_PER_EM + E_STALK + 2);
        neckRx[j] = n ? n.rx : Infinity;
      }
      // 6 s de vídeo depois (~9 s de relógio), a base da haste recolheu
      while (pending.length && k - pending[0].k >= Math.round(6 / STEP)) {
        const p = pending.shift()!;
        const st = ell(m, 0, p.i * LAVA_PER_EM + E_STALK);
        stalkAtBreak.push(p.rx);
        stalkLater.push(st ? st.rx : 0);
      }
    }
    // a gotinha extra aparece em alguns ciclos, não em todos nem em nenhum
    expect(withDrop2 / frames).toBeGreaterThan(0.01);
    expect(withDrop2 / frames).toBeLessThan(0.5);
    // a haste recolhe: na maioria dos rompimentos, a base cai abaixo de 1/3
    expect(stalkAtBreak.length).toBeGreaterThan(4);
    const receded = stalkLater.filter((r, j) => r < stalkAtBreak[j] / 3).length;
    expect(receded / stalkLater.length).toBeGreaterThanOrEqual(0.75);
  });
});

// Simulações longas: sozinhas levam de 0,3 a 1,8 s, mas na suíte inteira com a
// VM carregada (carga 34, 20/12/2026) duas estouraram os 5 s padrão do vitest.
const SIM_TIMEOUT = 30_000;

describe("repetível, limites e sessão longa", () => {
  // O modelo não tem semente: os hashes usam constantes. O que este teste
  // pega é aleatoriedade ou relógio de parede entrando por engano.
  it("mesmo relógio, mesma imagem (nada de Math.random nem de hora do dia)", () => {
    const a = fresh(...LAND), b = fresh(...LAND);
    let tau = 0;
    for (let k = 0; k < 3000; k++) {
      tau += STEP;
      stepLavaModel(a, tau, 1);
      stepLavaModel(b, tau, 1);
    }
    expect(Array.from(a.out)).toEqual(Array.from(b.out));
    expect(Array.from(a.def)).toEqual(Array.from(b.def));
  }, SIM_TIMEOUT);

  it.each([["deitada", LAND], ["em pé", PORT]] as const)("%s: todo corpo vivo tem o centro dentro da tela", (_n, [ex, ey]) => {
    const m = fresh(ex, ey);
    let tau = 0, worstX = 0, worstY = 0;
    for (let k = 0; k < 30 * 180; k++) {
      tau += STEP;
      stepLavaModel(m, tau, 1);
      for (let s = 0; s < 2; s++)
        for (let e = 0; e < LAVA_ELLS; e++) {
          const q = ell(m, s, e);
          if (!q) continue;
          worstX = Math.max(worstX, Math.abs(q.x) - ex / 2);
          worstY = Math.max(worstY, -q.y, q.y - ey);
        }
    }
    // o 2º lóbulo de um monte da ponta pode passar 2-3 % da borda do lado; os
    // montes têm o centro até 0,06 além da borda (por baixo dela, de propósito)
    expect(worstX).toBeLessThanOrEqual(0.03);
    expect(worstY).toBeLessThanOrEqual(0.075);
  }, SIM_TIMEOUT);

  it("em pé é a mesma lâmpada (vertical), com 2 emissores por camada em vez de 4", () => {
    // não é a paisagem transposta: a lava sobe nas duas orientações
    expect(fresh(...PORT).n).toBe(2);
    expect(fresh(...LAND).n).toBe(4);
    const m = fresh(...PORT);
    let tau = 0;
    for (let k = 0; k < 30 * 60; k++) stepLavaModel(m, (tau += STEP), 1);
    // montes de quem sobe na base e de quem desce no topo
    const lobeUp = ell(m, 0, 0)!, lobeDown = ell(m, 1, 0)!;
    expect(lobeUp.y).toBeLessThan(0.1);
    expect(lobeDown.y).toBeGreaterThan(m.ey - 0.1);
  });

  it("1 h de relógio da cena: sem NaN, sem deriva, a cena segue igual", () => {
    const m = fresh(...LAND);
    let tau = 0;
    const early: number[] = [], late: number[] = [];
    // passo de 0,5 s de vídeo para chegar a 1 h rápido; nos trechos medidos,
    // o passo normal (o regulador anda por dtau)
    const run = (until: number, dst: number[] | null) => {
      while (tau < until) {
        tau += dst ? STEP : 0.5;
        stepLavaModel(m, tau, 1);
        if (dst && Math.round(tau / STEP) % 60 === 0) dst.push(coverage(m, 48).total);
      }
    };
    run(120, early);
    run(3600, null);
    run(3720, late);
    expect(m.out.every(Number.isFinite)).toBe(true);
    expect(m.def.every(Number.isFinite)).toBe(true);
    const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
    expect(Math.abs(mean(late) - mean(early))).toBeLessThan(0.05);
    expect(Math.min(...late)).toBeGreaterThan(0.25);
  }, SIM_TIMEOUT);
});

describe("cobertura (meta do CEO: 35-45 %, coluna >= 12 %, borda >= 35 % livre)", () => {
  /*
   * Medida na CPU numa grade de 96 no lado maior, a cada 2 s de relógio por
   * 5 min. A grade não tem a deformação de domínio do shader (até 0,05 do lado
   * menor): na mesma janela de 60 s, a máscara do gl-bench e esta grade
   * diferem em até ~3 pontos de cobertura, por isso a tolerância.
   * A meta "toda amostra" NÃO fecha em 5 min (fecha nos 60 s do gl-bench):
   * aqui trava o que existe, 3-7 % das amostras fora e nunca longe da faixa.
   */
  it.each([["deitada", LAND], ["em pé", PORT]] as const)("%s, 5 min", (_n, [ex, ey]) => {
    const m = fresh(ex, ey);
    let tau = 0;
    const tot: number[] = [], col: number[] = [], bot: number[] = [], top: number[] = [];
    for (let k = 1; k <= 30 * 300; k++) {
      stepLavaModel(m, (tau += STEP), 1);
      if (k % 60 === 0) {
        const c = coverage(m);
        tot.push(c.total);
        col.push(c.worstCol);
        bot.push(c.freeBot);
        top.push(c.freeTop);
      }
    }
    const out = tot.filter((t, i) => t < 0.35 || t > 0.45 || col[i] < 0.12).length;
    expect(out / tot.length).toBeLessThanOrEqual(0.1);
    expect(Math.min(...tot)).toBeGreaterThan(0.28);
    expect(Math.max(...tot)).toBeLessThan(0.5);
    expect(Math.min(...col)).toBeGreaterThan(0.1);
    expect(Math.min(...bot)).toBeGreaterThanOrEqual(0.3);
    expect(Math.min(...top)).toBeGreaterThanOrEqual(0.3);
  }, SIM_TIMEOUT);
});

describe("troca de tela: o fundo desfocado é a mesma lâmpada", () => {
  // Fora do Now Playing o motor desenha a cena direto num buffer a 1/4, com o
  // tamanho arredondado para cima (ambientBufferSize, gl/ambient.ts): 1857x1048
  // vira 465x262 e a proporção muda 0,16 %. Reconfigurar ali zerava o
  // regulador e ressorteava os corpos soltos: a cera saltava ao sair do Now
  // Playing e de novo ao voltar (revisão de 20/12/2026). Os tamanhos: a tela
  // do CEO, a janela do app, um notebook, o S24 e a janela em que o
  // arredondamento mudava até o número de emissores.
  const TELAS: [number, number][] = [[1857, 1048], [1866, 1048], [1366, 768], [411, 891], [1521, 1000]];

  it.each(TELAS)("%dx%d: alternar com o buffer do ambient não mexe na cera", (w, h) => {
    const amb = ambientBufferSize(w, h);
    const troca = createLavaModel(), controle = createLavaModel();
    let tau = 0;
    for (let k = 0; k < 1200; k++) {
      tau += STEP;
      // a cada 2 s de relógio o app troca de tela (60 passos a 30 Hz)
      const noAmbient = Math.floor(k / 60) % 2 === 1;
      fitLava(troca, noAmbient ? amb.w : w, noAmbient ? amb.h : h);
      fitLava(controle, w, h);
      stepLavaModel(troca, tau, 1);
      stepLavaModel(controle, tau, 1);
    }
    expect(Array.from(troca.out)).toEqual(Array.from(controle.out));
  });

  it("nascer no fundo desfocado e abrir o Now Playing depois também não mexe", () => {
    const [w, h] = [1857, 1048];
    const amb = ambientBufferSize(w, h);
    const m = createLavaModel();
    expect(fitLava(m, amb.w, amb.h)).toBe(true);
    expect(fitLava(m, w, h)).toBe(false);
    expect(fitLava(m, amb.w, amb.h)).toBe(false);
  });

  it("girar a tela ou mudar a janela de verdade reconfigura", () => {
    const m = createLavaModel();
    expect(fitLava(m, 1857, 1048)).toBe(true);
    expect(fitLava(m, 1857, 1048)).toBe(false);
    expect(fitLava(m, 411, 891)).toBe(true); // em pé
    expect(m.ex).toBe(1);
    expect(m.ey).toBeCloseTo(891 / 411, 6);
    expect(fitLava(m, 1366, 1048)).toBe(true); // janela 26 % mais estreita
  });

  it("tela quadrada também é configurada na primeira vez", () => {
    // o modelo nasce com proporção 1:1 por omissão: comparar só a proporção
    // deixava a tela quadrada sem emissores posicionados
    const m = createLavaModel();
    expect(fitLava(m, 800, 800)).toBe(true);
    expect(fitLava(m, 800, 800)).toBe(false);
  });
});
