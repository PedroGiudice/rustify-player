/* ============================================================
   Dock.tsx — rodapé persistente do handoff: barra de progresso
   fina + mini player + tabbar.

   Gestos portados do protótipo: arrastar o mini na horizontal =
   prev/next, arrastar pra cima ou tocar = abre o Now Playing.

   O tabbar tem 4 abas (o protótipo tinha 5): Crate saiu junto com
   a tela, que não existe no v0. Settings saiu do tabbar (já vive
   no header da Home) e a Queue entrou no lugar (CMR-213).
   ============================================================ */

import { For, Index, Show, createEffect, onCleanup } from "solid-js";
import { Cover } from "./Cover";
import { Icon } from "../icons";
import { activeTab, baseRoute, navigate, openNowPlaying } from "../nav";
import { current, next, pb, previous, queueContextId, queueOrigin, shuffleAll, toggle, tracks } from "../store";
import { originLabel, originSrc } from "../derive";
import { reducedMotion, scrollBehavior } from "../motion";
import { frames } from "../frameClock";
import { subscribeFft } from "../bg/spectrum";
import { createSwapKey } from "../../lib/motion";
import { lastPlayed, resumeLast } from "../quickPlay";

const TAB_DEFS: Array<{ path: string; label: string; icon: () => any }> = [
  { path: "/home", label: "Início", icon: Icon.home },
  { path: "/search", label: "Buscar", icon: Icon.search },
  { path: "/library", label: "Biblioteca", icon: Icon.library },
  { path: "/queue", label: "Fila", icon: Icon.queue },
];

/** Sobe a tela corrente ao topo (a .view é o scroller do shell). */
function scrollViewToTop() {
  const view = document.querySelector<HTMLElement>(".view");
  if (!view) return;
  if (typeof view.scrollTo === "function") view.scrollTo({ top: 0, behavior: scrollBehavior() });
  else view.scrollTop = 0;
}

/** Tocar a aba JÁ ativa, na raiz dela, sobe ao topo (mobile-4): navigate()
 *  não faz nada quando o hash já é o alvo, e o toque morria. Numa sub-rota
 *  (pasta, álbum…) a aba continua levando de volta à raiz. */
function onTab(path: string) {
  if (baseRoute().path === path) scrollViewToTop();
  else navigate(path);
}

/** Altura (fração de 14 px) de cada barra em repouso e o teto. */
const VU_REST = 0.22;
const VU_GAIN = 1.25;

/** As quatro barras a partir das três bandas: grave, médio-grave, médio,
    agudo. Puro e determinístico (A56): o mesmo quadro dá a mesma altura. */
export function vuLevels(low: number, mid: number, high: number): number[] {
  const v = [low, (low + mid) / 2, mid, high];
  return v.map((x) => Math.max(VU_REST, Math.min(1, VU_REST + Math.max(0, x) * VU_GAIN)));
}

/** Constante de tempo (ms) da subida e da queda das barras: o papel que a
    transição CSS de 120 ms fazia (em 120 ms cobre ~93 % do caminho). */
const VU_TAU_MS = 45;
/** Mais perto do alvo que isto, a barra chegou: encosta e para. */
const VU_EPS = 0.004;

/** Um passo das barras em direção ao alvo, independente da taxa de quadros
    (30 ou 60 por segundo dão o mesmo movimento). Com reduzir movimento, salta.
    Devolve `true` enquanto alguma barra ainda não chegou. */
export function stepVu(cur: number[], target: number[], dtMs: number, reduced: boolean): boolean {
  const k = reduced ? 1 : 1 - Math.exp(-dtMs / VU_TAU_MS);
  let moving = false;
  for (let i = 0; i < cur.length; i++) {
    const d = target[i] - cur[i];
    if (Math.abs(d) <= VU_EPS) {
      cur[i] = target[i];
      continue;
    }
    cur[i] += d * k;
    if (Math.abs(target[i] - cur[i]) > VU_EPS) moving = true;
    else cur[i] = target[i];
  }
  return moving;
}

/** VU do mini: lê o MESMO feed de FFT do fundo (sem timer próprio) e pinta
    por transform, sem re-render do Solid. Pausado, repousa e não ouve.

    O FFT só guarda o ALVO; quem desenha é o quadro do relógio do celular
    (frameClock.ts), o mesmo do fundo. Sem transição CSS de propósito: ela
    era reescrita 25 vezes por segundo, nunca terminava, e o compositor
    redesenhava a tela a 120 Hz por causa de quatro barras de 2 px (medido
    no S24 em 20/12/2026: ~175 mA). Barra parada não pede quadro. */
function Vu() {
  const bars: HTMLElement[] = [];
  const REST = [VU_REST, VU_REST, VU_REST, VU_REST];
  const cur = [...REST];
  const shown = [VU_REST, VU_REST, VU_REST, VU_REST];
  let target = REST;
  let frameId = 0;
  let lastMs = 0;

  const frame = (nowMs: number) => {
    frameId = 0;
    const dt = lastMs > 0 ? Math.min(100, Math.max(0, nowMs - lastMs)) : 1000 / 60;
    lastMs = nowMs;
    const moving = stepVu(cur, target, dt, reducedMotion());
    for (let i = 0; i < bars.length; i++) {
      const el = bars[i];
      if (!el || cur[i] === shown[i]) continue;
      shown[i] = cur[i];
      el.style.transform = `scaleY(${cur[i].toFixed(3)})`;
    }
    if (moving) frameId = frames.request(frame);
    else lastMs = 0;
  };
  const wake = () => {
    if (frameId === 0) frameId = frames.request(frame);
  };

  const un = subscribeFft((low, mid, high) => {
    if (!pb.isPlaying) return;
    target = vuLevels(low, mid, high);
    wake();
  });
  createEffect(() => {
    if (!pb.isPlaying) {
      target = REST;
      wake();
    }
  });
  onCleanup(() => {
    un();
    if (frameId !== 0) frames.cancel(frameId);
  });
  return (
    <div class="vu" aria-hidden="true">
      <Index each={[0, 1, 2, 3]}>
        {(_, i) => <i ref={(el) => (bars[i] = el)} style={{ transform: `scaleY(${VU_REST})` }} />}
      </Index>
    </div>
  );
}

export function Dock() {
  // Título e artista do mini trocam por subida de 3 px fora de rajada (A61).
  const swap = createSwapKey(() => current()?.id ?? null);
  const progress = () => (pb.durationMs > 0 ? Math.min(1, pb.positionMs / pb.durationMs) : 0);

  // Gestos do mini (porte do protótipo)
  let sx = 0, sy = 0, st = 0;
  /** Último pointerup no mini: o click que o navegador dispara logo depois é
   *  eco do gesto (tap ou swipe), não uma segunda intenção. */
  let lastUp = 0;
  const onDown = (e: PointerEvent) => {
    sx = e.clientX; sy = e.clientY; st = Date.now();
  };
  /* O navegador pode assumir o toque (pointercancel) e nunca mandar o
     pointerup; o mini tem touch-action: none para os dois eixos serem do
     JS, e o cancel zera o gesto (A58). */
  const onCancel = () => {
    st = 0;
  };
  const onUp = (e: PointerEvent) => {
    lastUp = Date.now();
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!st || Date.now() - st > 600) return;
    st = 0;
    if (Math.abs(dx) > 44 && Math.abs(dx) > Math.abs(dy)) {
      void (dx < 0 ? next() : previous());
      return;
    }
    if (dy < -40 && Math.abs(dy) > Math.abs(dx)) {
      openNowPlaying();
      return;
    }
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && !(e.target as HTMLElement).closest("button.iconbtn")) {
      openNowPlaying();
    }
  };
  /* Caminho sem ponteiro (mobile-20): teclado e ativação do TalkBack, que
     chega como click sem gesto antes. Com gesto, o onUp já decidiu. */
  const onInfoClick = () => {
    if (Date.now() - lastUp < 700) return;
    openNowPlaying();
  };
  const onInfoKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    openNowPlaying();
  };

  return (
    <div class="dock">
      <div class="prog">
        <i style={{ width: `${progress() * 100}%` }} />
      </div>
      <Show
        when={current()}
        fallback={
          /* Vazio com saída (A64): continuar a última e tudo em aleatório,
             no lugar dos botões de tocar e próxima. */
          <div class="mini">
            <div class="cov" style={{ background: "var(--tone-paper)", "border-color": "var(--tone-paper-b)" }}>
              <Icon.note />
            </div>
            <div class="info" style={{ flex: 1, "min-width": 0 }}>
              <div class="tt" style={{ color: "var(--t3)" }}>Nada tocando</div>
              <div class="ts">
                <span>{lastPlayed() ? `continuar: ${lastPlayed()!.title}` : "escolha uma faixa"}</span>
              </div>
            </div>
            <Show when={lastPlayed()}>
              {(t) => (
                <button class="iconbtn" aria-label={`Continuar ${t().title}`} onClick={resumeLast}>
                  <Icon.play />
                </button>
              )}
            </Show>
            <Show when={tracks().length > 0}>
              <button class="iconbtn" aria-label="Tudo em aleatório" onClick={() => void shuffleAll()}>
                <Icon.shuffle />
              </button>
            </Show>
          </div>
        }
      >
        {(t) => (
          <div class="mini" onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={onCancel}>
            <Cover path={t().album_cover_path} seed={t().id} />
            <div
              class="info"
              style={{ flex: 1, "min-width": 0 }}
              role="button"
              tabindex="0"
              attr:data-swap={swap()}
              aria-label={`Abrir a tela da faixa tocando: ${t().title}`}
              onClick={onInfoClick}
              onKeyDown={onInfoKey}
            >
              <div class="tt">{t().title}</div>
              <div class="ts">
                <span class="srcbadge" attr:data-src={originSrc(queueOrigin(), queueContextId())}>
                  {originLabel(queueOrigin(), queueContextId())}
                </span>
                <span>{t().artist_name ?? "—"}</span>
              </div>
            </div>
            <Vu />
            <button
              class="iconbtn"
              aria-label={pb.isPlaying ? "Pausar" : "Tocar"}
              onClick={(e) => {
                e.stopPropagation();
                void toggle();
              }}
            >
              <Show when={pb.isPlaying} fallback={<Icon.play />}>
                <Icon.pause />
              </Show>
            </button>
            <button
              class="iconbtn"
              aria-label="Próxima"
              onClick={(e) => {
                e.stopPropagation();
                void next();
              }}
            >
              <Icon.next />
            </button>
          </div>
        )}
      </Show>
      <nav class="tabbar" aria-label="Navegação principal">
        <For each={TAB_DEFS}>
          {(tab) => (
            <button
              class="tab"
              attr:data-on={activeTab() === tab.path ? "" : undefined}
              aria-current={activeTab() === tab.path ? "page" : undefined}
              onClick={() => onTab(tab.path)}
            >
              <tab.icon />
              <span>{tab.label}</span>
            </button>
          )}
        </For>
      </nav>
    </div>
  );
}
