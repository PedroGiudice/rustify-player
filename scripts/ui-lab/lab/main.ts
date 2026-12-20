/* ============================================================
   ui-lab/lab/main.ts — entrada da página do laboratório.

   Ordem (importa): 1) lê os parâmetros da URL; 2) baixa fixture e temas;
   3) zera e preenche o localStorage (tema, Tweaks, volume, fixos); 4)
   instala o `window.__TAURI__` falso; 5) põe a rota no hash; 6) importa o
   `src/main.tsx` de verdade; 7) espera a casca montar, roda o gesto da
   cena e escreve "LAB READY" no título (o capture.py espera por ele).

   Parâmetros (?chave=valor):
     shot      cena do catálogo (shots.ts); padrão home
     route     rota crua no lugar da cena (ex.: /album/X?artista=Y)
     state     normal | vazio | erro | carregando
     fx        synth | real (fixtures-real/, se existir)
     theme     nome do JSON em fixtures/themes ou fixtures-real/themes; none = sem tema (o :root claro)
     tweaks    ceo (ajustes do CEO) | default (sem kv-tweaks)
     bg        2d | webgl:<cena> (poeira=dust, relief, orbits, nebula, paint, riso, lorem, mandala, lava)
     track     apelido da fixture (default, long, white, dark, saturated, plain-lyrics, no-lyrics, lossy, hires) ou id; none = sem faixa
     play      playing | paused
     fftAt     segundo da gravação de FFT onde o replay começa (padrão 78)
     scale     sobrescreve o zoom do Tweaks
   ============================================================ */

import { installTauri, missing } from "./bus";
import { installMock, type LabData, type LabState } from "./mock";
import { seekFft } from "./feeds";
import { SHOTS, waitFor } from "./shots";
import { CEO_TWEAKS, CEO_STORAGE } from "./presets";

const P = new URLSearchParams(location.search);
const errors: string[] = [];
(window as any).__LAB_ERRORS__ = errors;

// Erro de console e exceção solta vão para a lista que o capture.py lê.
const origError = console.error.bind(console);
console.error = (...a: unknown[]) => {
  errors.push(a.map(fmt).join(" "));
  origError(...a);
};
window.addEventListener("error", (e) => errors.push(`exceção: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => errors.push(`promessa rejeitada sem catch: ${fmt(e.reason)}`));

function fmt(v: unknown): string {
  if (v instanceof Error) return `${v.message}`;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url);
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

async function loadThemes() {
  const themes: Record<string, any> = {};
  const index: any[] = [];
  for (const dir of ["/lab/fx/themes", "/lab/real/themes"]) {
    const idx = await getJson<any[]>(`${dir}/index.json`);
    for (const info of idx ?? []) {
      const key = info.filename.replace(/\.yaml$/, "");
      const th = await getJson<any>(`${dir}/${key}.json`);
      if (!th) continue;
      themes[key] = th;
      if (!index.some((i) => i.filename === info.filename)) index.push(info);
    }
  }
  return { themes, index };
}

async function boot() {
  const shotName = P.get("shot") ?? "home";
  const state = (P.get("state") ?? "normal") as LabState;
  const fx = P.get("fx") ?? "synth";
  const theme = P.get("theme") ?? "really-dark";
  const bg = P.get("bg");
  const track = P.get("track") ?? "default";

  const data = await getJson<LabData>(fx === "real" ? "/lab/real/data.json" : "/lab/fx/synth/data.json");
  if (!data) throw new Error(`[lab] fixture "${fx}" não encontrada (rode gen_fixtures.py / fetch_fixtures.py)`);
  const { themes, index } = await loadThemes();
  if (theme !== "none" && !themes[theme]) errors.push(`[lab] tema "${theme}" sem fixture; temas: ${Object.keys(themes).join(", ")}`);

  // localStorage: começa limpo em toda carga (captura determinística).
  localStorage.clear();
  sessionStorage.clear();
  // fx=real: os ajustes lidos agora do app (fetch_fixtures.py) no lugar do preset.
  const realLs = fx === "real" ? await getJson<Record<string, string>>("/lab/real/localstorage.json") : null;
  const baseTweaks = realLs?.["kv-tweaks"] ? JSON.parse(realLs["kv-tweaks"]) : CEO_TWEAKS;
  const baseStorage: Record<string, string> = realLs
    ? Object.fromEntries(Object.entries(realLs).filter(([k]) => k !== "kv-tweaks" && k !== "rustify-theme"))
    : CEO_STORAGE;
  if (P.get("tweaks") !== "default") {
    const tw: Record<string, unknown> = { ...baseTweaks };
    if (bg) {
      const [engine, scene] = bg.split(":");
      tw.bgEngine = engine === "webgl" ? "webgl" : "2d";
      if (scene) tw.bgScene = scene;
    }
    if (P.get("scale")) tw.scale = Number(P.get("scale"));
    localStorage.setItem("kv-tweaks", JSON.stringify(tw));
    for (const [k, v] of Object.entries(baseStorage)) localStorage.setItem(k, v);
  } else if (bg) {
    const [engine, scene] = bg.split(":");
    localStorage.setItem("kv-tweaks", JSON.stringify({ bgEngine: engine === "webgl" ? "webgl" : "2d", bgScene: scene ?? "dust" }));
  }
  if (theme !== "none") localStorage.setItem("rustify-theme", `${theme}.yaml`);
  // "Chegou esta semana": vista há 3 dias, então as chegadas da fixture aparecem como novas.
  localStorage.setItem("kv-home-arrivals-seen", String(Math.floor(Date.now() / 1000) - 3 * 86400));

  installTauri();
  const mock = installMock(data, { state, track, play: P.get("play") ?? "playing", themes, themeIndex: index });
  seekFft(Number(P.get("fftAt") ?? 78));
  // Stores do app para o --js: `const t = await __lab.store("toast")`. Mesmo
  // módulo que o app usa (o bundle tem um só de cada).
  const stores = import.meta.glob(["../../../src/store/*.ts", "!../../../src/store/*.test.ts"]);
  const store = async (name: string) => {
    const load = stores[`../../../src/store/${name}.ts`];
    if (!load) throw new Error(`[lab] store desconhecido: ${name}; há: ${Object.keys(stores).map((k) => k.split("/").pop()).join(", ")}`);
    return load();
  };
  (window as any).__lab = { data, mock, missing, errors, store };

  const shot = SHOTS[shotName];
  if (!shot && !P.get("route")) throw new Error(`[lab] cena desconhecida: ${shotName}; cenas: ${Object.keys(SHOTS).join(", ")}`);
  const current = mock.startId ? data.tracks.find((t) => t.id === mock.startId) ?? null : null;
  const ctx = { data, current };
  location.hash = P.get("route") ?? shot.route(ctx);

  // src/main.tsx é script (sem export): o import roda o dispatcher de plataforma.
  // @ts-expect-error o arquivo não é módulo para o tsc; para o Vite é.
  await import("../../../src/main");
  await waitFor("#rustify-app", 15000);
  await waitFor(".playerbar, .pb, footer", 15000).catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
  if (shot?.act && !P.get("route")) {
    try {
      await shot.act(ctx);
    } catch (e) {
      errors.push(`[lab] gesto da cena "${shotName}" falhou: ${fmt(e)}`);
    }
  }
  document.title = "LAB READY";
}

boot().catch((e) => {
  errors.push(`[lab] boot falhou: ${fmt(e)}`);
  document.title = "LAB READY";
});
