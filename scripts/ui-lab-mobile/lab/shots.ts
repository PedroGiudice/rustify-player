/* ============================================================
   ui-lab-mobile/lab/shots.ts — cenas fotografáveis do app do celular.

   Cena = rota de base + (opcional) preparo do localStorage antes do boot
   + (opcional) gesto depois que a tela montou. Os gestos seguem o caminho
   do dono sempre que dá: toque no chip, toque longo na linha, toque em
   "Mais opções". Toast e atualização entram pelos módulos do app (o
   bundle tem um só de cada), porque dependem de tempo ou de rede.

   `params` são padrões da cena para o mock (faixa tocando, estado); o
   que vier na URL vence.
   ============================================================ */

import { albumKey } from "../../../src/mobile/derive";
import CATALOG from "./catalog.json";
import { folderOf } from "./mock";
import type { MobileMock } from "./mock";

/** Nome de cena. A lista (nome, descrição e a ordem da rodada `all`) mora em
    catalog.json, que o capture.mjs também lê: cena nova entra lá e aqui, e o
    typecheck do lab acusa se faltar ou sobrar de um lado. */
export type ShotName = keyof typeof CATALOG;

export interface ShotCtx {
  mock: MobileMock;
  /** Faixa tocando (ou a primeira do acervo, se nada toca). */
  track: any | null;
  P: URLSearchParams;
}

export interface Shot {
  route: (c: ShotCtx) => string;
  params?: Record<string, string>;
  /** Antes do boot do app: localStorage. */
  pre?: () => void;
  act?: (c: ShotCtx) => Promise<void>;
  /** Quantas páginas de rolagem o capture fotografa (padrão: todas). */
  pages?: number;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T extends Element = HTMLElement>(sel: string, timeout = 6000): Promise<T> {
  const t0 = performance.now();
  for (;;) {
    const el = document.querySelector<T>(sel);
    if (el) return el;
    if (performance.now() - t0 > timeout) throw new Error(`[lab] não apareceu: ${sel}`);
    await sleep(50);
  }
}

const enc = encodeURIComponent;

async function chip(label: string) {
  await waitFor(".chiprow .chip");
  const el = [...document.querySelectorAll<HTMLElement>(".chiprow .chip")].find((c) => c.textContent?.trim() === label);
  if (!el) throw new Error(`[lab] chip não encontrado: ${label}`);
  el.click();
  await sleep(300);
}

async function type(term: string) {
  const input = await waitFor<HTMLInputElement>(".searchfield input");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(400);
}

async function openNp() {
  location.hash = "/np";
  await waitFor(".np[data-open]");
  await sleep(700); // a folha sobe em --dur-screen (360 ms)
}

/** Toque longo na N-ésima linha de faixa da tela (abre a folha de ações). */
async function longPress(n: number) {
  await waitFor(".view .trk");
  await sleep(200);
  const row = document.querySelectorAll<HTMLElement>(".view button.trk")[n];
  if (!row) throw new Error(`[lab] não há linha de faixa nº ${n + 1}`);
  const r = row.getBoundingClientRect();
  const at = { bubbles: true, clientX: r.left + 80, clientY: r.top + r.height / 2, pointerId: 1, pointerType: "touch" };
  row.dispatchEvent(new PointerEvent("pointerdown", at));
  await sleep(650); // o gesto dispara em 450 ms
  row.dispatchEvent(new PointerEvent("pointerup", at));
  await waitFor(".sheet[data-open]");
  await sleep(500);
}

async function sheetAction(label: string) {
  const el = [...document.querySelectorAll<HTMLElement>(".sheet .sheet__act")].find((b) => b.textContent?.includes(label));
  if (!el) throw new Error(`[lab] ação não encontrada na folha: ${label}`);
  el.click();
  await sleep(500);
}

const lyrics = (on: boolean) => () => localStorage.setItem("kv-mobile-lyrics", on ? "on" : "off");

const UPDATE = {
  latest: "0.2.108",
  available: true,
  apkUrl: "https://github.com/exemplo/rustify-player/releases/download/dev/rustify-player_0.2.108.apk",
  sha256: "5b79a4130c6f2e1d9a8b7c6d5e4f30214da34932aa10bb22cc33dd44ee55ff66",
  size: 47_185_920,
};

/** Estados do painel Atualização (`?upd=`). */
async function updater(c: ShotCtx) {
  const kind = c.P.get("upd") ?? "disponivel";
  const u = await import("../../../src/mobile/updater");
  if (kind === "atualizado") {
    await u.checkForUpdate(true);
  } else {
    c.mock.setUpdate(UPDATE);
    await u.checkForUpdate(true);
    if (kind === "permissao") {
      c.mock.setInstallResult({ status: "needs_permission" });
      await u.installUpdate();
    } else if (kind === "baixando") {
      await u.installUpdate();
      c.mock.emitPlugin("updater_progress", { phase: "downloading", bytes: 18_350_080, total: UPDATE.size });
    } else if (kind === "confirmando") {
      await u.installUpdate();
      c.mock.emitPlugin("updater_progress", { phase: "confirming" });
    } else if (kind === "falhou") {
      await u.installUpdate();
      c.mock.emitPlugin("updater_progress", {
        phase: "failed",
        message: "o pacote baixado não confere com o sha256 publicado (esperado 5b79a413…, veio 9f3c02ab…)",
      });
    } else if (kind === "falhou-endereco") {
      // Erro com endereço: texto sem espaço, que precisa quebrar dentro da tela.
      await u.installUpdate();
      c.mock.emitPlugin("updater_progress", {
        phase: "failed",
        message: "HTTP 404 em https://github.com/exemplo/rustify-player/releases/download/dev/android-latest.json",
      });
    }
  }
  await sleep(200);
  // Só a .view rola. `scrollIntoView` rolaria também a moldura (overflow
  // escondido ainda rola por script) e a foto sairia com o Now Playing à mostra.
  const view = document.querySelector<HTMLElement>(".view");
  const panel = document.querySelectorAll<HTMLElement>(".setpanel")[3];
  if (view && panel) view.scrollTop += panel.getBoundingClientRect().top - view.getBoundingClientRect().top - 8;
  await sleep(300);
}

export const SHOTS: Record<ShotName, Shot> = {
  home: { route: () => "/home" },
  "mini-vazio": { route: () => "/home", params: { track: "none" }, pages: 1 },
  search: { route: () => "/search" },
  "search-recentes": {
    route: () => "/search",
    pre: () =>
      localStorage.setItem(
        "kv-mobile-recent-searches",
        JSON.stringify(["kaio trevo", "tudo que eu queria dizer antes do sol nascer", "baile", "horizonte de eventos", "funk"]),
      ),
  },
  "search-resultados": {
    route: () => "/search",
    act: (c) => type(c.P.get("q") ?? "a"),
  },
  "search-nada": { route: () => "/search", act: () => type("xilofone quântico") },
  library: { route: () => "/library" },
  "library-albuns": { route: () => "/library", act: () => chip("Álbuns") },
  "library-artistas": { route: () => "/library", act: () => chip("Artistas") },
  "library-faixas": { route: () => "/library", act: () => chip("Faixas") },
  folder: { route: (c) => `/folder/${enc(folderOf(c.track?.path ?? ""))}` },
  "folder-vazia": { route: () => `/folder/${enc("Treino")}` },
  album: { route: (c) => `/album/${enc(c.track ? albumKey(c.track) : "")}` },
  artist: { route: (c) => `/artist/${enc(c.track?.artist_name ?? "")}` },
  queue: { route: () => "/queue" },
  stations: { route: () => "/stations" },
  settings: { route: () => "/settings" },
  "settings-webgl": {
    route: () => "/settings",
    pre: () => {
      localStorage.setItem("rustify-bg-engine-mobile", "webgl");
      localStorage.setItem("rustify-bg-scene-mobile", "riso");
    },
    pages: 1,
  },
  "settings-webgl-falha": {
    route: () => "/settings",
    // A linha da falha só existe com o motor WebGL escolhido. No lab o WebGL
    // sobe (por software), então a falha é declarada depois que ele montou: o
    // app reassume o 2D e mostra o motivo, como no aparelho sem contexto.
    pre: () => {
      localStorage.setItem("rustify-bg-engine-mobile", "webgl");
      localStorage.setItem("rustify-bg-scene-mobile", "riso");
    },
    act: async () => {
      const gl = await import("../../../src/gl/meta");
      await sleep(600);
      gl.setGlStatus({ ok: false, renderer: "", error: "WebGL2 indisponível: getContext(\"webgl2\") devolveu null", fps: 0 });
      await sleep(300);
    },
    pages: 1,
  },
  "settings-atualizacao": {
    route: () => "/settings",
    act: updater,
    pages: 1,
  },
  np: { route: () => "/home", pre: lyrics(false), act: openNp, pages: 1 },
  "np-letra": { route: () => "/home", pre: lyrics(true), act: openNp, pages: 1 },
  "np-letra-solta": {
    route: () => "/home",
    params: { track: "plain-lyrics" },
    pre: lyrics(true),
    act: openNp,
    pages: 1,
  },
  "np-vazio": { route: () => "/home", params: { track: "none" }, act: openNp, pages: 1 },
  "sheet-faixa": {
    route: (c) => `/folder/${enc(folderOf(c.track?.path ?? ""))}`,
    act: () => longPress(Number(new URLSearchParams(location.search).get("row") ?? 1)),
    pages: 1,
  },
  "sheet-info": {
    route: (c) => `/folder/${enc(folderOf(c.track?.path ?? ""))}`,
    act: async () => {
      await longPress(Number(new URLSearchParams(location.search).get("row") ?? 1));
      await sheetAction("Informações da faixa");
    },
    pages: 1,
  },
  "sheet-np": {
    route: () => "/home",
    pre: lyrics(false),
    act: async () => {
      await openNp();
      (await waitFor<HTMLElement>('.np [aria-label="Mais opções"]')).click();
      await waitFor(".sheet[data-open]");
      await sleep(500);
    },
    pages: 1,
  },
  toast: {
    route: () => "/home",
    act: async (c) => {
      const s = await import("../../../src/mobile/store");
      s.showToast(`Rádio por artista — ${c.track?.title ?? "Asfalto Quente"} ainda sem análise`);
      await sleep(400);
    },
    pages: 1,
  },
};
