/* Desenho do perfil no seek: barras em pixels inteiros, centradas (leva de
   acabamento de 08/12/2026). */
import { describe, it, expect } from "vitest";
import { waveLayout } from "./waveMask";

const profile = Array.from({ length: 400 }, (_, i) => (i * 37) % 256);

describe("waveLayout", () => {
  for (const dpr of [1, 1.15, 1.5, 2]) {
    it(`barras em pixels inteiros e centradas na altura (dpr ${dpr})`, () => {
      const l = waveLayout(profile, 413, 14, dpr)!;
      expect(l.h).toBe(Math.round(14 * dpr));
      for (const [x, y, w, h] of l.rects) {
        expect(Number.isInteger(x)).toBe(true);
        expect(Number.isInteger(y)).toBe(true);
        expect(Number.isInteger(w)).toBe(true);
        expect(y * 2 + h).toBe(l.h);
        expect(x + w).toBeLessThanOrEqual(l.w);
      }
    });
  }

  it("o bloco de barras fica centrado na largura (sobra igual nas duas pontas, até 1 px)", () => {
    const l = waveLayout(profile, 401, 14, 1.15)!;
    const first = l.rects[0];
    const last = l.rects[l.rects.length - 1];
    const left = first[0];
    const right = l.w - (last[0] + last[2]);
    expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
  });

  it("largura ou altura zero não desenha", () => {
    expect(waveLayout(profile, 0, 14)).toBeNull();
    expect(waveLayout(profile, 300, 0)).toBeNull();
  });
});
