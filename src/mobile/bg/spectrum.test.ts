/* ============================================================
   spectrum.test.ts — o laço do fundo 2D do celular.

   Bateria (20/12/2026): na tela de 120 Hz do S24, um quadro por
   vsync custa ~1,7 núcleo. O 2D pede quadro ao relógio do celular
   (frameClock.ts), como o WebGL, e nunca ao rAF cru.
   ============================================================ */

import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queue: [] as Array<(t: number) => void>,
  cancelled: [] as number[],
  lastId: 0,
}));

vi.mock("../frameClock", () => ({
  frames: {
    request: (cb: (t: number) => void) => {
      h.queue.push(cb);
      return ++h.lastId;
    },
    cancel: (id: number) => {
      h.cancelled.push(id);
    },
  },
}));

import { mountSpectrum } from "./spectrum";

/** Contexto 2D que aceita qualquer chamada e conta os clearRect (um por quadro). */
function fakeCanvas() {
  let clears = 0;
  const ctx = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "clearRect") return () => void clears++;
        if (prop === "createLinearGradient" || prop === "createRadialGradient") return () => ({ addColorStop() {} });
        if (prop === "measureText") return () => ({ width: 0 });
        return () => {};
      },
      set: () => true,
    },
  );
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  canvas.getContext = (() => ctx) as unknown as HTMLCanvasElement["getContext"];
  canvas.getBoundingClientRect = () => ({ width: 411, height: 891 }) as DOMRect;
  return { canvas, clears: () => clears };
}

afterEach(() => {
  document.querySelectorAll("canvas").forEach((c) => c.remove());
  h.queue.length = 0;
  h.cancelled.length = 0;
  h.lastId = 0;
  vi.restoreAllMocks();
});

describe("mountSpectrum: quem agenda o quadro", () => {
  it("desenha um quadro por chamada do relógio do celular e não toca no rAF cru", () => {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    const rawRaf = vi.spyOn(globalThis, "requestAnimationFrame");
    const { canvas, clears } = fakeCanvas();
    const stop = mountSpectrum(canvas);
    expect(clears()).toBe(0);
    h.queue.shift()!(16);
    expect(clears()).toBe(1);
    h.queue.shift()!(33);
    expect(clears()).toBe(2);
    expect(h.queue).toHaveLength(1);
    expect(rawRaf).not.toHaveBeenCalled();
    stop();
    expect(h.cancelled).toEqual([h.lastId]);
  });
});
