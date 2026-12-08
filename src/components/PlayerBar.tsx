/* ============================================================
   components/PlayerBar.tsx — Migra player-bar.js para Solid.

   Contrato preservado:
   - Todos os invoke() nomes idênticos ao backend Rust
   - Lógica de gapless (enqueueNext), autoplay, visibilitychange
   - Seek via pointerdown drag
   - Volume slider
   - Like button
   ============================================================ */

import { createEffect, createSignal, on, onMount, onCleanup, Show } from "solid-js";
import {
  player, setPlayer,
  applyTrackStarted, updatePosition, setPlayingState,
  setLiked, cycleRepeat, advanceQueue, retreatQueue, jumpToQueueIndex,
  shuffleQueue, reconcileFromState, setQueue, changeVolume, toggleMute,
  rememberRecent, recentlyPlayed, resumeOnLaunch, gaplessNext, queueAck,
} from "../store/player";
import type { QueueScope, QueueSource } from "../store/player";
import { registerSeen, registerSkipIfEarly, currentSession, ensureOpenRadioSession, noteAccepted, advanceMix, rewindMix } from "../store/radioSession";
import { dsp } from "../store/dsp";
import { tweaks, updateTweak } from "../store/tweaks";
import {
  playerPlay, playerPause, playerResume, playerSeek,
  playerEnqueueNext, playerSetOrigin, playerLoadPaused,
  libIsLiked, libToggleLike, libRecordPlay,
  libAutoplayNext, libStationNext, getState,
  coverUrl, onPlayerState, onMprisCommand,
  persistLoadState, persistSaveState, libGetTracksByIds, libTrackProfile, libTrackFamiliarity,
  libListHistory, libShuffle, isStalePlayerEvent,
} from "../tauri";
import type { TrackFamiliarity } from "../tauri";
import { lyricsState, reloadLyrics } from "../store/lyrics";
import { openTrackMenu } from "../store/contextMenu";
import { Icon, ICONS } from "./Icon";
import { CoverArt } from "./CoverArt";
import { LevelMeter } from "./LevelMeter";
import { makeWaveMask } from "./waveMask";
import { CMD_PALETTE_EVENT } from "./CommandPalette";
import { QUEUE_EVENT, queueDrawerOpen } from "./QueueDrawer";
import { failNotice } from "../lib/failNotice";
import { navigate, route } from "../router";
import { describeFile, qualityBadge } from "../lib/quality";
import { fmtDur, plural } from "../lib/format";
import { createSwapKey } from "../lib/motion";
import { truncTipEvent } from "../lib/truncTip";

// Re-export para que outros call-sites possam importar daqui.
export { CMD_PALETTE_EVENT };

/** Dica do botão de repetir por modo (o modo interno não aparece na tela). */
const REPEAT_TITLE: Record<string, string> = {
  off: "Repetir: desligado",
  all: "Repetir: a fila",
  one: "Repetir: esta faixa",
};

// Exclusão do autoplay: vive no store (rememberRecent/recentlyPlayed) —
// os setters de fila são o choke point que registra qualquer troca.

// Passos de teclado dos sliders (padrão WAI-ARIA: setas = passo fino,
// PageUp/PageDown = passo largo, Home/End = pontas).
const SEEK_STEP_SECS = 5;
const SEEK_PAGE_SECS = 30;
const VOL_STEP = 0.05;
const VOL_PAGE = 0.2;
/** Roda do mouse no volume: um "dente" (~50 px de deltaY no WebKitGTK; o
    trackpad manda deltas pequenos e acumula) vale um passo de teclado. */
export const WHEEL_NOTCH_PX = 50;

/** Passos inteiros de volume para o deltaY acumulado; devolve o resto que
    fica guardado para o próximo evento. Roda para cima (deltaY < 0) sobe. */
export function wheelSteps(acc: number, deltaY: number, deltaMode: number): { steps: number; rest: number } {
  const px = deltaMode === 1 ? deltaY * 40 : deltaMode === 2 ? deltaY * 400 : deltaY;
  const total = acc + px;
  const n = Math.trunc(total / WHEEL_NOTCH_PX);
  return { steps: -n, rest: total - n * WHEEL_NOTCH_PX };
}

/** Novo valor de um slider para a tecla, ou null se a tecla não é do
    slider. Setas pra direita/cima sobem; esquerda/baixo descem. */
function sliderKeyValue(
  key: string, value: number, max: number, step: number, page: number,
): number | null {
  let next: number;
  switch (key) {
    case "ArrowRight": case "ArrowUp": next = value + step; break;
    case "ArrowLeft": case "ArrowDown": next = value - step; break;
    case "PageUp": next = value + page; break;
    case "PageDown": next = value - page; break;
    case "Home": next = 0; break;
    case "End": next = max; break;
    default: return null;
  }
  return Math.max(0, Math.min(max, next));
}

// Throttle disk writes — saving every position tick would be wasteful;
// every 10s plus lifecycle events (track change, pause, seek, beforeunload)
// is enough to cover any reasonable crash/close scenario.
const SAVE_INTERVAL_MS = 10_000;

export function PlayerBar() {
  let seekBarRef!: HTMLDivElement;
  let volBarRef!: HTMLDivElement;
  let unlistenPlayer: () => void;
  let unlistenMpris: () => void;

  onMount(() => {
    // ── Listeners/timers DOM: registro sincrono, antes de qualquer await ──
    // onCleanup so registra dentro do owner do Solid; chamado apos um await
    // dentro de onMount(async) ele roda fora do owner e vira no-op (os
    // cleanups nunca executariam).

    // Bridge: vanilla search-bar dispatches this event to play a track
    const onSearchPlay = (e: Event) => {
      const { track, queue, index } = (e as CustomEvent).detail;
      setQueue(queue, index);
      playTrack(track, "search");
    };
    window.addEventListener("search-play-track", onSearchPlay);

    // Reconcilia estado quando janela volta ao foco
    document.addEventListener("visibilitychange", onVisibility);

    // Periodic save covers crashes. Event-driven saves (track
    // change, pause, seek, beforeunload) cover graceful shutdown.
    // (saveSession e no-op sem currentTrack, entao ticks antes do
    // restoreSession abaixo nao gravam nada.)
    const saveTimer = window.setInterval(() => {
      void saveSession();
    }, SAVE_INTERVAL_MS);

    const onBeforeUnload = () => {
      void saveSession();
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    onCleanup(() => {
      window.removeEventListener("search-play-track", onSearchPlay);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(saveTimer);
      window.removeEventListener("beforeunload", onBeforeUnload);
    });

    // ── Setup assincrono (IPC listeners + session resume) ──
    // Os unlisteners vao pra vars capturadas pelo onCleanup externo
    // (registrado sincronamente no corpo do componente).
    setupAsync().catch((e) => console.error("[player] setup failed:", e));
  });

  async function setupAsync() {
    unlistenPlayer = await onPlayerState(async (p) => {
      // A40: fim e posição de outra faixa chegaram atrasados (o player já
      // pediu a próxima). Aplicar avançaria a fila de novo ou poria o tempo
      // da anterior na barra.
      if (("TrackEnded" in p || "Position" in p) && isStalePlayerEvent(p, player.currentTrack?.id)) return;
      if ("TrackStarted" in p) {
        applyTrackStarted(p.TrackStarted);
        // Pre-load next para gapless — repeat-aware: "one" pré-carrega a
        // própria track (loop gapless), "all" volta ao início no fim da fila.
        const next = gaplessNext();
        if (next) playerEnqueueNext(next.path).catch(console.error);
        void saveSession();

      } else if ("Position" in p) {
        updatePosition(p.Position.samples_played, p.Position.sample_rate);

      } else if ("StateChanged" in p) {
        const s = p.StateChanged;
        if (s === "Playing") setPlayingState(true);
        else if (s === "Paused") { setPlayingState(false); void saveSession(); }
        else if (s === "Idle" || s === "Stopped") setPlayingState(false);

      } else if ("TrackEnded" in p) {
        const ended = player.currentTrack;
        // record_play roda no playTrack (início) — registrar aqui de novo
        // dobrava o play_count de toda escuta completa.
        if (ended?.id) rememberRecent(ended.id);
        // Aceitação da rodada de rádio: escuta completa vira a semente
        // preferida do re-fetch pós-skip (nunca semear pela rejeitada).
        // ensure ANTES do note — anotar na sessão vazia perderia a
        // aceitação quando o ensure do próximo skip criasse a rodada.
        if (player.queueSource?.kind === "radio" && ended?.id) {
          ensureOpenRadioSession();
          noteAccepted(ended.id);
        }
        // Repeat one: re-toca a mesma track sem avançar a fila. Origin
        // "repeat" — loop deliberado é sinal positivo pleno pro
        // behavioral_signals (não é passivo nem album_seq).
        if (player.repeatMode === "one" && ended) {
          await playTrack(ended, "repeat", contContextId());
          return;
        }
        // Auto-advance
        const next = advanceQueue();
        if (next) {
          await playTrack(next, contOrigin("album_seq"), contContextId());
          // Station topup (Fase 2): fila incremental, topa antes de secar —
          // sem isto so a leva inicial (8 tracks) tocaria e a fila acabaria
          // sem re-fetch. Independente de shuffle (station != radio mode).
          if (player.queueSource?.kind === "station" && player.queueIndex >= player.queue.length - 2) {
            void topUpStation();
          } else if (
            // Radio mode: top up the queue before it runs dry so playback
            // stays continuous without a Qdrant roundtrip gap at the end.
            // SÓ em fila radio — sem o check de kind, um álbum embaralhado
            // perto do fim era re-estampado como radio e as faixas
            // restantes DO ÁLBUM logavam origin "autoplay".
            player.shuffle &&
            player.queueSource?.kind === "radio" &&
            player.queueIndex >= player.queue.length - 2 &&
            next.id
          ) {
            void prefetchRadio(next.id);
          }
        } else if (player.repeatMode === "all" && player.queue.length > 0) {
          // Repeat all: fim da fila volta pra primeira track.
          const first = jumpToQueueIndex(0);
          if (first) await playTrack(first, contOrigin("album_seq"), contContextId());
        } else if (ended?.id) {
          await doAutoplay(ended.id);
        }
      }
    });

    unlistenMpris = await onMprisCommand(async (cmd) => {
      if (cmd === "next") {
        const skippedTrack = player.currentTrack;
        const posAtSkip = player.positionSecs;
        const durAtSkip = player.durationSecs;
        const next = advanceQueue();
        if (next) {
          await playTrack(next, contOrigin("queue"), contContextId());
          reactToQueueSkip(skippedTrack, posAtSkip, durAtSkip);
        } else {
          await skipIntoAutoplay(skippedTrack, posAtSkip, durAtSkip);
        }
      } else if (cmd === "previous") {
        const prev = retreatQueue();
        if (prev) await playTrack(prev, contOrigin("queue"), contContextId());
      }
    });

    // ── Session resume ────────────────────────────────────────
    // Restore the previous session in paused state. The backend
    // already filtered out snapshots older than 6h, so anything
    // returned is "fresh enough" to be useful. "Resume on launch"
    // desligado no Settings pula fila, posição, shuffle e repeat
    // (cfg-1); a exclusão de recentes do autoplay volta sempre.
    await restoreSession(resumeOnLaunch());
  }

  onCleanup(() => {
    unlistenPlayer?.();
    unlistenMpris?.();
  });

  async function restoreSession(resume: boolean) {
    try {
      const snap = await persistLoadState();
      if (!snap) return;
      // Repopulate the recently-played exclusion set so autoplay/radio
      // don't immediately suggest tracks the user heard last session.
      // É do motor, não da sessão: independe do "Resume on launch" e de
      // a fila salva ainda existir.
      for (const id of snap.recently_played) rememberRecent(id);
      if (!resume) return;
      if (snap.queue_ids.length === 0 || snap.track_id == null) return;
      const tracks = await libGetTracksByIds(snap.queue_ids);
      if (tracks.length === 0) return;
      // The library may have moved on (tracks deleted, re-indexed).
      // Rebuild the queue with whatever survived and pin the index to
      // the current track if it's still there; otherwise bail.
      const newIndex = tracks.findIndex((t) => t.id === snap.track_id);
      if (newIndex < 0) return;
      // Re-arma a proveniência da fila — sem isto uma fila radio/station
      // volta como "solta" e o contOrigin perde o mapeamento (as
      // continuações voltariam a logar album_seq, que os sinais excluem).
      const restoredSource: QueueSource | null = snap.queue_source_kind
        ? { kind: snap.queue_source_kind as QueueSource["kind"], name: snap.queue_source_name ?? undefined }
        : null;
      setQueue(tracks, newIndex, (snap.queue_scope as QueueScope) ?? "open", restoredSource);
      setPlayer({
        shuffle: snap.shuffle,
        repeatMode: (snap.repeat_mode as "off" | "all" | "one") ?? "off",
        positionSecs: snap.position_ms / 1000,
        durationSecs: (tracks[newIndex].duration_ms ?? 0) / 1000,
      });
      const current = tracks[newIndex];
      await playerLoadPaused(current.path, snap.position_ms, current.id);
      if (current.id) {
        libIsLiked(current.id).then(setLiked).catch(() => setLiked(false));
      }
    } catch (e) {
      console.warn("[resume] failed:", e);
    }
  }

  async function saveSession() {
    if (!player.currentTrack?.id) return;
    try {
      // IDs como string end-to-end: Qdrant point IDs sao u64 hashes que
      // estouram Number.MAX_SAFE_INTEGER. Converter pra Number trunca.
      await persistSaveState({
        track_id: player.currentTrack.id,
        position_ms: Math.floor(player.positionSecs * 1000),
        queue_ids: player.queue.map((t) => t.id).filter((id): id is string => !!id),
        queue_index: player.queueIndex,
        shuffle: player.shuffle,
        repeat_mode: player.repeatMode,
        recently_played: recentlyPlayed(),
        saved_at: Math.floor(Date.now() / 1000),
        queue_scope: player.queueScope,
        queue_source_kind: player.queueSource?.kind ?? null,
        queue_source_name: player.queueSource?.name ?? null,
      });
    } catch (e) {
      console.warn("[resume] save failed:", e);
    }
  }

  async function onVisibility() {
    if (document.visibilityState !== "visible") return;
    try {
      const snap = await getState();
      reconcileFromState(snap.current_library_track, snap.is_playing);
    } catch (e) {
      console.warn("[player] visibility sync failed:", e);
    }
  }

  // Adaptive shuffle baseado no queueScope:
  // - "curated" (playlist, station): embaralha a propria queue mantendo
  //   o contexto. O usuario montou ou abriu essa lista de proposito.
  // - "open" (history, library, search, home suggestions): entra em radio
  //   mode -- descarta a queue e repopula com [current, ...autoplayNext()].
  //   Sem isso, clicar shuffle no historico ficava "shuffle do historico"
  //   em vez de uma estacao a partir da track atual.
  // Caso de borda: queue == [current] (1 track so) sempre vira radio,
  // independente do scope -- nao ha o que embaralhar.
  // Turning shuffle off: mantem queue como esta, so para de top-up.
  async function toggleShuffle() {
    const turningOn = !player.shuffle;
    setPlayer("shuffle", turningOn);
    if (!turningOn) return;

    const isCurated = player.queueScope === "curated";
    if (isCurated && player.queue.length > 1) {
      shuffleQueue();
      return;
    }

    // Open scope OR single-track queue: virar radio com a track atual.
    // Lookahead 1 — o prefetchRadio no TrackEnded vai sustentar a
    // queue daqui pra frente, sempre com 1 track à frente recalculada
    // a partir do que toca agora.
    const seed = player.currentTrack?.id;
    if (!seed) return;
    try {
      const { exclude, negatives, mixSlot } = radioFetchArgs();
      const recs = await libAutoplayNext(seed, exclude, negatives, 1, mixSlot);
      if (!recs.length) return;
      registerSeen(recs.map((t) => t.id));
      advanceMix(recs.map((t) => t.id));
      const current = player.currentTrack!;
      setQueue([current, ...recs], 0, "open", { kind: "radio" });
    } catch (e) {
      // O botão não fica aceso mentindo: a fila não virou rádio.
      setPlayer("shuffle", false);
      failNotice("Não consegui embaralhar a partir desta faixa.", e, () => { void toggleShuffle(); });
    }
  }

  // ── Seek ──────────────────────────────────────────────────────

  // Só o botão principal arrasta: o direito abria o menu do sistema por cima
  // e o pointerup nunca chegava, congelando barra e relógio (A13).
  function onSeekPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    if (!player.currentTrack || !player.durationSecs) return;
    setPlayer("isScrubbing", true);
    updateFromSeekEvent(e);

    const onMove = (ev: PointerEvent) => updateFromSeekEvent(ev);
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      document.removeEventListener("visibilitychange", onCancel);
    };
    const onUp = (ev: PointerEvent) => {
      stop();
      setPlayer("isScrubbing", false);
      updateFromSeekEvent(ev);
      playerSeek(player.positionSecs).catch(console.error);
    };
    // Gesto interrompido (cancelado, janela perdeu o foco ou sumiu): solta
    // sem buscar; o próximo Position do engine devolve a posição real.
    const onCancel = () => {
      stop();
      setPlayer("isScrubbing", false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    document.addEventListener("visibilitychange", onCancel);
  }

  function updateFromSeekEvent(e: PointerEvent) {
    const rect = seekBarRef.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setPlayer("positionSecs", pct * player.durationSecs);
  }

  function onSeekKeyDown(e: KeyboardEvent) {
    if (!player.currentTrack || !player.durationSecs || player.isScrubbing) return;
    const next = sliderKeyValue(
      e.key, player.positionSecs, player.durationSecs, SEEK_STEP_SECS, SEEK_PAGE_SECS,
    );
    if (next === null) return;
    e.preventDefault();
    setPlayer("positionSecs", next);
    playerSeek(next).catch(console.error);
  }

  // ── Volume ─────────────────────────────────────────────────────

  function onVolPointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    const update = (ev: PointerEvent) => {
      const rect = volBarRef.getBoundingClientRect();
      const vol = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      // changeVolume persiste (kv-volume) além de store + engine.
      changeVolume(vol).catch(console.error);
    };
    update(e);
    const onMove = (ev: PointerEvent) => update(ev);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("blur", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("blur", onUp);
  }

  function onVolKeyDown(e: KeyboardEvent) {
    // Parte do volume efetivo: mudo conta como 0 (é o que o slider mostra).
    const next = sliderKeyValue(e.key, player.isMuted ? 0 : player.volume, 1, VOL_STEP, VOL_PAGE);
    if (next === null) return;
    e.preventDefault();
    // Arredonda pra não acumular erro de ponto flutuante (0.55000000001).
    changeVolume(Math.round(next * 100) / 100).catch(console.error);
  }

  // Roda do mouse sobre o mudo ou o trilho: mesmo passo das setas.
  let wheelAcc = 0;
  function onVolWheel(e: WheelEvent) {
    e.preventDefault();
    const { steps, rest } = wheelSteps(wheelAcc, e.deltaY, e.deltaMode);
    wheelAcc = rest;
    if (!steps) return;
    const cur = player.isMuted ? 0 : player.volume;
    const next = Math.max(0, Math.min(1, cur + steps * VOL_STEP));
    changeVolume(Math.round(next * 100) / 100).catch(console.error);
  }

  // ── Seek com a forma da música ────────────────────────────────
  // Com o perfil de volume da faixa (lib_track_profile), o trilho de 3 px
  // vira o contorno da música inteira; sem perfil, fica o trilho de sempre.
  // A caixa tem 14 px nos dois casos (sem perfil, o trilho fica centrado):
  // trocar de faixa não muda a altura da barra.
  const WAVE_H = 14;
  const [waveMask, setWaveMask] = createSignal<string | null>(null);
  let waveProfile: number[] | null = null;
  function redrawWave() {
    if (!waveProfile || !seekBarRef) { setWaveMask(null); return; }
    // O zoom do Tweaks (html { zoom }) multiplica os pixels de verdade: sem
    // ele, as barras de 2 px saíam macias com zoom 1,15.
    const dpr = (window.devicePixelRatio || 1) * (tweaks().scale || 1);
    setWaveMask(makeWaveMask(waveProfile, seekBarRef.clientWidth, WAVE_H, dpr));
  }
  // O contorno antigo fica até o perfil novo chegar (ou chegar vazio): apagar
  // antes do IPC fazia o seek piscar a cada troca de faixa.
  createEffect(on(() => player.currentTrack?.id, (id) => {
    if (!id) { waveProfile = null; setWaveMask(null); return; }
    libTrackProfile(id)
      .then((p) => {
        if (player.currentTrack?.id !== id) return;
        waveProfile = p && p.length > 0 ? p : null;
        redrawWave();
      })
      .catch(() => {
        if (player.currentTrack?.id !== id) return;
        waveProfile = null;
        setWaveMask(null);
      });
  }));
  createEffect(on(() => tweaks().scale, () => { if (waveProfile) redrawWave(); }, { defer: true }));
  onMount(() => {
    if (typeof ResizeObserver === "undefined" || !seekBarRef) return;
    let pending = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(redrawWave);
    });
    ro.observe(seekBarRef);
    onCleanup(() => { ro.disconnect(); cancelAnimationFrame(pending); });
  });

  // Por que o rádio escolheu a faixa (B7). Sem autoplay_pick (seed, camadas
  // 2/3, S24): a familiaridade vem do motor.
  const srcPick = () =>
    player.queueSource?.kind === "radio" ? player.currentTrack?.autoplay_pick ?? null : null;

  // ── Primeira escuta (delight) ──────────────────────────────────
  // Faixa nunca ouvida até o fim (mesma régua do motor: evento track_ended)
  // ganha o selo "1ª escuta". Familiaridade é o que separa aceite de pulo
  // na forense do autoplay: o dono sabe quando está diante de descoberta.
  // No rádio, o pick já traz quantas vezes a faixa foi ouvida até o fim e o
  // motor não é consultado. Cache do motor ainda frio (null no boot): pergunta
  // de novo em 3, 10 e 30 s, senão a 1ª escuta das primeiras faixas sumia e
  // lia como "já ouvi" (A15).
  const FAMILIARITY_RETRY_MS = [3000, 10_000, 30_000];
  const [fullListens, setFullListens] = createSignal<number | null>(null);
  let famTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(on(() => [player.currentTrack?.id, srcPick()?.ended] as const, ([id, pickEnded]) => {
    clearTimeout(famTimer);
    setFullListens(null);
    if (!id) return;
    if (typeof pickEnded === "number") { setFullListens(pickEnded); return; }
    let attempt = 0;
    const ask = () => {
      libTrackFamiliarity(id)
        .then((f: TrackFamiliarity | null | undefined) => {
          if (player.currentTrack?.id !== id) return;
          if (f) { setFullListens(f.full_listens); return; }
          // Marcas a partir da troca de faixa (3, 10, 30 s), não intervalos.
          const at = FAMILIARITY_RETRY_MS[attempt];
          if (at === undefined) return;
          const wait = at - (FAMILIARITY_RETRY_MS[attempt - 1] ?? 0);
          attempt++;
          famTimer = setTimeout(ask, wait);
        })
        .catch(() => {});
    };
    ask();
  }));
  onCleanup(() => clearTimeout(famTimer));
  const firstListen = () => fullListens() === 0;

  // ── Confirmação de enfileirar ─────────────────────────────────
  // Tocar a seguir / adicionar à fila não tinham retorno nenhum: o "+N" ao
  // lado do ícone da fila diz quanto entrou e onde, e some sozinho.
  const ACK_MS = 1600;
  const [ackShown, setAckShown] = createSignal<ReturnType<typeof queueAck>>(null);
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(on(queueAck, (a) => {
    if (!a) return;
    clearTimeout(ackTimer);
    // Sai e volta no próximo quadro: gesto repetido reinicia a animação.
    setAckShown(null);
    requestAnimationFrame(() => setAckShown(a));
    ackTimer = setTimeout(() => setAckShown(null), ACK_MS);
  }, { defer: true }));
  onCleanup(() => clearTimeout(ackTimer));
  const ackText = (a: NonNullable<ReturnType<typeof queueAck>>) =>
    a.n === 0
      ? "Essa faixa já está tocando"
      : `${plural(a.n, "faixa", "faixas")} ${a.where === "next" ? "a seguir" : "no fim da fila"}`;
  const ackChip = (a: NonNullable<ReturnType<typeof queueAck>>) => (a.n === 0 ? "já está tocando" : `+${a.n}`);

  // ── Play sem faixa (B35) ──────────────────────────────────────
  // Retoma a última do histórico (o "Continuar" do Now Playing vazio); sem
  // histórico, sorteia do acervo; acervo vazio avisa. Nunca finge que toca.
  const NOTICE_MS = 2400;
  const [notice, setNotice] = createSignal<string | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(noticeTimer));
  function showNotice(text: string) {
    clearTimeout(noticeTimer);
    setNotice(text);
    noticeTimer = setTimeout(() => setNotice(null), NOTICE_MS);
  }
  let startingFromNothing = false;
  async function playFromNothing() {
    if (startingFromNothing) return;
    startingFromNothing = true;
    try {
      const last = (await libListHistory(1).catch(() => null))?.[0];
      if (last) { setQueue([last], 0); await playTrack(last); return; }
      const pool = (await libShuffle(50).catch(() => null)) ?? [];
      if (pool.length) { setQueue(pool, 0); await playTrack(pool[0]); return; }
      showNotice("Nada no acervo para tocar");
    } finally {
      startingFromNothing = false;
    }
  }

  // ── Like ───────────────────────────────────────────────────────

  // Pulso único do coração (B9): só no gesto de curtir. Descurtir, trocar de
  // faixa ou carregar uma faixa já curtida não pulsam (o estado vem de
  // setLiked em outros caminhos, que não tocam este sinal).
  const [likePulse, setLikePulse] = createSignal(false);

  async function onLike() {
    if (!player.currentTrack?.id) return;
    try {
      const liked = await libToggleLike(player.currentTrack.id);
      setLiked(liked);
      if (liked) {
        // Remove e repõe a classe no próximo quadro: curtir de novo logo
        // depois de descurtir reinicia a animação.
        setLikePulse(false);
        requestAnimationFrame(() => setLikePulse(true));
      } else {
        setLikePulse(false);
      }
    } catch (e) {
      failNotice(
        player.isLiked ? "Não consegui tirar a curtida desta faixa." : "Não consegui curtir esta faixa.",
        e,
        () => { void onLike(); },
      );
    }
  }

  // ── Derived ────────────────────────────────────────────────────

  const pct = () =>
    player.durationSecs ? (player.positionSecs / player.durationSecs) * 100 : 0;

  const volPct = () => (player.isMuted ? 0 : player.volume * 100);

  // Formato da tech pill: a qualidade medida no conteúdo vence o "24/44" do arquivo.
  const badge = () => qualityBadge(player.techInfo, player.currentTrack);

  // DSP chain summary mostrado na tech pill. Reage ao store de dsp,
  // entao toggles na view Signal aparecem aqui imediatamente.
  // Com as três etapas, "DSP 3" (a lista por extenso vai no rótulo): a
  // pílula não pode quebrar em duas linhas na coluna da direita (A3).
  const dspSummary = () => {
    if (dsp.bypass) return "Sem DSP";
    const parts: string[] = [];
    if (dsp.eq.enabled) parts.push("EQ");
    if (dsp.limiter.enabled) parts.push("LIM");
    if (dsp.bass.enabled) parts.push("BASS");
    if (parts.length >= 3) return `DSP ${parts.length}`;
    return parts.length ? parts.join(" · ") : "Sem DSP";
  };

  // A mesma cadeia por extenso, para o title/aria-label da pílula.
  const dspSentence = () => {
    if (dsp.bypass) return "Processamento desligado (bypass).";
    const parts: string[] = [];
    if (dsp.eq.enabled) parts.push("EQ");
    if (dsp.limiter.enabled) parts.push("limitador");
    if (dsp.bass.enabled) parts.push("reforço de grave");
    if (!parts.length) return "Sem processamento.";
    const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} e ${parts[parts.length - 1]}`;
    return `${list[0].toUpperCase()}${list.slice(1)} ${parts.length === 1 ? "ligado" : "ligados"}.`;
  };

  const techTitle = () => `${describeFile(player.techInfo)}. ${dspSentence()} ${badge().hint}`;

  // Troca de faixa calma: título/artista e pílula aparecem por opacidade
  // (data-swap). Em rajada de pulos, corte seco. Os botões não animam.
  const swapKey = createSwapKey(() => player.currentTrack?.id);

  // Um selo só (A2): no rádio, o grau de familiaridade entra no próprio selo;
  // álbum e fila solta não ganham selo (B16), o artista fica com o espaço.
  const isRadio = () => player.queueSource?.kind === "radio";
  const srcLabel = () =>
    isRadio() ? radioChipLabel(srcPick(), fullListens()) : queueSourceLabel(player.queueSource?.kind);
  const showSrc = () => {
    const kind = player.queueSource?.kind;
    return !!player.currentTrack && (kind === "station" || kind === "playlist" || kind === "radio");
  };
  const srcTitle = () =>
    isRadio() ? radioPickTitle(srcPick()) : player.queueSource?.name;

  // ── Letra (A14, B16) ──────────────────────────────────────────
  // O botão só existe no Now Playing (é lá que a letra aparece) e diz o
  // estado da busca: sem letra apaga e não alterna; erro, clicar refaz.
  const onNowPlaying = () => route().path === "/now-playing";
  const lyr = () => lyricsState().status;
  const lyricsTitle = () => {
    switch (lyr()) {
      case "sem": return "Sem letra nesta faixa";
      case "erro": return "A letra não carregou. Clique para tentar de novo";
      case "carregando": return "Buscando a letra…";
      default: return tweaks().lyricsVisible ? "Esconder letra" : "Mostrar letra";
    }
  };
  function onLyricsClick() {
    if (lyr() === "sem") return;
    if (lyr() === "erro") { reloadLyrics(); return; }
    updateTweak("lyricsVisible", !tweaks().lyricsVisible);
  }

  // "Anterior" no começo da fila não faz nada; "Próxima" no fim segue no
  // rádio (skipIntoAutoplay), então só não existe sem faixa (A15).
  const prevDisabled = () => !player.currentTrack || player.queueIndex <= 0;
  const nextDisabled = () => !player.currentTrack;

  return (
    <footer class="playerbar" id="player-bar" data-screen-label="Barra do player">
      {/* O footer é o container de largura (B23); o grid mora aqui dentro. */}
      <div class="playerbar__grid">

      {/* ── Esquerdo: cover + meta + like + more ── */}
      {/* A capa leva ao Now Playing como o título (o cursor de mão já
          prometia isso e o clique não fazia nada). */}
      <div
        class="pb-left"
        onClick={(e) => { if ((e.target as Element).closest?.(".pb-cover")) navigate("/now-playing"); }}
      >
        <Show
          when={player.currentTrack}
          fallback={
            <CoverArt
              seed="empty"
              size="sm"
              class="pb-cover"
              style={{ width: "44px", height: "44px" }}
            />
          }
        >
          {(track) => (
            <CoverArt
              seed={track().album_title || track().id}
              src={coverUrl(track().album_cover_path)}
              size="sm"
              class="pb-cover"
              style={{ width: "44px", height: "44px" }}
              crossfade
            />
          )}
        </Show>

        <div
          class="pb-meta"
          data-swap={swapKey()}
          onClick={() => navigate("/now-playing")}
          onPointerEnter={truncTipEvent}
          onContextMenu={(e) => {
            // Mesmo menu Solid das linhas de faixa e do "More" do Now
            // Playing. O showPlayerMenu legado (src/js) não tem CSS no
            // build e nunca aparecia na tela.
            if (player.currentTrack) openTrackMenu(e, player.currentTrack);
          }}
        >
          <span class="pb-title" id="pb-title" data-trunc>
            {player.currentTrack?.title ?? "—"}
          </span>
          <span class="pb-artist" id="pb-artist">
            {/* Selo de proveniência: station / playlist / rádio (com o grau
                de familiaridade). Nome completo (station/playlist) e motivo
                do rádio vão no tooltip. Álbum e fila solta não têm selo. */}
            <Show when={showSrc()}>
              <span
                class="pb-src"
                data-kind={player.queueSource?.kind}
                data-pick={srcPick()?.kind}
                title={srcTitle()}
              >
                <ChipText text={srcLabel()} />
              </span>
            </Show>
            <Show when={!isRadio() && firstListen()}>
              <span class="pb-src pb-src--first" title="Você nunca ouviu esta faixa até o fim">
                1ª<span class="pb-src__rest"> escuta</span>
              </span>
            </Show>
            <span class="pb-artist__text" data-trunc>
              {player.currentTrack?.artist_name ?? "—"}
              <Show when={player.currentTrack?.album_title}>
                {(album) => <> · {album()}</>}
              </Show>
            </span>
          </span>
        </div>

        <Show when={player.currentTrack}>
          <button
            class="pb-icon-btn pb-like"
            classList={{ "pb-like--pulse": likePulse() }}
            id="pb-like"
            aria-label="Curtir"
            aria-pressed={player.isLiked ? "true" : "false"}
            title={player.isLiked ? "Curtida" : "Curtir"}
            onClick={onLike}
            onAnimationEnd={() => setLikePulse(false)}
          >
            <Icon name={player.isLiked ? ICONS.heartFilled : ICONS.heart} size={14} />
          </button>
          <button
            class="pb-icon-btn"
            id="pb-more"
            aria-label="Mais opções"
            title="Mais opções"
            onClick={(e) => { if (player.currentTrack) openTrackMenu(e, player.currentTrack); }}
          >
            <Icon name={ICONS.more} size={14} />
          </button>
        </Show>
      </div>

      {/* ── Centro: transport + seek ── */}
      <div class="pb-center">
        <div class="pb-transport">
          <button
            class="pb-btn"
            id="pb-shuffle"
            aria-label="Aleatório"
            aria-pressed={player.shuffle ? "true" : "false"}
            title={player.shuffle ? "Aleatório ligado" : "Aleatório"}
            onClick={toggleShuffle}
          >
            <Icon name={ICONS.shuffle} size={14} />
          </button>

          <button
            class="pb-btn"
            id="pb-prev"
            aria-disabled={prevDisabled()}
            aria-label="Anterior"
            title="Anterior"
            onClick={() => {
              if (prevDisabled()) return;
              const t = retreatQueue();
              if (t) playTrack(t, contOrigin("queue"), contContextId());
            }}
          >
            <Icon name={ICONS.prev} size={14} />
          </button>

          <div class="pb-play">
          <button
            class="pb-btn pb-btn--primary"
            id="pb-play-pause"
            aria-label={player.isPlaying ? "Pausar" : "Tocar"}
            title={player.isPlaying ? "Pausar" : player.currentTrack ? "Tocar" : "Tocar a última faixa"}
            onClick={() => {
              if (!player.currentTrack) { void playFromNothing(); return; }
              if (player.isPlaying) {
                setPlayingState(false);
                playerPause().catch(console.error);
              } else {
                setPlayingState(true);
                playerResume().catch(console.error);
              }
            }}
          >
            <Icon name={player.isPlaying ? ICONS.pause : ICONS.play} size={12} />
          </button>
          <span class="sr-only" role="status">{notice() ?? ""}</span>
          <Show when={notice()} keyed>
            {(text) => <span class="pb-notice" aria-hidden="true">{text}</span>}
          </Show>
          </div>

          <button
            class="pb-btn"
            id="pb-next"
            aria-disabled={nextDisabled()}
            aria-label="Próxima"
            title="Próxima"
            onClick={() => {
              if (nextDisabled()) return;
              const skippedTrack = player.currentTrack;
              const posAtSkip = player.positionSecs;
              const durAtSkip = player.durationSecs;
              const t = advanceQueue();
              if (t) {
                playTrack(t, contOrigin("queue"), contContextId());
                reactToQueueSkip(skippedTrack, posAtSkip, durAtSkip);
              } else {
                // Fim da fila: mesmo gesto que o MPRIS next — segue em
                // autoplay em vez de morrer num botão que parece quebrado.
                void skipIntoAutoplay(skippedTrack, posAtSkip, durAtSkip);
              }
            }}
          >
            <Icon name={ICONS.next} size={14} />
          </button>

          <button
            class="pb-btn"
            id="pb-repeat"
            aria-label="Repetir"
            aria-pressed={player.repeatMode !== "off" ? "true" : "false"}
            data-repeat-mode={player.repeatMode}
            title={REPEAT_TITLE[player.repeatMode] ?? "Repetir"}
            onClick={() => {
              cycleRepeat();
              // Re-alinha o preload gapless: o engine consome o next_path
              // pré-enfileirado de forma AUTÔNOMA no EOS — um next stale
              // tocaria um blip da track errada (repeat one ligado no meio
              // da track) ou loopararia a mesma (desligado no meio).
              const next = gaplessNext();
              if (next) playerEnqueueNext(next.path).catch(console.error);
            }}
          >
            <Icon name={player.repeatMode === "one" ? ICONS.repeatOne : ICONS.repeat} size={14} />
          </button>
        </div>

        <div class="pb-seek">
          <span class="pb-time pb-time--cur" id="pb-time-current">
            {fmtDur(player.positionSecs * 1000)}
          </span>
          <div
            class="progress progress--seek"
            classList={{ "progress--wave": !!waveMask() }}
            style={waveMask() ? { "--wave-mask": `url(${waveMask()})` } : undefined}
            id="pb-progress"
            ref={seekBarRef}
            role="slider"
            tabindex="0"
            aria-label="Posição da faixa"
            aria-valuemin="0"
            aria-valuemax={Math.round(player.durationSecs)}
            aria-valuenow={Math.round(player.positionSecs)}
            aria-valuetext={`${fmtDur(player.positionSecs * 1000)} de ${fmtDur(player.durationSecs * 1000)}`}
            onPointerDown={onSeekPointerDown}
            onKeyDown={onSeekKeyDown}
          >
            <Show
              when={waveMask()}
              fallback={
                <div class="progress__rail">
                  <div class="progress__fill" id="pb-progress-fill" style={{ width: `${pct()}%` }} />
                </div>
              }
            >
              <div class="progress__wave" />
              <div class="progress__wave progress__wave--played" style={{ "clip-path": `inset(0 ${100 - pct()}% 0 0)` }} />
            </Show>
            {/* A cabeça anda por transform (a camada ocupa o trilho inteiro, então
                translateX em % é % do trilho): sem relayout a cada Position. */}
            <div class="progress__head" style={{ transform: `translateX(${pct()}%)` }}>
              <div class="progress__thumb" id="pb-progress-thumb" />
            </div>
          </div>
          <span class="pb-time pb-time--total" id="pb-time-total">
            {fmtDur(player.durationSecs * 1000)}
          </span>
        </div>
      </div>

      {/* ── Direito: tech pill + queue + volume ── */}
      <div class="pb-right">
        <LevelMeter />
        <Show when={player.techInfo.format && player.techInfo.format !== "—"}>
          {/* Leitura, não botão (A4): sem cursor de mão nem hover. */}
          <div
            class="pb-tech"
            data-swap={swapKey()}
            classList={{ "pb-tech--lossy": badge().lossy, "pb-tech--unmeasured": badge().unmeasured }}
            id="pb-tech"
            role="img"
            title={techTitle()}
            aria-label={techTitle()}
          >
            <span class="pb-tech__dot" />
            <span class="pb-tech__q">{badge().label}</span>
            <span class="pb-tech__sep">·</span>
            <span class="pb-tech__dsp">{dspSummary()}</span>
          </div>
        </Show>

        <Show when={onNowPlaying()}>
          <button
            class="pb-btn"
            id="pb-lyrics"
            data-lyrics={lyr()}
            title={lyricsTitle()}
            aria-label="Letra"
            aria-pressed={lyr() !== "sem" && tweaks().lyricsVisible ? "true" : "false"}
            aria-disabled={lyr() === "sem" ? "true" : undefined}
            aria-busy={lyr() === "carregando" ? "true" : undefined}
            onClick={onLyricsClick}
          >
            <Icon name={ICONS.lyrics} size={14} />
          </button>
        </Show>

        <div class="pb-queue">
          <button
            class="pb-btn"
            id="pb-queue"
            title="Fila (Q)"
            aria-label="Fila"
            aria-expanded={queueDrawerOpen() ? "true" : "false"}
            onClick={() => window.dispatchEvent(new CustomEvent(QUEUE_EVENT))}
          >
            <Icon name={ICONS.queue} size={14} />
          </button>
          <span class="sr-only" role="status">{ackShown() ? ackText(ackShown()!) : ""}</span>
          <Show when={ackShown()} keyed>
            {(a) => (
              <span class="pb-queue__ack" aria-hidden="true" title={ackText(a)}>{ackChip(a)}</span>
            )}
          </Show>
        </div>

        <div class="pb-vol" onWheel={onVolWheel}>
          <button
            class="pb-btn"
            id="pb-vol-btn"
            // Toggle: rótulo fixo + aria-pressed. Rótulo dinâmico com
            // aria-pressed virava "Unmute, pressionado" no leitor de tela.
            aria-label="Silenciar"
            aria-pressed={player.isMuted ? "true" : "false"}
            title={player.isMuted ? "Reativar som" : "Silenciar"}
            onClick={() => { toggleMute().catch(console.error); }}
          >
            <Icon name={player.isMuted ? ICONS.volumeMute : ICONS.volume} size={14} />
          </button>
          <div
            class="progress"
            id="pb-vol-progress"
            ref={volBarRef}
            role="slider"
            tabindex="0"
            aria-label="Volume"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={Math.round(volPct())}
            aria-valuetext={player.isMuted ? "silenciado" : `${Math.round(volPct())}%`}
            onPointerDown={onVolPointerDown}
            onKeyDown={onVolKeyDown}
          >
            <div class="progress__fill" id="pb-vol-fill" style={{ width: `${volPct()}%` }} />
            {/* Mesmo thumb do seek: só no hover ou no foco de teclado. */}
            <div class="progress__head" style={{ transform: `translateX(${volPct()}%)` }}>
              <div class="progress__thumb" />
            </div>
          </div>
        </div>
      </div>
      </div>{/* .playerbar__grid */}
    </footer>
  );
}

// ── playTrack — equivalente ao playTrack() de player-bar.js ───

/** Origem real de uma CONTINUAÇÃO de fila. Sem o mapeamento, só a 1ª
    faixa de cada contexto carrega o origin certo e o resto cai no default
    ("album_seq" no avanço natural, "queue" no skip) — o behavioral_signals
    EXCLUI album_seq dos positives, então toda escuta completa em radio
    mode era invisível pro perfil enquanto os skips contavam contra: o
    motor ficava cego pros próprios acertos.
    - station → "station" (Fase 0 do session-awareness)
    - radio (fila abastecida pelo autoplay) → "autoplay"
    - playlist → "playlist" (positivo com desconto passivo no backend)
    - album/solta → default (album_seq segue fora dos sinais por design) */
export function contOrigin(def: string): string {
  switch (player.queueSource?.kind) {
    case "station": return "station";
    case "radio": return "autoplay";
    case "playlist": return "playlist";
    default: return def;
  }
}

/** Motivo da escolha do rádio, no title do chip (B7). */
export function radioPickTitle(pick: import("../tauri").AutoplayPick | null | undefined): string {
  const base = "Tocando por rádio: o motor escolheu esta faixa.";
  if (!pick) return base;
  const vezes = pick.ended === 1 ? "1 vez" : `${pick.ended} vezes`;
  if (pick.kind === "discovery") {
    return pick.ended === 0
      ? `${base} Descoberta: você ainda não a ouviu até o fim.`
      : `${base} Descoberta: você a ouviu até o fim só ${vezes}.`;
  }
  if (pick.liked) {
    return pick.ended > 0
      ? `${base} Conhecida: você curtiu e ouviu até o fim ${vezes}.`
      : `${base} Conhecida: você curtiu.`;
  }
  return `${base} Conhecida: você ouviu até o fim ${vezes}.`;
}

/** Selo do rádio com o grau de familiaridade (A2): nunca ouvida até o fim,
    descoberta (1-2 fins) ou conhecida. `fullListens` vem do pick do motor ou,
    sem pick, da familiaridade (null = ainda não se sabe). */
/** Texto do selo em duas partes (B23): a primeira palavra fica ("rádio"),
    o resto (" · descoberta") é o que some primeiro em barra estreita. O
    textContent continua sendo o rótulo inteiro. */
function ChipText(props: { text: string }) {
  const cut = () => props.text.indexOf(" · ");
  return (
    <Show when={cut() > 0} fallback={props.text}>
      {props.text.slice(0, cut())}
      <span class="pb-src__rest">{props.text.slice(cut())}</span>
    </Show>
  );
}

export function radioChipLabel(
  pick: import("../tauri").AutoplayPick | null | undefined,
  fullListens: number | null,
): string {
  if (pick?.kind === "known") return "rádio";
  const ended = pick ? pick.ended : fullListens;
  if (ended === 0) return "rádio · 1ª escuta";
  if (pick?.kind === "discovery") return "rádio · descoberta";
  return "rádio";
}

/** Label PT do chip de proveniência da fila na barra. */
export function queueSourceLabel(kind: string | undefined): string {
  switch (kind) {
    case "station": return "station";
    case "playlist": return "playlist";
    case "album": return "álbum";
    case "radio": return "rádio";
    default: return "solta";
  }
}

/** contextId da rodada de station corrente (radioSession), ou undefined
    fora dela — repassado a playTrack/playerPlay pra gravar context_id no
    play_event (Fase 2 do session-awareness: skip-rate por posição). */
function contContextId(): string | undefined {
  const kind = player.queueSource?.kind;
  return kind === "station" || kind === "radio"
    ? currentSession().contextId ?? undefined
    : undefined;
}

/** Topup incremental da station em andamento (Fase 2): busca um lote novo
    excluindo o que já apareceu na rodada (seenIds) e penalizando o que foi
    rejeitado cedo (skippedIds, Fase 3), estende a fila sem interromper
    playback. Mesmo espírito de prefetchRadio (shuffle/radio), mas para
    station — preserva o nome da station no chip de proveniência. */
async function topUpStation() {
  const session = currentSession();
  if (!session.stationId) return;
  try {
    const tracks = await libStationNext(session.stationId, session.seenIds, session.skippedIds, 6);
    if (!tracks.length) return;
    setQueue([...player.queue, ...tracks], player.queueIndex, "curated", {
      kind: "station",
      name: player.queueSource?.name,
    });
    registerSeen(tracks.map((t) => t.id));
  } catch (e) {
    console.error("[station] topup failed:", e);
  }
}

/** Exclusão + negativos do fetch de rádio: seen da rodada (hard filter,
    mata a repetição que o FIFO-30 deixava recircular em sessão longa) e
    skips cedos da rodada (penalizam a vizinhança do rejeitado no
    recommend — paridade com libStationNext). */
function radioFetchArgs(): { exclude: string[]; negatives: string[]; mixSlot: number } {
  ensureOpenRadioSession();
  const session = currentSession();
  return {
    exclude: [...new Set([...recentlyPlayed(), ...session.seenIds])],
    negatives: [...session.skippedIds],
    mixSlot: session.mixSlot,
  };
}

async function doAutoplay(seedId: string) {
  try {
    // Lookahead 1: cada nova track usa a anterior como seed e o
    // behavioral mais recente. Sem isso, uma chamada com limit>1
    // pré-computa uma queue que envelhece — a 5ª track ainda
    // reflete a vibe da 1ª, sem influência do que aconteceu no meio.
    const { exclude, negatives, mixSlot } = radioFetchArgs();
    const tracks = await libAutoplayNext(seedId, exclude, negatives, 1, mixSlot);
    if (!tracks.length) return;
    registerSeen(tracks.map((t) => t.id));
    advanceMix(tracks.map((t) => t.id));
    // Append new tracks to queue and advance index by 1 (same as vanilla).
    // A partir daqui quem abastece a fila é o autoplay — proveniência
    // "radio", pra contOrigin logar as continuações como "autoplay".
    const newQueue = [...player.queue, ...tracks];
    const newIndex = player.queueIndex + 1;
    setQueue(newQueue, newIndex, "open", { kind: "radio" });
    const next = newQueue[newIndex];
    if (next) await playTrack(next, "autoplay", contContextId());
  } catch (e) {
    console.error("[autoplay] failed:", e);
  }
}

// Radio top-up: while shuffle is on and the queue is running dry, append
// fresh recommendations seeded by the current track so playback continues
// gaplessly. Distinct from doAutoplay, which only fires when the queue
// hits zero and forces a track switch.
async function prefetchRadio(seedId: string) {
  try {
    // Lookahead 1 — mesma razão de doAutoplay. Disparado quando o
    // player chega às 2 últimas posições da queue (ver TrackEnded
    // handler). Garante 1 track sempre à frente, recalculada com
    // base no que toca agora.
    const { exclude, negatives, mixSlot } = radioFetchArgs();
    const tracks = await libAutoplayNext(seedId, exclude, negatives, 1, mixSlot);
    if (!tracks.length) return;
    registerSeen(tracks.map((t) => t.id));
    advanceMix(tracks.map((t) => t.id));
    // Re-passa a proveniência radio — o setQueue com defaults zerava o
    // source e o chip virava "solta" no primeiro top-up (e o contOrigin
    // perdia o mapeamento radio→autoplay).
    setQueue([...player.queue, ...tracks], player.queueIndex, "open", { kind: "radio" });
  } catch (e) {
    console.error("[shuffle] radio prefetch failed:", e);
  }
}

/** Skip no FIM da fila (pb-next/MPRIS sem próxima track): ainda é
    rejeição — na rodada de rádio registra o skip cedo e semeia o
    autoplay pela última faixa ACEITA, não pela rejeitada. */
async function skipIntoAutoplay(
  skippedTrack: import("../tauri").Track | null,
  posAtSkip: number,
  durAtSkip: number,
) {
  if (!skippedTrack?.id) return;
  if (player.queueSource?.kind === "radio") {
    ensureOpenRadioSession();
    registerSkipIfEarly(skippedTrack.id, posAtSkip, durAtSkip);
    await doAutoplay(currentSession().lastAcceptedId ?? skippedTrack.id);
  } else {
    await doAutoplay(skippedTrack.id);
  }
}

/** Fase 3 do session-awareness: reação a skip manual (botão next, MPRIS
    next, clique em "Up next" na queue) enquanto a fila ativa é uma
    station OU rádio — registra rejeição de sessão se o skip foi cedo,
    trunca a cauda ainda não tocada da fila e dispara o re-fetch
    imediatamente (não espera chegar perto do fim).

    Trunca só o que vem DEPOIS do índice NOVO (pós-avanço/pulo, já
    refletido em player.queueIndex quando isto é chamado): o preload
    gapless (playerEnqueueNext, ver TrackStarted acima) só aponta 1
    posição à frente do índice ANTERIOR ao skip — que é sempre <= o novo
    índice. Cortar estritamente depois do novo índice nunca remove o que
    já foi pré-carregado no engine, então o truncamento pode ser síncrono
    ao clique (não precisa adiar pro próximo TrackStarted). */
function reactToQueueSkip(
  skippedTrack: import("../tauri").Track | null,
  posAtSkip: number,
  durAtSkip: number,
) {
  const kind = player.queueSource?.kind;
  if (kind === "station") {
    if (skippedTrack?.id) {
      registerSkipIfEarly(skippedTrack.id, posAtSkip, durAtSkip);
    }
    setPlayer("queue", (q) => q.slice(0, player.queueIndex + 1));
    void topUpStation();
  } else if (kind === "radio") {
    // Paridade da Fase 3 pro rádio (forense 18/08): registra a rejeição,
    // trunca a cauda pré-computada com a vibe da rejeitada e re-fetcha JÁ,
    // semeado pela última faixa ACEITA — semear pela skipada fazia o
    // picker caminhar pra dentro da vizinhança rejeitada (sessões de
    // martelo com 95% de skip).
    ensureOpenRadioSession();
    if (skippedTrack?.id) {
      registerSkipIfEarly(skippedTrack.id, posAtSkip, durAtSkip);
    }
    // A cauda truncada não vai tocar: as faixas dela que o RÁDIO serviu
    // devolvem o slot ao ciclo da mistura 2:1 (as postas na fila à mão
    // nunca ocuparam slot).
    rewindMix(player.queue.slice(player.queueIndex + 1).map((t) => t.id));
    setPlayer("queue", (q) => q.slice(0, player.queueIndex + 1));
    const seed = currentSession().lastAcceptedId ?? player.currentTrack?.id;
    if (seed) void prefetchRadio(seed);
  }
}

/** Toca uma track da lista "Up next" (QueueDrawer/Queue.tsx). Distinto de
    advanceQueue/retreatQueue (sempre ±1): o clique pode pular mais de uma
    posição de uma vez. Só reage como skip de sessão (Fase 3) quando o
    índice clicado está À FRENTE do atual — clicar em algo já tocado
    (Now playing/History) é replay/rewind, não rejeição, e não mexe no
    índice da fila (mesmo comportamento de antes). */
export async function playQueueUpcoming(track: import("../tauri").Track) {
  const idx = player.queue.findIndex((t) => t === track);
  const skippedTrack = player.currentTrack;
  const posAtSkip = player.positionSecs;
  const durAtSkip = player.durationSecs;
  if (idx > player.queueIndex && jumpToQueueIndex(idx)) {
    await playTrack(track, contOrigin("queue"), contContextId());
    reactToQueueSkip(skippedTrack, posAtSkip, durAtSkip);
  } else {
    await playTrack(track, contOrigin("queue"), contContextId());
  }
}

export async function playTrack(
  track: import("../tauri").Track,
  origin = "manual",
  contextId?: string,
) {
  setPlayer({
    currentTrack: track,
    durationSecs: (track.duration_ms ?? 0) / 1000,
    positionSecs: 0,
    isTransitioning: true,
  });

  // Like state
  if (track.id) {
    libIsLiked(track.id).then(setLiked).catch(() => setLiked(false));
  } else {
    setLiked(false);
  }

  // O play só conta (record_play, 1x por play) depois que o motor aceitou:
  // faixa que não tocou não sobe a contagem.
  try {
    await playerPlay(track.path, origin, track.id ?? null, contextId ?? null);
  } catch (e) {
    // Compara pelo caminho: o store devolve proxy, nunca o objeto passado.
    if (player.currentTrack?.path === track.path) setPlayer("isTransitioning", false);
    failNotice(
      "Não consegui tocar esta faixa. O arquivo pode ter sido movido; reescaneie a biblioteca.",
      e,
      () => { void playTrack(track, origin, contextId); },
    );
    return;
  }

  if (track.id) {
    libRecordPlay(track.id).catch(console.error);
  }
}
