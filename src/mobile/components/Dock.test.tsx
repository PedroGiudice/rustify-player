/* ============================================================
   Dock.test.tsx — tabbar (mobile-4).

   Tocar a aba JÁ ativa, na raiz dela, não fazia nada (navigate()
   retorna quando o hash já é o alvo). O esperado é subir a lista
   ao topo. Numa sub-rota a aba continua levando de volta à raiz.
   ============================================================ */

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";

const nav = vi.hoisted(() => ({
  base: { path: "/library", param: null as string | null },
  navigate: vi.fn(),
  openNowPlaying: vi.fn(),
  playing: null as null | Record<string, unknown>,
  isPlaying: false,
  shuffleAll: vi.fn(),
  playTrackFrom: vi.fn(),
  recents: [] as Array<Record<string, unknown>>,
}));

vi.mock("../nav", () => ({
  activeTab: () => (nav.base.path === "/folder" ? "/library" : nav.base.path),
  baseRoute: () => nav.base,
  navigate: nav.navigate,
  openNowPlaying: nav.openNowPlaying,
}));

vi.mock("../ipc", () => ({ assetSrc: () => null }));

vi.mock("../store", () => ({
  current: () => nav.playing,
  next: vi.fn(),
  pb: {
    positionMs: 0,
    durationMs: 0,
    get isPlaying() {
      return nav.isPlaying;
    },
  },
  previous: vi.fn(),
  queueContextId: () => null,
  queueOrigin: () => "manual",
  toggle: vi.fn(),
  recents: () => nav.recents,
  tracks: () => [{ id: "9" }],
  shuffleAll: nav.shuffleAll,
  playTrackFrom: nav.playTrackFrom,
}));

/* O medidor anda no relógio de quadros do celular (frameClock.ts): aqui
   ele é uma fila à mão, e `runFrames` faz o papel da tela. */
const clock = vi.hoisted(() => ({
  queue: new Map<number, (t: number) => void>(),
  lastId: 0,
  now: 0,
}));

vi.mock("../frameClock", () => ({
  frames: {
    request: (cb: (t: number) => void) => {
      clock.queue.set(++clock.lastId, cb);
      return clock.lastId;
    },
    cancel: (id: number) => {
      clock.queue.delete(id);
    },
  },
}));

/** Entrega até `n` quadros de `stepMs`; para antes se ninguém pedir o próximo. */
function runFrames(n: number, stepMs = 1000 / 60): number {
  let ran = 0;
  for (let i = 0; i < n && clock.queue.size > 0; i++) {
    clock.now += stepMs;
    const run = [...clock.queue.values()];
    clock.queue.clear();
    for (const cb of run) cb(clock.now);
    ran++;
  }
  return ran;
}

import { Dock, stepVu } from "./Dock";
import { pushFft } from "../bg/spectrum";

function mountView(scrollTop: number) {
  const view = document.createElement("div");
  view.className = "view";
  document.body.appendChild(view);
  view.scrollTop = scrollTop;
  return view;
}

afterEach(() => {
  cleanup();
  document.querySelectorAll(".view").forEach((v) => v.remove());
  nav.base = { path: "/library", param: null };
  nav.playing = null;
  nav.isPlaying = false;
  clock.queue.clear();
  vi.clearAllMocks();
});

describe("tabbar", () => {
  it("tocar a aba ativa na raiz sobe a lista ao topo, sem empilhar histórico", () => {
    const view = mountView(900);
    const r = render(() => <Dock />);
    fireEvent.click(r.getByRole("button", { name: "Biblioteca" }));
    expect(view.scrollTop).toBe(0);
    expect(nav.navigate).not.toHaveBeenCalled();
  });

  it("numa sub-rota, a aba leva de volta à raiz dela", () => {
    nav.base = { path: "/folder", param: "Rap" };
    const r = render(() => <Dock />);
    fireEvent.click(r.getByRole("button", { name: "Biblioteca" }));
    expect(nav.navigate).toHaveBeenCalledWith("/library");
  });

  it("outra aba navega normalmente", () => {
    const r = render(() => <Dock />);
    fireEvent.click(r.getByRole("button", { name: "Início" }));
    expect(nav.navigate).toHaveBeenCalledWith("/home");
  });
});

describe("acessibilidade (mobile-20)", () => {
  it("a navegação tem nome e só a aba ativa é aria-current=page", () => {
    const r = render(() => <Dock />);
    expect(r.getByRole("navigation", { name: "Navegação principal" })).toBeTruthy();
    expect(r.getByRole("button", { name: "Biblioteca" }).getAttribute("aria-current")).toBe("page");
    expect(r.getByRole("button", { name: "Início" }).hasAttribute("aria-current")).toBe(false);
  });

  it("o mini player abre o Now Playing pelo teclado e pelo leitor de tela", () => {
    nav.playing = {
      id: "1",
      title: "Faixa",
      artist_name: "Fulano",
      album_cover_path: null,
    };
    const r = render(() => <Dock />);
    const open = r.getByRole("button", { name: "Abrir a tela da faixa tocando: Faixa" });
    fireEvent.keyDown(open, { key: "Enter" });
    expect(nav.openNowPlaying).toHaveBeenCalledTimes(1);
    // Ativação do TalkBack chega como click sem gesto de ponteiro antes.
    fireEvent.click(open);
    expect(nav.openNowPlaying).toHaveBeenCalledTimes(2);
  });

  it("o click que segue um gesto de toque não abre o NP de novo", () => {
    nav.playing = { id: "1", title: "Faixa", artist_name: "Fulano", album_cover_path: null };
    const r = render(() => <Dock />);
    const open = r.getByRole("button", { name: "Abrir a tela da faixa tocando: Faixa" });
    fireEvent.pointerDown(open, { clientX: 10, clientY: 10 });
    fireEvent.pointerUp(open, { clientX: 10, clientY: 10 });
    fireEvent.click(open);
    expect(nav.openNowPlaying).toHaveBeenCalledTimes(1);
  });
});

describe("VU do mini (A56)", () => {
  const playing = { id: "1", title: "Faixa", artist_name: "Fulano", album_cover_path: null };
  const bars = (r: ReturnType<typeof render>) =>
    [...r.container.querySelectorAll<HTMLElement>(".vu i")].map((i) => i.style.transform);
  const heights = (r: ReturnType<typeof render>) =>
    bars(r).map((v) => parseFloat(/scaleY\(([\d.]+)\)/.exec(v)![1]));

  it("tocando, as barras seguem o FFT (grave alto, agudo baixo)", () => {
    nav.playing = playing;
    nav.isPlaying = true;
    const r = render(() => <Dock />);
    pushFft(0.9, 0.3, 0.05);
    runFrames(60);
    const t = bars(r);
    expect(t).toHaveLength(4);
    const sy = heights(r);
    expect(sy[0]).toBeGreaterThan(sy[3]);
    // o mesmo quadro duas vezes dá a mesma altura: medição, não sorteio
    pushFft(0.9, 0.3, 0.05);
    runFrames(60);
    expect(bars(r)).toEqual(t);
  });

  it("pausado, o FFT não mexe nas barras", () => {
    nav.playing = playing;
    nav.isPlaying = false;
    const r = render(() => <Dock />);
    runFrames(60);
    const rest = bars(r);
    pushFft(0.9, 0.9, 0.9);
    runFrames(60);
    expect(bars(r)).toEqual(rest);
  });

  /* Bateria (20/12/2026): o medidor escrevia o estilo a cada quadro de FFT
     (25/s) com uma transição CSS de 120 ms. A transição nunca terminava e o
     compositor redesenhava a tela a 120 Hz: ~175 mA só por quatro barras de
     2 px. Agora o FFT só guarda o alvo; quem desenha é o quadro do relógio. */
  it("o FFT não escreve estilo fora do quadro: as barras andam no relógio do celular", () => {
    nav.playing = playing;
    nav.isPlaying = true;
    const r = render(() => <Dock />);
    runFrames(60);
    const antes = bars(r);
    pushFft(0.9, 0.3, 0.05);
    expect(bars(r)).toEqual(antes);
    runFrames(1);
    expect(bars(r)).not.toEqual(antes);
  });

  it("a barra sobe aos poucos, sem depender de transição CSS", () => {
    nav.playing = playing;
    nav.isPlaying = true;
    const r = render(() => <Dock />);
    runFrames(60);
    const repouso = heights(r)[0];
    pushFft(1, 1, 1);
    runFrames(1);
    const umQuadro = heights(r)[0];
    runFrames(60);
    const final = heights(r)[0];
    expect(umQuadro).toBeGreaterThan(repouso);
    expect(umQuadro).toBeLessThan(final);
    expect(final).toBe(1);
  });

  it("barra parada não pede quadro: pausado e em repouso, a fila fica vazia", () => {
    nav.playing = playing;
    nav.isPlaying = false;
    render(() => <Dock />);
    runFrames(120);
    expect(clock.queue.size).toBe(0);
  });

  it("tocando com o nível parado, o medidor chega ao alvo e também para de pedir quadro", () => {
    nav.playing = playing;
    nav.isPlaying = true;
    render(() => <Dock />);
    pushFft(0.5, 0.5, 0.5);
    const ran = runFrames(600);
    expect(ran).toBeLessThan(60); // chega em menos de 1 s
    expect(clock.queue.size).toBe(0);
  });
});

describe("stepVu: um passo das barras em direção ao alvo", () => {
  it("anda uma fração do caminho por quadro e avisa que ainda falta", () => {
    const cur = [0.2];
    const moving = stepVu(cur, [1], 1000 / 60, false);
    expect(moving).toBe(true);
    expect(cur[0]).toBeGreaterThan(0.2);
    expect(cur[0]).toBeLessThan(1);
  });

  it("em 120 ms cobre quase todo o caminho (o papel da transição antiga)", () => {
    const cur = [0];
    for (let t = 0; t < 120; t += 1000 / 60) stepVu(cur, [1], 1000 / 60, false);
    expect(cur[0]).toBeGreaterThan(0.9);
  });

  it("o mesmo tempo em passos de 30 ou de 60 quadros por segundo chega ao mesmo lugar", () => {
    const a = [0];
    const b = [0];
    for (let i = 0; i < 6; i++) stepVu(a, [1], 1000 / 60, false);
    for (let i = 0; i < 3; i++) stepVu(b, [1], 1000 / 30, false);
    expect(a[0]).toBeCloseTo(b[0], 6);
  });

  it("com reduzir movimento, salta direto para o alvo", () => {
    const cur = [0.2, 0.9];
    expect(stepVu(cur, [1, 0.3], 16, true)).toBe(false);
    expect(cur).toEqual([1, 0.3]);
  });

  it("no alvo, não se mexe e diz que parou", () => {
    const cur = [0.5];
    expect(stepVu(cur, [0.5], 16, false)).toBe(false);
    expect(cur[0]).toBe(0.5);
  });
});

describe("gestos do mini (A58)", () => {
  const playing = { id: "1", title: "Faixa", artist_name: "Fulano", album_cover_path: null };

  it("arrastar para cima abre o Now Playing", () => {
    nav.playing = playing;
    const r = render(() => <Dock />);
    const mini = r.container.querySelector(".mini")!;
    fireEvent.pointerDown(mini, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(mini, { clientX: 100, clientY: 30 });
    expect(nav.openNowPlaying).toHaveBeenCalledTimes(1);
  });

  it("pointercancel no meio zera o gesto: o pointerup que sobrar não abre", () => {
    nav.playing = playing;
    const r = render(() => <Dock />);
    const mini = r.container.querySelector(".mini")!;
    fireEvent.pointerDown(mini, { clientX: 100, clientY: 100 });
    fireEvent.pointerCancel(mini, { clientX: 100, clientY: 60 });
    fireEvent.pointerUp(mini, { clientX: 100, clientY: 30 });
    expect(nav.openNowPlaying).not.toHaveBeenCalled();
  });
});

describe("mini vazio (A64)", () => {
  it("sem faixa, oferece continuar a última e o aleatório", () => {
    nav.recents = [{ id: "3", title: "Última", artist_name: "X", album_cover_path: null }];
    const r = render(() => <Dock />);
    fireEvent.click(r.getByRole("button", { name: "Continuar Última" }));
    expect(nav.playTrackFrom).toHaveBeenCalledWith(nav.recents, 0);
    fireEvent.click(r.getByRole("button", { name: "Tudo em aleatório" }));
    expect(nav.shuffleAll).toHaveBeenCalledTimes(1);
    nav.recents = [];
  });
});
