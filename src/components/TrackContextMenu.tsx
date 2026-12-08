// src/components/TrackContextMenu.tsx — menu de contexto de faixa (right-click).
// Reintroduz o antigo showTrackMenu (era src/js/components/context-menu.js,
// morto na migração pra Solid) como componente Solid reativo. Singleton
// montado UMA vez no App; o estado vive em store/contextMenu.
//
// Backend 100% compartilhado — mesmas funções que o CommandPalette usa:
//   setQueue / enqueueNext / enqueueEnd / shuffleQueue (store/player)
//   libToggleLike / libIsLiked (tauri)  ·  navigate (router)
// Zero comando Tauri novo.
//
// Teclado (A35): aberto pela tecla Menu, Shift+F10 ou Enter no "More", ancora
// no gatilho e o foco vai ao primeiro item; ↑/↓ andam (com volta), Home/End
// vão às pontas, Tab e Esc fecham e o foco volta ao gatilho. Pelo ponteiro, o
// foco fica no próprio menu (as setas funcionam, sem anel aceso).
import { Show, createSignal, createEffect, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { trackMenu, closeTrackMenu } from "../store/contextMenu";
import { pushEscLayer } from "../lib/escLayers";
import { rememberFocus } from "../lib/focusReturn";
import { libToggleLike, libIsLiked } from "../tauri";
import type { Track } from "../tauri";
import {
  setQueue, enqueueNext, enqueueEnd, enqueueNextMany, enqueueEndMany, shuffleQueue, player, setLiked,
} from "../store/player";
import { playTrack } from "./PlayerBar";
import { navigate } from "../router";
import { albumHref } from "../lib/albumRoute";
import { openMoveDialog } from "../store/moveDialog";
import { clearSelection } from "../store/selection";
import { moveLabel } from "../lib/selection";
import { Icon, ICONS } from "./Icon";
import { failNotice } from "../lib/failNotice";
import { refuseFromRadio } from "../lib/radioRefusal";
import { currentSession } from "../store/radioSession";

// Recusa com escopo (B9).
const ICON_NEVER_RADIO = ICONS.radioOff;
const ICON_OFF_STATION = ICONS.offStation;

/** A faixa veio da station que está tocando? (está na fila de uma station
    com rodada ativa). Só então "Não tocar nesta station" faz sentido. */
export function stationOf(trackId: string): { id: string; name?: string } | null {
  const sid = currentSession().stationId;
  if (player.queueSource?.kind !== "station" || !sid) return null;
  if (!player.queue.some((t) => t.id === trackId)) return null;
  return { id: sid, name: player.queueSource.name };
}

const EDGE = 8;

/** Zoom do Tweaks no <html>. As medidas (evento, getBoundingClientRect,
    innerWidth) vêm na escala da tela; o left/top do menu, que mora dentro
    do <html> com zoom, é multiplicado por ele. Sem dividir, com o zoom 1,1
    do dono o menu abria 10% à direita e abaixo do clique e a virada perto
    da borda caía fora da janela (medido no ui-lab, 08/12/2026). */
export function rootZoom(): number {
  const z = parseFloat(getComputedStyle(document.documentElement).zoom || "1");
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/** Onde o menu abre. Sem espaço embaixo (ou à direita), vira para o outro
    lado do ponto de abertura, como o menu do sistema: pelo "Mais opções" da
    barra do player, encostar o menu na borda punha a lista por cima do
    próprio botão e do cursor. Pelo teclado, sobe acima do gatilho. Só
    quando nem o outro lado cabe, encosta na borda. */
export function placeMenu(
  st: Pick<import("../store/contextMenu").TrackMenuState, "x" | "y" | "anchor">,
  w: number, h: number, vw: number, vh: number,
): { x: number; y: number } {
  let x = st.x;
  if (x + w > vw - EDGE) {
    x = !st.anchor && st.x - w >= EDGE ? st.x - w : Math.max(EDGE, vw - w - EDGE);
  }
  let y = st.y;
  if (y + h > vh - EDGE) {
    const flipTop = st.anchor ? st.anchor.top - h - 4 : st.y - h;
    y = flipTop >= EDGE ? flipTop : Math.max(EDGE, vh - h - EDGE);
  }
  return { x, y };
}

export function TrackContextMenu() {
  let menuEl: HTMLDivElement | undefined;
  const [liked, setLikedLocal] = createSignal(false);
  const [pos, setPos] = createSignal<{ x: number; y: number }>({ x: 0, y: 0 });

  // Ao abrir: posiciona, pré-busca o estado de like, e reposiciona com clamp
  // ao viewport após o paint (pra não vazar pela borda). Ancorado no gatilho
  // (teclado) e sem espaço embaixo, abre para cima do gatilho.
  createEffect(() => {
    const st = trackMenu();
    if (!st) return;
    const z = rootZoom();
    setPos({ x: st.x / z, y: st.y / z });
    if (st.track.id) {
      libIsLiked(st.track.id).then(setLikedLocal).catch(() => setLikedLocal(false));
    } else {
      setLikedLocal(false);
    }
    const focusRet = rememberFocus(() => st.returnTo);
    onCleanup(() => focusRet.restore({ within: menuEl }));
    requestAnimationFrame(() => {
      if (!menuEl || trackMenu() !== st) return;
      const r = menuEl.getBoundingClientRect();
      const p = placeMenu(st, r.width, r.height, window.innerWidth, window.innerHeight);
      setPos({ x: p.x / z, y: p.y / z });
      if (st.anchor) items()[0]?.focus();
      else menuEl.focus({ preventScroll: true });
    });
  });

  const items = () => Array.from(menuEl?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);

  const onMenuKey = (e: KeyboardEvent) => {
    const list = items();
    if (list.length === 0) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = i < 0 ? 0 : (i + 1) % list.length;
    else if (e.key === "ArrowUp") next = i < 0 ? list.length - 1 : (i - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else if (e.key === "Tab") { e.preventDefault(); closeTrackMenu(); return; }
    else return;
    e.preventDefault();
    list[next].focus();
  };

  // Dismiss em click-outside / Esc — listeners só enquanto aberto.
  createEffect(() => {
    if (!trackMenu()) return;
    const onDown = (ev: PointerEvent) => {
      if (menuEl && !menuEl.contains(ev.target as Node)) closeTrackMenu();
    };
    // Esc pela pilha única (lib/escLayers): o menu é a camada de cima, fecha
    // antes da fila e do Tweaks, e o App não sai do cinema no mesmo toque.
    onCleanup(pushEscLayer(closeTrackMenu));
    // rAF: impede que o mesmo gesto que abriu o menu o feche imediatamente.
    const raf = requestAnimationFrame(() => {
      document.addEventListener("pointerdown", onDown, { capture: true });
    });
    onCleanup(() => {
      cancelAnimationFrame(raf);
      document.removeEventListener("pointerdown", onDown, { capture: true });
    });
  });

  const doPlay = () => {
    const st = trackMenu(); if (!st) return;
    if (st.onPlay) st.onPlay();
    else { setQueue([st.track], 0); playTrack(st.track); }
    closeTrackMenu();
  };

  // Inicia na faixa clicada e embaralha o resto da lista da view.
  const doShuffle = () => {
    const st = trackMenu(); if (!st || !st.list) return;
    const idx = Math.max(0, st.list.findIndex((t) => t.id === st.track.id));
    setQueue(st.list, idx, "curated");
    shuffleQueue();              // mantém a clicada em [0], embaralha o resto
    playTrack(st.track);
    closeTrackMenu();
  };

  const doPlayNext = () => {
    const st = trackMenu(); if (!st) return;
    enqueueNext(st.track); closeTrackMenu();
  };

  const doAddQueue = () => {
    const st = trackMenu(); if (!st) return;
    enqueueEnd(st.track); closeTrackMenu();
  };

  // Like NÃO fecha o menu — dá feedback imediato (label/ícone alternam).
  // Falha avisa pelo failNotice (B5) com Tentar de novo; o retry age na
  // MESMA faixa, mesmo com o menu já fechado.
  const toggleLikeOf = async (track: Track, wasLiked: boolean) => {
    try {
      const now = await libToggleLike(track.id);
      if (trackMenu()?.track.id === track.id) setLikedLocal(now);
      if (player.currentTrack?.id === track.id) setLiked(now); // sincroniza PlayerBar
    } catch (err) {
      failNotice(
        `Não consegui ${wasLiked ? "descurtir" : "curtir"} “${track.title || "faixa"}”.`,
        err,
        () => { void toggleLikeOf(track, wasLiked); },
      );
    }
  };
  const doToggleLike = () => {
    const st = trackMenu(); if (!st || !st.track.id) return;
    void toggleLikeOf(st.track, liked());
  };

  // Recusa com escopo (B9): fecha o menu; o aviso traz Desfazer.
  const doRefuse = (scope: "never" | "station") => {
    const st = trackMenu(); if (!st || !st.track.id) return;
    const station = scope === "station" ? stationOf(st.track.id) : null;
    if (scope === "station" && !station) return;
    closeTrackMenu();
    void refuseFromRadio(st.track, scope, station ?? undefined);
  };

  // Fecha ANTES de abrir o diálogo: o foco volta ao gatilho primeiro e o
  // diálogo o guarda como "quem me abriu" (senão guardaria o item do menu,
  // que some, e o foco cairia no <body> ao fechar o Mover).
  const doMove = () => {
    const st = trackMenu(); if (!st || !st.track.id) return;
    const tracks = multi() ?? [st.track];
    closeTrackMenu();
    openMoveDialog(tracks);
  };

  // Seleção múltipla: o menu age sobre as N faixas, não só sobre a clicada.
  const multi = () => {
    const sel = trackMenu()?.selection;
    return sel && sel.length > 1 ? sel : null;
  };
  const doPlayNextMulti = () => {
    const sel = multi(); if (!sel) return;
    if (enqueueNextMany(sel) > 0) clearSelection();
    closeTrackMenu();
  };
  const doAddQueueMulti = () => {
    const sel = multi(); if (!sel) return;
    if (enqueueEndMany(sel) > 0) clearSelection();
    closeTrackMenu();
  };

  const goAlbum = () => {
    const st = trackMenu(); if (!st?.track.album_title) return;
    navigate(albumHref(st.track.album_title, st.track.artist_name));
    closeTrackMenu();
  };

  const goArtist = () => {
    const st = trackMenu(); if (!st?.track.artist_name) return;
    navigate(`/artist/${encodeURIComponent(st.track.artist_name)}`);
    closeTrackMenu();
  };

  return (
    <Show when={trackMenu()}>
      {(st) => (
        <Portal mount={document.body}>
          <div
            class="track-ctx-menu"
            ref={menuEl}
            style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
            role="menu"
            aria-label={multi() ? `Ações de ${multi()!.length} faixas` : `Ações de ${st().track.title || "faixa"}`}
            tabIndex={-1}
            onKeyDown={onMenuKey}
          >
            <Show when={multi()} fallback={
              <>
            <button class="track-ctx-menu__item" type="button" onClick={doPlay} role="menuitem" tabIndex={-1}>
              <Icon name={ICONS.play} size={14} /><span>Tocar</span>
            </button>
            <Show when={(st().list?.length ?? 0) > 1}>
              <button class="track-ctx-menu__item" type="button" onClick={doShuffle} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.shuffle} size={14} /><span>Aleatório</span>
              </button>
            </Show>
            <button class="track-ctx-menu__item" type="button" onClick={doPlayNext} role="menuitem" tabIndex={-1}>
              <Icon name={ICONS.next} size={14} /><span>Tocar a seguir</span>
            </button>
            <button class="track-ctx-menu__item" type="button" onClick={doAddQueue} role="menuitem" tabIndex={-1}>
              <Icon name={ICONS.queue} size={14} /><span>Adicionar à fila</span>
            </button>

            <div class="track-ctx-menu__sep" />
            <button class="track-ctx-menu__item" type="button" onClick={doToggleLike} role="menuitem" tabIndex={-1}>
              <span class="track-ctx-menu__icon" data-liked={liked() ? "true" : "false"}>
                <Icon name={liked() ? ICONS.heartFilled : ICONS.heart} size={14} />
              </span>
              <span>{liked() ? "Descurtir" : "Curtir"}</span>
            </button>

            <button class="track-ctx-menu__item" type="button" onClick={doMove} role="menuitem" tabIndex={-1}>
              <Icon name={ICONS.moveTo} size={14} /><span>Mover para playlist…</span>
            </button>

            <Show when={st().track.id}>
              <div class="track-ctx-menu__sep" />
              <Show when={stationOf(st().track.id)}>
                <button class="track-ctx-menu__item" type="button" onClick={() => doRefuse("station")} role="menuitem" tabIndex={-1}>
                  <Icon name={ICON_OFF_STATION} size={14} /><span>Não tocar nesta station</span>
                </button>
              </Show>
              <button class="track-ctx-menu__item" type="button" onClick={() => doRefuse("never")} role="menuitem" tabIndex={-1}>
                <Icon name={ICON_NEVER_RADIO} size={14} /><span>Nunca no rádio</span>
              </button>
            </Show>

            <Show when={st().track.album_title || st().track.artist_name}>
              <div class="track-ctx-menu__sep" />
            </Show>
            <Show when={st().track.album_title}>
              <button class="track-ctx-menu__item" type="button" onClick={goAlbum} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.albums} size={14} /><span>Ir para o álbum</span>
              </button>
            </Show>
            <Show when={st().track.artist_name}>
              <button class="track-ctx-menu__item" type="button" onClick={goArtist} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.artists} size={14} /><span>Ir para o artista</span>
              </button>
            </Show>
              </>
            }>
              <button class="track-ctx-menu__item" type="button" onClick={doPlayNextMulti} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.next} size={14} /><span>{`Tocar ${multi()!.length} a seguir`}</span>
              </button>
              <button class="track-ctx-menu__item" type="button" onClick={doAddQueueMulti} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.queue} size={14} /><span>{`Adicionar ${multi()!.length} à fila`}</span>
              </button>
              <div class="track-ctx-menu__sep" />
              <button class="track-ctx-menu__item" type="button" onClick={doMove} role="menuitem" tabIndex={-1}>
                <Icon name={ICONS.moveTo} size={14} /><span>{moveLabel(multi()!.length)}</span>
              </button>
            </Show>
          </div>
        </Portal>
      )}
    </Show>
  );
}
