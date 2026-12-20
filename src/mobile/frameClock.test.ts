/* ============================================================
   frameClock.test.ts — o relógio de quadros do celular.

   A tela do S24 roda a 120 Hz e o WebView entrega um rAF por
   vsync. Medido no aparelho (20/12/2026): qualquer coisa que peça
   quadro a cada vsync custa ~1,7 núcleo e ~40 % da placa de vídeo,
   seja o fundo, seja o medidor de 4 barras. O relógio entrega no
   máximo `fps` quadros por segundo e para de pedir rAF quando
   ninguém espera quadro.
   ============================================================ */

import { describe, expect, it } from "vitest";
import { createFrameClock } from "./frameClock";

/** rAF de mentira: um vsync a cada `periodMs`, disparado à mão. */
function fakeVsync(periodMs: number) {
  let now = 0;
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  return {
    raf: (cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    caf: (id: number) => {
      queue.delete(id);
    },
    /** Avança `n` vsyncs; devolve quantos rAF o relógio tinha pedido ao todo. */
    tick(n = 1) {
      for (let i = 0; i < n; i++) {
        now += periodMs;
        const run = [...queue.values()];
        queue.clear();
        for (const cb of run) cb(now);
      }
    },
    pending: () => queue.size,
  };
}

/** Quem redesenha a cada quadro, como o laço do fundo. */
function loop(clock: ReturnType<typeof createFrameClock>) {
  let frames = 0;
  let id = 0;
  const frame = () => {
    frames++;
    id = clock.request(frame);
  };
  id = clock.request(frame);
  return { frames: () => frames, stop: () => clock.cancel(id) };
}

const HZ120 = 1000 / 120;
const HZ60 = 1000 / 60;

describe("createFrameClock", () => {
  it("numa tela de 120 Hz com teto de 60, entrega um quadro a cada dois vsyncs", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(120); // 1 segundo de tela
    expect(l.frames()).toBe(60);
  });

  it("com teto de 30, um quadro a cada quatro vsyncs", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 30, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(120);
    expect(l.frames()).toBe(30);
  });

  it("numa tela de 60 Hz o teto de 60 não tira quadro nenhum", () => {
    const v = fakeVsync(HZ60);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(60);
    expect(l.frames()).toBe(60);
  });

  it("dois consumidores andam no MESMO quadro (o medidor não cria quadro extra)", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    const at: number[][] = [[], []];
    const mk = (i: number) => {
      const f = (t: number) => {
        at[i].push(t);
        clock.request(f);
      };
      return f;
    };
    clock.request(mk(0));
    v.tick(1); // o segundo consumidor entra fora de fase
    clock.request(mk(1));
    v.tick(40);
    // Depois do primeiro encontro, os dois recebem exatamente os mesmos instantes.
    const shared = at[1].filter((t) => at[0].includes(t));
    expect(shared.length).toBe(at[1].length);
    expect(at[1].length).toBeGreaterThan(15);
  });

  it("sem ninguém esperando quadro, não deixa rAF pendurado", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(10);
    expect(v.pending()).toBe(1);
    l.stop();
    expect(v.pending()).toBe(0);
    v.tick(10);
    expect(v.pending()).toBe(0);
  });

  it("pedido único é atendido uma vez só", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    let n = 0;
    clock.request(() => n++);
    v.tick(10);
    expect(n).toBe(1);
    expect(v.pending()).toBe(0);
  });

  it("cancelar um pedido não derruba o do vizinho", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    let a = 0;
    let b = 0;
    const ida = clock.request(() => a++);
    clock.request(() => b++);
    clock.cancel(ida);
    v.tick(4);
    expect(a).toBe(0);
    expect(b).toBe(1);
  });

  it("o teto é lido a cada quadro: mudar de 60 para 30 vale na hora", () => {
    const v = fakeVsync(HZ120);
    let fps = 60;
    const clock = createFrameClock({ fps: () => fps, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(120);
    const antes = l.frames();
    fps = 30;
    v.tick(120);
    expect(antes).toBe(60);
    expect(l.frames() - antes).toBe(30);
  });

  it("teto inválido (0, NaN) não trava o relógio: segue a tela", () => {
    const v = fakeVsync(HZ120);
    const clock = createFrameClock({ fps: () => 0, raf: v.raf, caf: v.caf });
    const l = loop(clock);
    v.tick(12);
    expect(l.frames()).toBe(12);
  });
  it("um consumidor que estoura não leva o vizinho junto", () => {
    // Fundo e medidor andam no mesmo quadro: com o rAF do navegador cada
    // callback é isolado, e aqui tem de ser igual. O erro não some: é
    // relançado fora do quadro.
    const v = fakeVsync(HZ60);
    const thrown: unknown[] = [];
    const clock = createFrameClock({
      fps: () => 60,
      raf: v.raf,
      caf: v.caf,
      report: (e) => thrown.push(e),
    });
    const boom = new Error("cena quebrou");
    let vizinho = 0;
    clock.request(() => {
      throw boom;
    });
    const loop = () => {
      vizinho++;
      clock.request(loop);
    };
    clock.request(loop);
    v.tick(3);
    expect(vizinho).toBe(3);
    expect(thrown).toEqual([boom]);
  });

  it("cancelar durante o quadro tira o callback que ainda não rodou", () => {
    // Um consumidor desmonta o outro no meio do quadro (o cleanup chama
    // cancel): o desmontado não pode rodar nem se rearmar.
    const v = fakeVsync(HZ60);
    const clock = createFrameClock({ fps: () => 60, raf: v.raf, caf: v.caf });
    let rodouDesmontado = 0;
    let idB = 0;
    clock.request(() => clock.cancel(idB));
    idB = clock.request(() => {
      rodouDesmontado++;
    });
    v.tick(2);
    expect(rodouDesmontado).toBe(0);
    expect(v.pending()).toBe(0);
  });
});
