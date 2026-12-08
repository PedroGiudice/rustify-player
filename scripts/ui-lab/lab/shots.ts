/* ============================================================
   ui-lab/lab/shots.ts — catálogo de cenas fotografáveis.

   Cada cena = rota + (opcional) gesto depois que a tela montou: clicar
   numa aba, abrir um overlay, selecionar linhas. Os gestos usam o caminho
   do usuário (clique, tecla, contextmenu) sempre que dá; o diálogo Mover e
   o toast entram pelo store do app (mesmo módulo que o app importou: o
   bundle do Vite tem um só `store/toast`), porque o gesto até eles depende
   de mais telas.
   ============================================================ */

import type { LabData } from "./mock";

export interface ShotCtx {
  data: LabData;
  current: any | null;
}

export interface Shot {
  route: (c: ShotCtx) => string;
  act?: (c: ShotCtx) => Promise<void>;
  /** Descrição curta (README / --list). */
  desc: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T extends Element = HTMLElement>(sel: string, timeout = 6000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const el = document.querySelector<T>(sel);
    if (el) return el;
    if (performance.now() - t0 > timeout) throw new Error(`[lab] não apareceu: ${sel}`);
    await sleep(50);
  }
}

function key(k: string, mods: KeyboardEventInit = {}) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...mods }));
}

async function clickTab(id: string) {
  (await waitFor<HTMLElement>(`#${id}`)).click();
  await sleep(250);
}

function firstAlbum(c: ShotCtx) {
  const t = c.current ?? c.data.tracks[0];
  return t ? { title: t.album_title as string, artist: t.artist_name as string } : { title: "", artist: "" };
}

function albumRoute(c: ShotCtx) {
  const a = firstAlbum(c);
  return `/album/${encodeURIComponent(a.title)}?artista=${encodeURIComponent(a.artist)}`;
}

async function rows(min: number): Promise<HTMLElement[]> {
  await waitFor(".tracks__row");
  await sleep(150);
  const list = [...document.querySelectorAll<HTMLElement>(".tracks__row")];
  if (list.length < min) throw new Error(`[lab] só ${list.length} linhas (precisava de ${min})`);
  return list;
}

function mouse(el: HTMLElement, type: string, init: MouseEventInit = {}) {
  const r = el.getBoundingClientRect();
  el.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + r.height / 2, button: type === "contextmenu" ? 2 : 0, ...init }),
  );
}

export const SHOTS: Record<string, Shot> = {
  home: { route: () => "/home", desc: "Início" },
  "now-playing": { route: () => "/now-playing", desc: "Now Playing (letra, fundo, ficha técnica)" },
  library: { route: () => "/library", desc: "Biblioteca, aba Faixas" },
  "library-albums": { route: () => "/library", act: () => clickTab("library-tab-albums"), desc: "Biblioteca, aba Álbuns" },
  "library-artists": { route: () => "/library", act: () => clickTab("library-tab-artists"), desc: "Biblioteca, aba Artistas" },
  "library-liked": { route: () => "/library", act: () => clickTab("library-tab-liked"), desc: "Biblioteca, aba Curtidas" },
  "library-playlists": { route: () => "/library", act: () => clickTab("library-tab-playlists"), desc: "Biblioteca, aba Playlists" },
  albums: { route: () => "/albums", desc: "Álbuns (grade)" },
  artists: { route: () => "/artists", desc: "Artistas (grade)" },
  tracks: { route: () => "/tracks", desc: "Faixas" },
  album: { route: albumRoute, desc: "Álbum da faixa tocando" },
  artist: { route: (c) => `/artist/${encodeURIComponent(firstAlbum(c).artist)}`, desc: "Artista da faixa tocando" },
  playlists: { route: () => "/playlists", desc: "Playlists" },
  playlist: {
    route: (c) => `/playlist/${encodeURIComponent((c.current ?? c.data.tracks[0])?.genre_name ?? "")}`,
    desc: "Playlist da faixa tocando",
  },
  history: { route: () => "/history", desc: "Histórico" },
  queue: { route: () => "/queue", desc: "Fila (tela)" },
  stations: { route: () => "/stations", desc: "Stations" },
  crate: { route: () => "/crate", desc: "Crate, aba Busca" },
  "crate-queue": { route: () => "/crate", act: () => clickTab("crate-tab-queue"), desc: "Crate, aba Fila" },
  "crate-tidal": { route: () => "/crate", act: () => clickTab("crate-tab-tidal"), desc: "Crate, aba Tidal" },
  signal: { route: () => "/signal", desc: "Signal (DSP)" },
  settings: { route: () => "/settings", desc: "Configurações" },

  // ── overlays ──
  tweaks: {
    route: () => "/home",
    act: async () => {
      window.dispatchEvent(new CustomEvent("toggle-tweaks"));
      await waitFor(".tweaks");
      await sleep(500);
    },
    desc: "Painel Tweaks aberto",
  },
  "queue-drawer": {
    route: () => "/home",
    act: async () => {
      key("q");
      await sleep(600);
    },
    desc: "Gaveta da fila (tecla Q)",
  },
  palette: {
    route: () => "/home",
    act: async (c) => {
      key("k", { ctrlKey: true });
      const input = await waitFor<HTMLInputElement>("input");
      await sleep(150);
      const active = (document.activeElement as HTMLInputElement) ?? input;
      const word = (c.current?.title ?? "a").split(" ")[0].slice(0, 4);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(active, word);
      active.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(700);
    },
    desc: "Paleta de comandos com uma busca",
  },
  "context-menu": {
    route: albumRoute,
    act: async () => {
      const r = await rows(2);
      mouse(r[1], "contextmenu");
      await sleep(400);
    },
    desc: "Menu de contexto da faixa (Álbum)",
  },
  "move-dialog": {
    route: albumRoute,
    act: async (c) => {
      await rows(1);
      const m = await import("../../../src/store/moveDialog");
      const a = firstAlbum(c);
      m.openMoveDialog(c.data.tracks.filter((t) => t.album_title === a.title).slice(0, 3), a.title);
      await sleep(600);
    },
    desc: "Diálogo Mover para playlist (3 faixas)",
  },
  selection: {
    route: albumRoute,
    act: async () => {
      const r = await rows(4);
      for (const i of [0, 2, 3]) {
        mouse(r[i], "mousedown", { ctrlKey: true });
        mouse(r[i], "click", { ctrlKey: true });
        await sleep(80);
      }
      await sleep(500);
    },
    desc: "SelectionBar com 3 faixas selecionadas (Álbum)",
  },
  toast: {
    route: () => "/home",
    act: async () => {
      const t = await import("../../../src/store/toast");
      t.showToast({ message: "3 faixas adicionadas à fila", action: { label: "Desfazer", run: () => {} } as any, duration: 600000 });
      await sleep(500);
    },
    desc: "Toast com ação",
  },
};
