/* ============================================================
   App.tsx — Shell do redesign Extractor Lab.

   Mantemos a Titlebar custom porque `tauri.conf.json` define
   `decorations: false` (precisamos dos drag-region + botoes
   minimize/maximize/close).

   Background animado é GLOBAL ao app: mora aqui (.app-bg),
   monta o canvas UMA vez e nunca remonta. Só o data-mode do
   wrapper recomputa em mudança de rota — "focused" quando o
   user está em /now-playing (ou cinema mode), "ambient" caso
   contrário. Animação persiste entre navegações. No 2D o
   ambient é filter CSS no wrapper; no WebGL o mesmo modo vai
   por prop ao GlBackground e o motor desfoca na GPU. O quanto
   desfoca é o knob Desfoque do Tweaks (bgBlur) nos dois.

   Atalhos globais: N (now playing), H (home), L (library), Esc
   (sai do cinema mode). Demais atalhos (Q, F, [, ], Ctrl/Cmd+K)
   vivem nos componentes responsaveis.
   ============================================================ */

import { createMemo, createSignal, ErrorBoundary, lazy, onCleanup, onMount, Show, Suspense } from "solid-js";
import { Titlebar } from "./components/Titlebar";
import { Sidebar } from "./components/Sidebar";
import { PlayerBar } from "./components/PlayerBar";
import { CommandPalette } from "./components/CommandPalette";
import { QueueDrawer } from "./components/QueueDrawer";
import { TrackContextMenu } from "./components/TrackContextMenu";
import { MoveToPlaylistDialog } from "./components/MoveToPlaylistDialog";
import { SelectionBar } from "./components/SelectionBar";
import { applyMovedReport, closeMoveDialog } from "./store/moveDialog";
import { EmptyState } from "./components/EmptyState";
import { Toast } from "./components/Toast";
import { onTracksMoved } from "./tauri";
import { SpectrumCanvas } from "./components/SpectrumCanvas";
import { RouterView, navigate, route } from "./router";
import { Tweaks } from "./views/Tweaks";
// Painel Tweaks (Solid). loadTweaks aplica state salvo antes do render
// pra evitar flash; o componente <Tweaks/> renderiza via Portal e
// reage ao evento "toggle-tweaks" disparado pela sidebar.
import { loadTweaks, tweaks } from "./store/tweaks";
import { glEngineWanted, glStatus } from "./gl/meta";
import { isTypingContext } from "./lib/keyboard";
import { hasEscLayer } from "./lib/escLayers";

// O motor WebGL2 (gl/engine.ts + cenas) só entra no processo se o
// usuário ligar o fundo WebGL no Tweaks (ou a medição de cenas rodar) —
// dynamic import mantém o boot do fundo 2D do tamanho que sempre foi. O
// chunk fica no disco (app local), então a primeira troca não depende
// de rede.
const GlBackground = lazy(async () => ({
  default: (await import("./components/GlBackground")).GlBackground,
}));

export default function App() {
  // Aplica preferencias de fonte/zoom o quanto antes — evita flash de fonte padrao.
  loadTweaks();

  // Cinema mode é um signal local pra o data-mode do bg poder
  // reagir junto com a rota. App.tsx é o único lugar que escreve.
  const [cinema, setCinema] = createSignal(false);

  // ── Reatividade do bg ─────────────────────────────────────
  // Único bit reativo do background: o data-mode do wrapper.
  // O canvas em si não depende disso — continua rodando rAF.
  const bgMode = createMemo<"focused" | "ambient">(() =>
    cinema() || route().path === "/now-playing" ? "focused" : "ambient"
  );

  // "Mover para playlist…" (CMR-298): o backend emite um evento por lote;
  // a fila passa aos ids novos e as views da biblioteca recarregam.
  onMount(() => {
    const un = onTracksMoved(applyMovedReport);
    onCleanup(() => { void un.then((f) => f()); });
  });

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingContext(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "n") { e.preventDefault(); navigate("/now-playing"); }
      else if (k === "h") { e.preventDefault(); navigate("/home"); }
      else if (k === "l") { e.preventDefault(); navigate("/library"); }
      else if (e.key === "Escape") {
        // Esc de overlay (fila, menu, Tweaks, ⌘K, seletor do Crate) ou de
        // controle focado não sai do cinema no mesmo toque: consumido ou
        // com camada aberta na pilha (lib/escLayers), qualquer que seja a
        // ordem em que os listeners do window rodam.
        if (e.defaultPrevented || hasEscLayer()) return;
        // Sai pelo mesmo evento do botão: o listener abaixo grava o estado
        // e o NowPlaying, que espelha o cinema pelo evento, acompanha.
        if (cinema()) {
          window.dispatchEvent(new CustomEvent<boolean>("rustify:cinema", { detail: false }));
        }
      }
    };
    window.addEventListener("keydown", onKey);

    // Cinema mode toggle vem de NowPlaying.tsx via custom event —
    // o estado canônico vive aqui pra o bgMode poder reagir.
    const onCinemaToggle = (e: Event) => {
      const next = (e as CustomEvent<boolean>).detail;
      setCinema(next);
      const app = document.getElementById("rustify-app");
      app?.setAttribute("data-cinema", next ? "true" : "false");
      // No cinema o CSS some com a chrome só por opacity: sem inert o Tab
      // parava nos sliders de seek e volume invisíveis e as setas mudavam
      // faixa e volume sem retorno visual.
      app?.querySelectorAll(":scope > .titlebar, :scope > .sidebar, :scope > .playerbar")
        .forEach((el) => el.toggleAttribute("inert", next));
    };
    window.addEventListener("rustify:cinema", onCinemaToggle);

    onCleanup(() => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("rustify:cinema", onCinemaToggle);
    });
  });

  return (
    <div class="app" id="rustify-app" data-cinema="false">
      {/* Background global — UMA instância pro app inteiro. O motor
          vem do Tweaks; se o WebGL falhar em montar, glStatus.ok vira
          false e o 2D reassume sem o usuário ficar no escuro. */}
      {/* --bg-blur: o knob Desfoque do Tweaks para o ambient do 2D (o
          WebGL lê o store direto). Gravada AQUI, não no :root: assim só
          o canvas reestila quando o slider anda. */}
      <div
        class="app-bg"
        data-mode={bgMode()}
        style={{ "--bg-blur": `${tweaks().bgBlur}px` }}
        aria-hidden="true"
      >
        <Show
          when={glEngineWanted(tweaks().bgEngine) && glStatus().ok !== false}
          fallback={<SpectrumCanvas />}
        >
          <Suspense fallback={<SpectrumCanvas />}>
            <GlBackground mode={bgMode()} />
          </Suspense>
        </Show>
      </div>

      <Titlebar />
      <Sidebar />
      <main class="main">
        <RouterView />
      </main>
      <SelectionBar />
      <PlayerBar />
      <CommandPalette />
      <QueueDrawer />
      <Tweaks />
      <TrackContextMenu />
      {/* O diálogo de mover tem limite próprio: se ele quebrar, some com um
          aviso, sem levar a tela junto (a barra do player fica de fora). */}
      <ErrorBoundary
        fallback={(err, reset) => {
          console.error("[mover] o diálogo falhou:", err);
          return (
            <div class="view-crash view-crash--float">
              <EmptyState
                tone="erro"
                compact
                title="O diálogo de mover falhou."
                text="Confira na playlist de destino o que já foi movido antes de tentar de novo."
                actions={[{ label: "Fechar", onClick: () => { closeMoveDialog(); reset(); } }]}
              />
            </div>
          );
        }}
      >
        <MoveToPlaylistDialog />
      </ErrorBoundary>
      <Toast />
    </div>
  );
}
