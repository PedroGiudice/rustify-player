/* ============================================================
   ui-lab-mobile/lab/main.ts — entrada da página do laboratório do CELULAR.

   Ordem (importa): 1) o CSS do app do celular entra pela entrada do lab
   (imports abaixo), então já está na página antes de qualquer script;
   2) lê os parâmetros; 3) amplia as fontes (textzoom.ts), ANTES de o app
   montar; 4) zera o localStorage e aplica o preparo da cena; 5) instala
   o `window.__TAURI__` falso e o mock do celular; 6) põe a rota no hash;
   7) importa o `src/main.tsx` de verdade (que monta a interface do
   celular porque o user agent diz "Android"); 8) espera a casca, roda o
   gesto da cena e escreve "LAB READY" no título.

   Parâmetros (?chave=valor):
     shot     cena do catálogo (shots.ts); padrão home
     route    rota crua no lugar da rota da cena (ex.: /folder/Trance)
     state    normal | vazio | erro | carregando
     fs       escala da fonte do sistema: 1 (padrão), 1.5 (S24 do dono), 1.3, 2…
     fsmode   all (padrão: todo texto) | tokens (só os sete --fs-*)
     track    apelido da fixture (default, long, lossy, plain-lyrics, no-lyrics…)
              ou id; none = nada tocando
     play     playing | paused
     origin   playlist (padrão) | album_seq | station | autoplay | repeat | manual
     fail     comandos que rejeitam, separados por vírgula
     pend     comandos que ficam pendentes
     q, row, upd  usados por cenas (termo da busca, linha do toque longo,
              estado da atualização)

   A ordem dos imports de CSS repete a do MobileApp.tsx (fontes, tokens,
   app): o Vite põe cada módulo uma vez só no bundle.
   ============================================================ */

import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/inter/latin-ext-400.css";
import "@fontsource/inter/latin-ext-500.css";
import "@fontsource/fraunces/latin-600.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "../../../src/mobile/styles/tokens.css";
import "../../../src/mobile/styles/app.css";

import tauriConf from "../../../src-tauri/tauri.conf.json";
import { installTauri, missing } from "../../ui-lab/lab/bus";
import { installMobileMock, type MState, type SynthData } from "./mock";
import { applyTextZoom, type ZoomMode } from "./textzoom";
import { audit } from "./audit";
import { SHOTS, sleep, waitFor } from "./shots";
import type { Shot } from "./shots";

const P = new URLSearchParams(location.search);
const errors: string[] = [];
(window as any).__LAB_ERRORS__ = errors;

function fmt(v: unknown): string {
  if (v instanceof Error) return v.message;
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const origError = console.error.bind(console);
console.error = (...a: unknown[]) => {
  errors.push(a.map(fmt).join(" "));
  origError(...a);
};
window.addEventListener("error", (e) => errors.push(`exceção: ${e.message} @ ${e.filename}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => errors.push(`promessa rejeitada sem catch: ${fmt(e.reason)}`));

async function boot() {
  if (!/Android/i.test(navigator.userAgent)) {
    throw new Error("o user agent não diz Android: o src/main.tsx montaria o desktop (use o capture.mjs ou o modo de dispositivo do navegador)");
  }
  const shotName = P.get("shot") ?? "home";
  const shot = (SHOTS as Record<string, Shot>)[shotName];
  if (!shot) throw new Error(`cena desconhecida: ${shotName}; cenas: ${Object.keys(SHOTS).join(", ")}`);
  const param = (k: string, def: string) => P.get(k) ?? shot.params?.[k] ?? def;

  const zoom = applyTextZoom(Number(P.get("fs") ?? 1), (P.get("fsmode") ?? "all") as ZoomMode);

  const res = await fetch("/lab/fx/synth/data.json");
  if (!res.ok) throw new Error("fixture não encontrada em /lab/fx/synth/data.json (scripts/ui-lab/fixtures/synth)");
  const data = (await res.json()) as SynthData;

  // Captura determinística: começa limpo em toda carga.
  localStorage.clear();
  sessionStorage.clear();
  // Sem isto o boot consulta a atualização 4 s depois e solta um toast.
  localStorage.setItem("kv-mobile-upd-check", String(Date.now()));
  shot.pre?.();

  installTauri();
  const mock = installMobileMock(data, {
    state: param("state", "normal") as MState,
    track: param("track", "default"),
    play: param("play", "playing") as "playing" | "paused",
    origin: param("origin", "playlist"),
    fail: (P.get("fail") ?? "").split(",").filter(Boolean),
    pend: (P.get("pend") ?? "").split(",").filter(Boolean),
    version: (tauriConf as { version: string }).version,
  });
  const ctx = { mock, track: mock.current() ?? mock.tracks[0] ?? null, P };
  (window as any).__lab = { mock, missing, errors, zoom, audit, shot: shotName, pages: shot.pages ?? 0 };

  location.hash = P.get("route") ?? shot.route(ctx);

  // As fontes entram ANTES do app montar. A letra do Now Playing mede a
  // posição da linha ativa uma vez por linha; medida com a fonte reserva (mais
  // larga, quebra mais) a linha ativa saía fora do lugar na foto.
  const faces = [
    "400 13px Inter", "500 13px Inter", "600 13px Inter", "700 13px Inter",
    "600 22px Fraunces", "400 11px 'JetBrains Mono'", "500 11px 'JetBrains Mono'",
  ];
  await Promise.all(faces.map((f) => document.fonts.load(f, "Aáçãõ ž").catch(() => [])));

  // src/main.tsx é script (sem export): o import roda o dispatcher de plataforma.
  // @ts-expect-error o arquivo não é módulo para o tsc; para o Vite é.
  await import("../../../src/main");
  await waitFor(".device .dock", 15000);
  // O boot do store termina quando ele publica o gancho de teste; no estado
  // "carregando" isso nunca acontece, e a foto é justamente essa.
  const t0 = performance.now();
  while (!(window as any).__mobileStore && performance.now() - t0 < 2500) await sleep(50);
  await document.fonts.ready;
  await sleep(500);
  if (shot.act) {
    try {
      await shot.act(ctx);
    } catch (e) {
      errors.push(`[lab] gesto da cena "${shotName}" falhou: ${fmt(e)}`);
    }
  }
  await document.fonts.ready;
}

boot()
  .catch((e) => errors.push(`[lab] boot falhou: ${fmt(e)}`))
  .finally(() => (document.title = "LAB READY"));
