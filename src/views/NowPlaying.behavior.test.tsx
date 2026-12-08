/* ============================================================
   NowPlaying.behavior.test.tsx — comportamento do Now Playing com
   stores REATIVOS (o NowPlaying.test.tsx usa um Proxy estático, que
   não deixa trocar de faixa nem mexer no motor do fundo).
   Achados da auditoria de UI de 25/09/2026.
   ============================================================ */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor } from "@solidjs/testing-library";
import { Suspense } from "solid-js";
import type { LyricLine } from "../tauri";

const h = vi.hoisted(() => ({
  libGetLyrics: vi.fn(),
  libListHistory: vi.fn(),
  playAlone: vi.fn(),
  shuffleAll: vi.fn(),
  navigate: vi.fn(),
  setTweaksOpen: vi.fn(),
  shapePrev: vi.fn(),
  rendererPrev: vi.fn(),
}));

vi.mock("../store/player", async () => {
  const { createStore } = await import("solid-js/store");
  const [player, setPlayer] = createStore<any>({
    currentTrack: null,
    positionSecs: 0,
    techInfo: { format: "—", bitDepth: null, sampleRate: null, channels: null },
  });
  return { player, __setPlayer: setPlayer };
});

vi.mock("../store/tweaks", async () => {
  const { createSignal } = await import("solid-js");
  const [tweaks, setTweaks] = createSignal<any>({ lyricsVisible: true, bgEngine: "2d" });
  return { tweaks, __setTweaks: setTweaks, setTweaksOpen: h.setTweaksOpen };
});

vi.mock("../store/dsp", () => ({
  dsp: { bypass: true, eq: { enabled: false }, limiter: { enabled: false }, bass: { enabled: false } },
}));

vi.mock("../store/contextMenu", () => ({
  openTrackMenu: vi.fn(),
  trackMenu: () => null,
  closeTrackMenu: vi.fn(),
}));

vi.mock("../tauri", () => ({
  libGetLyrics: (id: string) => h.libGetLyrics(id),
  libListHistory: (limit: number) => h.libListHistory(limit),
  coverUrl: (p: string | null) => p ?? "",
}));

vi.mock("../lib/quickPlay", () => ({
  playAlone: (t: unknown) => h.playAlone(t),
  shuffleAll: () => h.shuffleAll(),
}));

vi.mock("../router", () => ({ navigate: h.navigate }));

vi.mock("../components/CoverArt", () => ({
  CoverArt: (props: any) => <div class="cover-art">{props.children}</div>,
}));

vi.mock("../components/Icon", () => ({
  Icon: () => <span />,
  ICONS: { settings: "settings", more: "more", expand: "expand", shrink: "shrink", chevronLeft: "cl", chevronRight: "cr", play: "play", shuffle: "shuffle" },
}));

vi.mock("../components/SpectrumCanvas", () => ({
  useShape: () => ({ prev: h.shapePrev, next: vi.fn(), name: () => "wave" }),
  useRenderer: () => ({ prev: h.rendererPrev, next: vi.fn(), name: () => "mesh" }),
}));

import * as playerMod from "../store/player";
import * as tweaksMod from "../store/tweaks";
import { resetGlStatus, setGlStatus } from "../gl/meta";
import { glassSurface, lyricsInk, LYRICS_DESIGN_INK } from "../lib/lyricsInk";
import { HERO_LIGHT_INK, HERO_VEIL_GL } from "../lib/heroInk";
import NowPlaying from "./NowPlaying";

const setPlayer = (playerMod as any).__setPlayer as (...args: any[]) => void;
const setTweaks = (tweaksMod as any).__setTweaks as (v: any) => void;

function track(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Faixa ${id}`,
    artist_name: `Artista ${id}`,
    album_title: `Álbum ${id}`,
    album_cover_path: null,
    album_year: null,
    duration_ms: 200000,
    path: `/${id}.flac`,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  (globalThis as any).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  setPlayer({ currentTrack: null, positionSecs: 0 });
  h.libGetLyrics.mockReset();
  h.libListHistory.mockReset();
  h.libListHistory.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("NowPlaying — troca de faixa (np-1)", () => {
  it("não derruba a view para o fallback do Suspense enquanto a letra nova carrega", async () => {
    const pendingB = deferred<LyricLine[]>();
    h.libGetLyrics.mockImplementation((id: string) =>
      id === "A" ? Promise.resolve([{ t: 1, line: "letra de A" }]) : pendingB.promise,
    );
    setPlayer({ currentTrack: track("A") });

    const { container, queryByTestId } = render(() => (
      <Suspense fallback={<p data-testid="fallback">Loading…</p>}>
        <NowPlaying />
      </Suspense>
    ));
    await waitFor(() => expect(container.textContent).toContain("letra de A"));

    setPlayer("currentTrack", track("B"));
    await Promise.resolve();

    expect(queryByTestId("fallback")).toBeNull();
    expect(container.querySelector(".np__title")?.textContent).toBe("Faixa B");

    pendingB.resolve([{ t: 1, line: "letra de B" }]);
    await waitFor(() => expect(container.textContent).toContain("letra de B"));
    expect(queryByTestId("fallback")).toBeNull();
  });
});

describe("NowPlaying — linhas da letra (np-4, nowplaying-v2)", () => {
  async function renderWith(lines: LyricLine[]) {
    h.libGetLyrics.mockResolvedValue(lines);
    setPlayer({ currentTrack: track("A") });
    const r = render(() => <NowPlaying />);
    await waitFor(() => expect(r.container.querySelectorAll(".np__lyric").length).toBe(lines.length));
    return r;
  }

  it("letra sem sincronismo não destaca a primeira linha como próxima", async () => {
    const { container } = await renderWith([
      { t: 0, line: "um" },
      { t: 0, line: "dois" },
      { t: 0, line: "três" },
    ]);
    expect(container.querySelector(".np__lyric.is-near")).toBeNull();
    expect(container.querySelector(".np__lyric.is-active")).toBeNull();
    expect(container.querySelector(".np__lyrics-viewport.is-unsynced")).not.toBeNull();
  });

  it("marca cabeçalhos de seção ([Chorus]) com classe própria", async () => {
    const { container } = await renderWith([
      { t: 1, line: "[Chorus]", header: true },
      { t: 2, line: "verso" },
    ]);
    const lines = container.querySelectorAll(".np__lyric");
    expect(lines[0].classList.contains("is-header")).toBe(true);
    expect(lines[1].classList.contains("is-header")).toBe(false);
  });

  // A3: antes do primeiro verso nada era "próxima" e o card inteiro ficava no
  // tom mais apagado; as três primeiras linhas já se leem como o que vem.
  it("letra sincronizada antes do primeiro verso: as três primeiras linhas são próximas", async () => {
    setPlayer("positionSecs", 0);
    const { container } = await renderWith([
      { t: 5, line: "um" },
      { t: 6, line: "dois" },
      { t: 7, line: "três" },
      { t: 8, line: "quatro" },
    ]);
    const lines = [...container.querySelectorAll(".np__lyric")];
    expect(lines.map((l) => l.classList.contains("is-near"))).toEqual([true, true, true, false]);
    expect(container.querySelector(".np__lyric.is-active")).toBeNull();
  });

  it("linha vazia do LRC (interlúdio) aparece como reticências, não como parágrafo vazio", async () => {
    setPlayer("positionSecs", 5);
    const { container } = await renderWith([
      { t: 1, line: "antes" },
      { t: 4, line: "" },
      { t: 9, line: "depois" },
    ]);
    const lines = container.querySelectorAll(".np__lyric");
    expect(lines[1].textContent).toBe("…");
    expect(lines[1].classList.contains("is-active")).toBe(true);
  });
});

describe("NowPlaying — artista e álbum (np-10, shell-v1, biblioteca-v2)", () => {
  it("são botões alcançáveis por teclado que levam à página da entidade", () => {
    h.libGetLyrics.mockResolvedValue([]);
    setPlayer({ currentTrack: track("A", { artist_name: "Sade & Co", album_title: "Love Deluxe" }) });
    const { container } = render(() => <NowPlaying />);

    const artist = container.querySelector(".np__artist") as HTMLElement;
    const album = container.querySelector(".np__album") as HTMLElement;
    expect(artist.tagName).toBe("BUTTON");
    expect(album.tagName).toBe("BUTTON");

    artist.click();
    expect(h.navigate).toHaveBeenLastCalledWith(`/artist/${encodeURIComponent("Sade & Co")}`);
    album.click();
    // Com o artista na rota: dois álbuns homônimos não se misturam (A19).
    expect(h.navigate).toHaveBeenLastCalledWith(`/album/${encodeURIComponent("Love Deluxe")}?artista=${encodeURIComponent("Sade & Co")}`);
  });

  it("sem faixa não oferece link nenhum", () => {
    setPlayer({ currentTrack: null });
    const { container } = render(() => <NowPlaying />);
    expect(container.querySelector("button.np__artist")).toBeNull();
    expect(container.querySelector("button.np__album")).toBeNull();
  });
});

describe("NowPlaying — seletores do fundo 2D (np-6)", () => {
  afterEach(() => {
    setTweaks({ lyricsVisible: true, bgEngine: "2d" });
    resetGlStatus();
  });

  it("somem, e os atalhos [ ] , . param, quando o fundo é WebGL", () => {
    setTweaks({ lyricsVisible: false, bgEngine: "webgl" });
    setGlStatus({ ok: true, renderer: "x", error: "", fps: 60 });
    const { container } = render(() => <NowPlaying />);
    expect(container.querySelector(".np__viz-nav")).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "[" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "," }));
    expect(h.shapePrev).not.toHaveBeenCalled();
    expect(h.rendererPrev).not.toHaveBeenCalled();
  });

  it("voltam quando o WebGL falhou e o 2D reassumiu", () => {
    setTweaks({ lyricsVisible: false, bgEngine: "webgl" });
    setGlStatus({ ok: false, renderer: "", error: "sem contexto", fps: 0 });
    const { container } = render(() => <NowPlaying />);
    expect(container.querySelector(".np__viz-nav")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "[" }));
    expect(h.shapePrev).toHaveBeenCalledTimes(1);
  });

  it("aparecem e respondem no fundo 2D", () => {
    setTweaks({ lyricsVisible: false, bgEngine: "2d" });
    const { container } = render(() => <NowPlaying />);
    expect(container.querySelector(".np__viz-nav")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "," }));
    expect(h.rendererPrev).toHaveBeenCalledTimes(1);
  });
});

describe("NowPlaying — card de letras acompanha o tamanho do .np (np-9)", () => {
  it("reposiciona o card quando o .np encolhe sem resize da janela", async () => {
    const observers: Array<{ cb: ResizeObserverCallback; targets: Element[] }> = [];
    (globalThis as any).ResizeObserver = class {
      private o: { cb: ResizeObserverCallback; targets: Element[] };
      constructor(cb: ResizeObserverCallback) {
        this.o = { cb, targets: [] };
        observers.push(this.o);
      }
      observe(el: Element) { this.o.targets.push(el); }
      disconnect() { this.o.targets = []; }
    };
    let npW = 1200;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const w = this.classList.contains("np") ? npW : 0;
        const hgt = this.classList.contains("np") ? 800 : 0;
        return { width: w, height: hgt, top: 0, left: 0, right: w, bottom: hgt, x: 0, y: 0, toJSON() {} } as DOMRect;
      });
    localStorage.setItem("rustify-lyrics-card", JSON.stringify({ x: 700, y: 32, w: 380, h: 460 }));
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "linha" }]);
    setPlayer({ currentTrack: track("A") });

    const { container } = render(() => <NowPlaying />);
    await waitFor(() => expect(container.querySelector(".np__lyrics-card")).not.toBeNull());
    const card = () => container.querySelector(".np__lyrics-card") as HTMLElement;
    expect(card().style.left).toBe("700px");

    // Sai do cinema / sidebar vira ícones: o .np encolhe, a janela não.
    npW = 900;
    const np = container.querySelector(".np")!;
    for (const o of observers) {
      if (o.targets.includes(np)) o.cb([], {} as ResizeObserver);
    }
    expect(card().style.left).toBe(`${900 - 380}px`);
    rect.mockRestore();
  });
});

describe("NowPlaying — contraste do card de letras (np-2, ds-18)", () => {
  afterEach(() => {
    document.documentElement.style.removeProperty("--bg-canvas");
    setTweaks({ lyricsVisible: true, bgEngine: "2d" });
    resetGlStatus();
  });

  async function cardFg1(): Promise<string> {
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "linha" }]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    let v = "";
    await waitFor(() => {
      const card = container.querySelector(".np__lyrics-card") as HTMLElement | null;
      v = card?.style.getPropertyValue("--fg-1") ?? "";
      expect(v).not.toBe("");
    });
    return v;
  }

  it("fundo 2D sobre tema claro: texto derivado do vidro, não a escala clara fixa", async () => {
    document.documentElement.style.setProperty("--bg-canvas", "#fafafa");
    const expected = lyricsInk(glassSurface({ backdrop: { r: 250, g: 250, b: 250 }, alpha: 0.193, brightness: 0.82 }));
    expect(await cardFg1()).toBe(expected["--fg-1"]);
    expect(expected["--fg-1"]).not.toBe(LYRICS_DESIGN_INK["--fg-1"]);
  });

  it("fundo WebGL (preto fixo): o vidro é escuro mesmo com tema claro", async () => {
    document.documentElement.style.setProperty("--bg-canvas", "#fafafa");
    setTweaks({ lyricsVisible: true, bgEngine: "webgl" });
    setGlStatus({ ok: true, renderer: "x", error: "", fps: 60 });
    expect(await cardFg1()).toBe(LYRICS_DESIGN_INK["--fg-1"]);
  });

  // Integração cfg-15 x np-2: a escrita das vars do vidro passou para um
  // rAF do store de Tweaks, e a medição daqui roda num rAF próprio. A ordem
  // entre os dois depende da ordem dos observadores do signal (que o Solid
  // embaralha a cada re-execução): ao soltar o slider, o card ficava com a
  // escala do passo anterior. O store avisa depois de escrever; o card
  // re-mede nesse aviso, sem depender do signal.
  it("re-mede quando o store avisa que aplicou as vars (rustify:tweaks-applied)", async () => {
    const root = document.documentElement;
    root.style.setProperty("--bg-canvas", "#fafafa");
    try {
      const first = await cardFg1();
      root.style.setProperty("--lyrics-bg-alpha", "0.650");
      root.style.setProperty("--lyrics-bg-brightness", "0.520");
      const expected = lyricsInk(glassSurface({ backdrop: { r: 250, g: 250, b: 250 }, alpha: 0.65, brightness: 0.52 }));
      expect(expected["--fg-1"]).not.toBe(first);
      window.dispatchEvent(new Event("rustify:tweaks-applied"));
      await waitFor(() => {
        const card = document.querySelector(".np__lyrics-card") as HTMLElement;
        expect(card.style.getPropertyValue("--fg-1")).toBe(expected["--fg-1"]);
      });
    } finally {
      root.style.removeProperty("--lyrics-bg-alpha");
      root.style.removeProperty("--lyrics-bg-brightness");
    }
  });

  // cfg-15: o aviso do store chegava a cada quadro do arrasto de qualquer
  // slider, e cada medição chamava getComputedStyle(html) logo depois de o
  // store escrever no :root — recálculo de estilo forçado por quadro. As
  // vars do vidro só existem inline no <html> (store ou tema), então a
  // medição lê o inline.
  it("re-medir no aviso do store não chama getComputedStyle", async () => {
    const root = document.documentElement;
    root.style.setProperty("--bg-canvas", "#fafafa");
    try {
      await cardFg1();
      const gcs = vi.spyOn(window, "getComputedStyle");
      root.style.setProperty("--lyrics-bg-alpha", "0.650");
      root.style.setProperty("--lyrics-bg-brightness", "0.520");
      const expected = lyricsInk(glassSurface({ backdrop: { r: 250, g: 250, b: 250 }, alpha: 0.65, brightness: 0.52 }));
      window.dispatchEvent(new Event("rustify:tweaks-applied"));
      await waitFor(() => {
        const card = document.querySelector(".np__lyrics-card") as HTMLElement;
        expect(card.style.getPropertyValue("--fg-1")).toBe(expected["--fg-1"]);
      });
      expect(gcs.mock.calls.filter(([el]) => el === root)).toEqual([]);
      gcs.mockRestore();
    } finally {
      root.style.removeProperty("--lyrics-bg-alpha");
      root.style.removeProperty("--lyrics-bg-brightness");
    }
  });
});

// nowplaying-v4 / cfg-10 (integração): o listener próprio do Now Playing
// ignorava só input e textarea. Com foco num <select> (fonte do Tweaks,
// tema do Settings), a busca por letra do select disparava F (cinema) e
// [ ] , . (fundo). Mesmo filtro do App e da fila: isTypingContext.
describe("NowPlaying — atalhos com foco num <select> (nowplaying-v4)", () => {
  afterEach(() => setTweaks({ lyricsVisible: true, bgEngine: "2d" }));

  it("F e [ vindos de um <select> não mudam o cinema nem o fundo", () => {
    setTweaks({ lyricsVisible: false, bgEngine: "2d" });
    render(() => <NowPlaying />);
    const sel = document.createElement("select");
    document.body.appendChild(sel);
    const cinema = vi.fn();
    window.addEventListener("rustify:cinema", cinema);
    try {
      sel.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
      sel.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
      expect(cinema).not.toHaveBeenCalled();
      expect(h.shapePrev).not.toHaveBeenCalled();
      // Controle: fora do select os atalhos continuam valendo.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "[" }));
      expect(h.shapePrev).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("rustify:cinema", cinema);
      sel.remove();
    }
  });
});

describe("NowPlaying — botão de ajustes do fundo (np-7)", () => {
  it("abre o Tweaks e rola até a seção Fundo", async () => {
    // Painel de Tweaks mínimo: o NowPlaying só depende do marcador da seção.
    const body = document.createElement("div");
    body.className = "tweaks__body";
    const sec = document.createElement("div");
    sec.setAttribute("data-tweaks-section", "fundo");
    body.appendChild(sec);
    document.body.appendChild(body);
    let scrollTop = 40;
    Object.defineProperty(body, "scrollTop", { get: () => scrollTop, set: (v) => { scrollTop = v; } });
    body.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
    sec.getBoundingClientRect = () => ({ top: 520 }) as DOMRect;

    const { container } = render(() => <NowPlaying />);
    const btn = container.querySelector('button[title="Ajustes do fundo"]') as HTMLButtonElement;
    btn.click();
    expect(h.setTweaksOpen).toHaveBeenCalledWith(true);

    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(scrollTop).toBe(40 + 420);
    body.remove();
  });
});

// A3 (26/10/2026): com o WebGL, o card media só contra o preto e a letra
// ficava a 1,9-2,6:1 quando a Tinta passava rosa atrás do vidro. A medição
// passa a incluir as tintas que a cena pinta (--bg-ink-rgb e --primary).
describe("NowPlaying — contraste da letra contra as tintas do WebGL (A3)", () => {
  const root = document.documentElement;
  const glassOn = (r: number, g: number, b: number) =>
    glassSurface({ backdrop: { r, g, b }, alpha: 0.193, brightness: 0.82 });

  afterEach(() => {
    root.style.removeProperty("--bg-ink-rgb");
    root.style.removeProperty("--primary");
    setTweaks({ lyricsVisible: true, bgEngine: "2d" });
    resetGlStatus();
  });

  async function cardVar(name: string): Promise<{ get: () => string }> {
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "linha" }]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    const get = () => (container.querySelector(".np__lyrics-card") as HTMLElement | null)?.style.getPropertyValue(name) ?? "";
    await waitFor(() => expect(get()).not.toBe(""));
    return { get };
  }

  it("mede contra o vidro sobre o ink rosa, não só sobre o preto", async () => {
    root.style.setProperty("--bg-ink-rgb", "232, 143, 176");
    root.style.setProperty("--primary", "#2a2a2a");
    setTweaks({ lyricsVisible: true, bgEngine: "webgl" });
    setGlStatus({ ok: true, renderer: "x", error: "", fps: 60 });
    const expected = lyricsInk([glassOn(0, 0, 0), glassOn(232, 143, 176), glassOn(42, 42, 42)]);
    const { get } = await cardVar("--fg-5");
    expect(get()).toBe(expected["--fg-5"]);
    expect(get()).not.toBe(LYRICS_DESIGN_INK["--fg-5"]);
  });

  it("re-mede quando o store avisa que a capa trocou ink ou accent (rustify:ink-applied)", async () => {
    root.style.setProperty("--bg-ink-rgb", "40, 40, 40");
    root.style.setProperty("--primary", "#303030");
    setTweaks({ lyricsVisible: true, bgEngine: "webgl" });
    setGlStatus({ ok: true, renderer: "x", error: "", fps: 60 });
    const { get } = await cardVar("--fg-5");
    const before = lyricsInk([glassOn(0, 0, 0), glassOn(40, 40, 40), glassOn(48, 48, 48)]);
    expect(get()).toBe(before["--fg-5"]);

    root.style.setProperty("--primary", "#e88fb0");
    window.dispatchEvent(new Event("rustify:ink-applied"));
    const expected = lyricsInk([glassOn(0, 0, 0), glassOn(40, 40, 40), glassOn(232, 143, 176)]);
    await waitFor(() => expect(get()).toBe(expected["--fg-5"]));
  });
});

// A4: o título não passa mais por baixo do card de letra. A posição do card
// é do dono e não muda; o bloco do título encolhe até a borda do card.
describe("NowPlaying — o título cede ao card de letra (A4)", () => {
  type R = { left: number; top: number; width: number; height: number };
  function mockLayout(np: R) {
    const rects: Record<string, R> = {
      np,
      np__left: { left: 40, top: 32, width: 880, height: 200 },
      np__meta: { left: 268, top: 32, width: 652, height: 200 },
    };
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const key = Object.keys(rects).find((k) => this.classList.contains(k));
      const r = key ? rects[key] : { left: 0, top: 0, width: 0, height: 0 };
      return {
        ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON() {},
      } as DOMRect;
    });
  }

  async function renderCard() {
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "linha" }]);
    setPlayer({ currentTrack: track("A") });
    const r = render(() => <NowPlaying />);
    await waitFor(() => expect(r.container.querySelector(".np__lyrics-card")).not.toBeNull());
    return {
      left: r.container.querySelector(".np__left") as HTMLElement,
      card: r.container.querySelector(".np__lyrics-card") as HTMLElement,
    };
  }

  it("card salvo em cima do título: o bloco recua até a borda do card, e o card fica onde estava", async () => {
    const rect = mockLayout({ left: 0, top: 0, width: 1400, height: 900 });
    localStorage.setItem("rustify-lyrics-card", JSON.stringify({ x: 600, y: 32, w: 380, h: 460 }));
    const { left, card } = await renderCard();
    await waitFor(() => expect(left.style.maxWidth).toBe(`${600 - 40 - 28}px`));
    expect(card.style.left).toBe("600px");
    expect(card.style.top).toBe("32px");
    rect.mockRestore();
  });

  it("card salvo abaixo do título: nada muda", async () => {
    const rect = mockLayout({ left: 0, top: 0, width: 1400, height: 900 });
    localStorage.setItem("rustify-lyrics-card", JSON.stringify({ x: 600, y: 300, w: 380, h: 460 }));
    const { left } = await renderCard();
    expect(left.style.maxWidth).toBe("");
    rect.mockRestore();
  });

  it("coluna do título nunca fica abaixo de 280 px, mesmo com o card colado na capa", async () => {
    const rect = mockLayout({ left: 0, top: 0, width: 1400, height: 900 });
    localStorage.setItem("rustify-lyrics-card", JSON.stringify({ x: 120, y: 32, w: 380, h: 460 }));
    const { left } = await renderCard();
    await waitFor(() => expect(left.style.maxWidth).toBe(`${268 - 40 + 280}px`));
    rect.mockRestore();
  });

  it("primeira abertura com coluna livre: o card nasce à direita do bloco do título", async () => {
    const rect = mockLayout({ left: 0, top: 0, width: 1400, height: 900 });
    const { left, card } = await renderCard();
    expect(card.style.left).toBe(`${1400 - 40 - 380}px`);
    expect(card.style.top).toBe("32px");
    expect(left.style.maxWidth).toBe("");
    rect.mockRestore();
  });

  it("primeira abertura sem coluna livre: o card nasce embaixo do bloco do título", async () => {
    const rect = mockLayout({ left: 0, top: 0, width: 1100, height: 900 });
    const { left, card } = await renderCard();
    expect(card.style.left).toBe("40px");
    expect(card.style.top).toBe(`${32 + 200 + 24}px`);
    expect(left.style.maxWidth).toBe("");
    rect.mockRestore();
  });

  it("título longo para em 3 linhas e guarda o texto inteiro no title", () => {
    h.libGetLyrics.mockResolvedValue([]);
    const long = "Um título de faixa comprido demais para caber em três linhas grandes";
    setPlayer({ currentTrack: track("A", { title: long }) });
    const { container } = render(() => <NowPlaying />);
    const title = container.querySelector(".np__title") as HTMLElement;
    expect(title.classList.contains("np__title--long")).toBe(true);
    expect(title.getAttribute("title")).toBe(long);
    // Palavra por palavra: a que cair depois da 3ª linha some (o acento da 4ª
    // aparecia sob a reticência). O texto continua o mesmo.
    expect(title.querySelectorAll(".np__title-word")).toHaveLength(long.split(" ").length);
    expect(title.textContent).toBe(long);
  });
});

// A11: o inline-flex comia o espaço do JSX ("96kHz", "SinkPipeWire") e o
// PipeWire aparecia duas vezes (selo acima do título e ficha).
describe("NowPlaying — ficha técnica (A11)", () => {
  it("palavras separadas, em português, e PipeWire uma vez só", () => {
    h.libGetLyrics.mockResolvedValue([]);
    setPlayer({
      currentTrack: track("A"),
      techInfo: { format: "FLAC", bitDepth: 24, sampleRate: 96000, channels: 2 },
    });
    const { container } = render(() => <NowPlaying />);
    const spans = [...container.querySelectorAll(".np__specs > span")].map((s) => s.textContent);
    expect(spans).toContain("96 kHz");
    expect(spans).toContain("24 bits");
    expect(spans).toContain("estéreo");
    expect(spans).toContain("Saída PipeWire");
    expect(container.textContent!.match(/PipeWire/g)).toHaveLength(1);
    setPlayer("techInfo", { format: "—", bitDepth: null, sampleRate: null, channels: null });
  });
});

// A20: sem música, o Now Playing dizia "Nothing playing" a 76 px, com "—" em
// artista e álbum e o selo pulsando, sem caminho nenhum.
describe("NowPlaying — sem música (A20)", () => {
  it("diz em português o que fazer e oferece retomar a última faixa ou o aleatório", async () => {
    const last = track("Z", { title: "Última Ouvida" });
    h.libListHistory.mockResolvedValue([last]);
    setPlayer({ currentTrack: null });
    const { container, findByText } = render(() => <NowPlaying />);

    expect(container.querySelector(".np__title")?.textContent).toBe("Nada tocando");
    expect(container.textContent).not.toContain("—");
    expect(container.querySelector(".np__tag-playing")).toBeNull();
    expect(container.querySelector(".np__specs")).toBeNull();

    const resume = (await findByText("Continuar “Última Ouvida”")).closest("button")!;
    expect(h.libListHistory).toHaveBeenCalledWith(1);
    resume.click();
    expect(h.playAlone).toHaveBeenCalledWith(last);

    (await findByText("Aleatório no acervo")).closest("button")!.click();
    expect(h.shuffleAll).toHaveBeenCalledTimes(1);
  });

  it("sem histórico, só o aleatório", async () => {
    h.libListHistory.mockResolvedValue([]);
    setPlayer({ currentTrack: null });
    const { container, findByText } = render(() => <NowPlaying />);
    await findByText("Aleatório no acervo");
    expect(container.querySelectorAll(".np__action")).toHaveLength(1);
  });
});

// Leva de 08/12/2026 (print do CEO): o herói ficava sem proteção sobre o
// fundo. Zona de leitura + escala local (lib/heroInk.ts), medidas já na
// montagem para não pintar um quadro com a escala crua do tema.
describe("NowPlaying — tinta e zona de leitura do herói", () => {
  const root = document.documentElement;
  afterEach(() => {
    root.style.removeProperty("--bg-canvas");
    root.style.removeProperty("--fg-1");
    setTweaks({ lyricsVisible: true, bgEngine: "2d" });
    resetGlStatus();
  });

  it("WebGL com tema claro: escala clara e véu preto já na montagem", () => {
    root.style.setProperty("--bg-canvas", "#fafafa");
    root.style.setProperty("--fg-1", "#171717");
    setTweaks({ lyricsVisible: false, bgEngine: "webgl" });
    setGlStatus({ ok: true, renderer: "x", error: "", fps: 60 });
    h.libGetLyrics.mockResolvedValue([]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    const zone = container.querySelector(".np") as HTMLElement;
    expect(zone.dataset.ink).toBe("gl");
    expect(zone.style.getPropertyValue("--np-fg-1")).toBe(HERO_LIGHT_INK["--np-fg-1"]);
    expect(zone.style.getPropertyValue("--np-veil")).toBe(`rgba(0, 0, 0, ${HERO_VEIL_GL})`);
    expect(zone.querySelector(".np__reading .np__title")).not.toBeNull();
  });

  it("2D com tema claro: véu na cor do canvas, escala do tema", () => {
    root.style.setProperty("--bg-canvas", "#fafafa");
    root.style.setProperty("--fg-1", "#171717");
    h.libGetLyrics.mockResolvedValue([]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    const zone = container.querySelector(".np") as HTMLElement;
    expect(zone.dataset.ink).toBe("2d");
    expect(zone.style.getPropertyValue("--np-fg-1")).toBe("#171717");
    expect(zone.style.getPropertyValue("--np-veil")).toBe("rgba(250, 250, 250, 0.5)");
  });
});

describe("NowPlaying — ficha técnica sem campo vazio", () => {
  afterEach(() => setPlayer("techInfo", { format: "—", bitDepth: null, sampleRate: null, channels: null }));

  it("44,1 kHz por extenso; bits e canais desconhecidos não deixam vão nem separador", () => {
    h.libGetLyrics.mockResolvedValue([]);
    setPlayer({
      currentTrack: track("A"),
      techInfo: { format: "FLAC", bitDepth: null, sampleRate: 44100, channels: null },
    });
    const { container } = render(() => <NowPlaying />);
    const spans = [...container.querySelectorAll(".np__specs:not(.np__specs--line2) > span")].map((s) => s.textContent);
    expect(spans).toEqual(["44,1 kHz", "FLAC"]);
    expect(container.querySelector(".np__specs b:empty")).toBeNull();
  });
});

describe("NowPlaying — cabeçalho e linhas da letra", () => {
  it("o tipo da letra fica à direita, em um padrão só", async () => {
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "um" }, { t: 2, line: "dois" }]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    await waitFor(() => expect(container.querySelector(".np__lyrics-source")?.textContent).toBe("sincronizada"));
    expect(container.querySelector(".np__lyrics-label")?.textContent).toBe("Letra");
  });

  it("cada linha leva a própria cópia para reservar a largura em 600", async () => {
    h.libGetLyrics.mockResolvedValue([{ t: 1, line: "um verso" }, { t: 2, line: "" }]);
    setPlayer({ currentTrack: track("A") });
    const { container } = render(() => <NowPlaying />);
    await waitFor(() => expect(container.querySelectorAll(".np__lyric").length).toBe(2));
    const lines = [...container.querySelectorAll(".np__lyric")];
    expect(lines.map((l) => l.getAttribute("data-text"))).toEqual(["um verso", "…"]);
  });
});
