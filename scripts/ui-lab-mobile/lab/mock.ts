/* ============================================================
   ui-lab-mobile/lab/mock.ts — respostas dos comandos IPC do app do
   CELULAR (contrato: docs/android/ipc-contrato-v0.md, src/mobile/ipc.ts).

   Reaproveita do lab do desktop o `window.__TAURI__` falso (bus.ts) e a
   fixture sintética (scripts/ui-lab/fixtures/synth): as 59 faixas viram
   o acervo do aparelho (caminho em /storage/emulated/0/Music, arquivo
   .opus, como o phone_sync_encode.py entrega), as pastas de 1º nível
   viram playlists e as stations ganham `pool_size`.

   Diferença para o desktop: os eventos do plugin (state_changed,
   track_changed, position, fft, updater_progress) chegam por `Channel`
   (register_listener), não pelo plugin de eventos.

   Estados (`?state=`):
     normal     — acervo, fila e faixa tocando;
     vazio      — acervo vazio, nada tocando, sem stations nem recentes;
     erro       — toda LEITURA do acervo rejeita;
     carregando — toda LEITURA fica pendente.
   `?fail=cmd,cmd` e `?pend=cmd,cmd` fazem o mesmo por comando (ex.:
   `pend=lib_list_stations` mostra "Carregando stations…" com o acervo
   carregado).
   ============================================================ */

import { noteMissing, runCallback, setDispatcher } from "../../ui-lab/lab/bus";

export type MState = "normal" | "vazio" | "erro" | "carregando";

export interface SynthData {
  t0: number;
  tracks: any[];
  history: string[];
  lyrics: Record<string, { t: number; line: string; header: boolean }[]>;
  album_color: Record<string, string>;
  now_playing: { queue_ids: string[]; index: number; position_ms: number } | null;
  aliases: Record<string, string>;
  stations: any[];
  playlists_extra?: string[];
}

export interface MobileOptions {
  state: MState;
  /** Faixa tocando: apelido da fixture ou id; "none" = nada tocando. */
  track: string;
  play: "playing" | "paused";
  /** Origem da fila (selo do mini e do Now Playing). */
  origin: string;
  fail: string[];
  pend: string[];
  /** Versão instalada que `app_version` devolve. */
  version: string;
}

const PLUGIN = "plugin:rustify-audio|";
/** O Tauri rejeita com a STRING do Rust, não com um Error. */
const ERR = "não consegui ler /storage/emulated/0/Music/.rustify/manifest.json: Permission denied (os error 13) (lab: --state erro)";

const READS = new Set([
  "lib_list_folders", "lib_list_folder_tracks", "lib_list_tracks", "lib_get_tracks_by_ids",
  "lib_similar_tracks", "lib_radio_start", "lib_list_stations", "lib_play_station",
  "lib_station_next", "lib_taste_positives", "lib_recent_plays", "lib_get_lyrics",
]);

interface Entry {
  trackId: string;
  origin: string;
  contextId: string | null;
  durationMs: number;
}

/** Faixa da fixture do desktop -> Track do manifest do celular. */
function toMobile(t: any, d: SynthData) {
  return {
    id: String(t.id),
    title: t.title,
    artist_name: t.artist_name ?? null,
    album_title: t.album_title ?? null,
    album_cover_path: t.album_cover_path ?? null,
    album_year: t.album_year ?? null,
    duration_ms: t.duration_ms,
    path: String(t.path).replace(/^\/home\/lab\/Music\//, "/storage/emulated/0/Music/").replace(/\.flac$/i, ".opus"),
    lrc_path: d.lyrics[t.id]?.length ? String(t.path).replace(/\.flac$/i, ".lrc") : null,
    track_number: t.track_number ?? null,
    genre_name: t.genre_name ?? null,
    dominant_color: d.album_color[t.album_title] ?? null,
    liked_at: t.liked_at ?? null,
    like_updated_at: t.liked_at ?? null,
    quality_class: t.quality_class ?? null,
    quality_cutoff_hz: t.quality_cutoff_hz ?? null,
  };
}

/** Playlist = pasta de 1º nível do acervo. */
export const folderOf = (path: string) => /\/Music\/([^/]+)\//.exec(path)?.[1] ?? "";

export function installMobileMock(d: SynthData, o: MobileOptions) {
  const empty = o.state === "vazio";
  const all = empty ? [] : d.tracks.map((t) => toMobile(t, d));
  const byId = new Map(all.map((t) => [t.id, t]));
  const shift = Math.floor(Date.now() / 1000) - d.t0;
  for (const t of all) {
    if (t.liked_at != null) t.liked_at += shift;
    if (t.like_updated_at != null) t.like_updated_at += shift;
  }

  const folderNames = [...new Set(all.map((t) => folderOf(t.path)))].sort((a, b) => a.localeCompare(b, "pt-BR"));
  const folders = folderNames.map((name) => ({ name, track_count: all.filter((t) => folderOf(t.path) === name).length }));
  // Pasta que existe no aparelho e ainda não tem faixa indexada ("Pasta vazia").
  if (!empty) for (const name of d.playlists_extra ?? []) folders.push({ name, track_count: 0 });

  const stations = empty
    ? []
    : d.stations.map((s, i) => ({
        id: s.id,
        name: s.name,
        icon: s.icon,
        tone: s.tone,
        desc: s.desc,
        kind: s.kind,
        query: s.query ?? null,
        // A última sai sem candidatas: o card apagado com "sem candidatas no acervo".
        pool_size: i === d.stations.length - 1 ? 0 : 212 - i * 57,
      }));

  // ── Player: fila nativa de mentira ─────────────────────────────────
  const idOf = (name: string) => d.aliases[name] ?? name;
  const startId = empty || o.state !== "normal" || o.track === "none" ? null : idOf(o.track);
  let queue: Entry[] = [];
  let index = -1;
  let positionMs = 0;
  let isPlaying = false;
  if (startId && byId.has(startId)) {
    const cur = byId.get(startId)!;
    const ctx = o.origin === "playlist" ? folderOf(cur.path) : o.origin === "station" ? stations[0]?.id ?? null : null;
    const ids = (d.now_playing?.queue_ids ?? []).filter((id) => id !== startId && byId.has(id));
    // Duas já tocadas, a atual e o resto a seguir: a tela da Fila mostra as três seções.
    const order = [...ids.slice(0, 2), startId, ...ids.slice(2)];
    queue = order.map((id) => ({ trackId: id, origin: o.origin, contextId: ctx, durationMs: byId.get(id)!.duration_ms }));
    index = 2;
    positionMs = Math.min(d.now_playing?.position_ms ?? 47000, cur.duration_ms - 1000);
    isPlaying = o.play === "playing";
  }
  const pstate = () => ({
    status: index >= 0 ? "ready" : "idle",
    index,
    trackId: queue[index]?.trackId ?? null,
    positionMs,
    durationMs: queue[index]?.durationMs ?? 0,
    isPlaying,
    count: queue.length,
  });
  const snapshot = () => ({ items: queue.map((e) => ({ ...e })), index });

  // ── Canais do plugin ───────────────────────────────────────────────
  const channels: { event: string; id: number; n: number }[] = [];
  const emitPlugin = (event: string, payload: unknown) => {
    for (const c of channels) if (c.event === event) runCallback(c.id, { message: payload, index: c.n++ });
  };
  const moved = (event = "track_changed") => {
    positionMs = 0;
    emitPlugin(event, pstate());
  };

  let update: Record<string, unknown> = {
    installed: o.version, latest: o.version, available: false, apkUrl: null, sha256: null, size: 0, canInstall: true,
  };
  let installResult: { status: string } = { status: "started" };

  const tracksOf = (ids: string[]) => ids.map((id) => byId.get(id)).filter(Boolean);
  const fromItems = (items: any[], origin: string, contextId: string | null): Entry[] =>
    items.map((it) => ({
      trackId: String(it.trackId),
      origin: it.origin ?? origin,
      contextId: it.contextId !== undefined ? it.contextId : contextId,
      durationMs: it.durationMs ?? 0,
    }));

  const H: Record<string, (a: Record<string, any>) => unknown> = {
    // biblioteca
    lib_list_folders: () => folders,
    lib_list_folder_tracks: (a) => all.filter((t) => folderOf(t.path) === a.name),
    lib_list_tracks: () => all,
    lib_get_tracks_by_ids: (a) => tracksOf(a.ids ?? []),
    lib_rescan: () => all.length,
    // inteligência local
    lib_similar_tracks: (a) => all.filter((t) => t.id !== a.id).slice(0, a.k ?? 20),
    lib_radio_start: (a) => ({ tracks: all.filter((t) => t.id !== a.id).slice(0, a.limit ?? 30), layer: "vector" }),
    lib_list_stations: () => stations,
    lib_play_station: (a) => all.slice(0, a.limit ?? 40),
    lib_station_next: (a) => all.filter((t) => !(a.excludeIds ?? []).includes(t.id)).slice(0, a.limit ?? 10),
    lib_taste_positives: () => all.filter((t) => t.liked_at != null).slice(0, 12),
    lib_recent_plays: (a) => tracksOf(empty ? [] : d.history.map(String)).slice(0, a.limit ?? 8),
    lib_get_lyrics: (a) => d.lyrics[a.trackId] ?? [],
    // continuidade
    continuity_arm: () => null,
    continuity_set_enabled: () => null,
    continuity_note_skip: () => null,
    continuity_status: () => ({
      enabled: true, mode: "radio", contextId: null, seen: 0, negatives: 0, negativeIds: [], journalCursor: 0,
      lastTopupAt: 0, lastError: null,
    }),
    app_version: () => o.version,
    // plugin rustify-audio
    initialize: () => null,
    register_listener: (a) => {
      channels.push({ event: String(a.event), id: Number(a.handler?.id ?? a.handler), n: 0 });
      return null;
    },
    remove_listener: (a) => {
      const i = channels.findIndex((c) => c.event === a.event && c.id === a.channelId);
      if (i >= 0) channels.splice(i, 1);
      return null;
    },
    set_queue: (a) => {
      queue = fromItems(a.items ?? [], a.origin, a.contextId ?? null);
      index = queue.length ? Math.min(a.startIndex ?? 0, queue.length - 1) : -1;
      isPlaying = a.playNow !== false && index >= 0;
      moved();
      return null;
    },
    play: () => {
      isPlaying = index >= 0;
      emitPlugin("state_changed", pstate());
      return null;
    },
    pause: () => {
      isPlaying = false;
      emitPlugin("state_changed", pstate());
      return null;
    },
    next: () => {
      if (index < 0 || index >= queue.length - 1) return { moved: false };
      index += 1;
      moved();
      return { moved: true };
    },
    previous: () => {
      if (index <= 0) return { moved: false };
      index -= 1;
      moved();
      return { moved: true };
    },
    seek_to: (a) => {
      positionMs = a.positionMs ?? 0;
      emitPlugin("position", pstate());
      return null;
    },
    skip_to_index: (a) => {
      if (a.index >= 0 && a.index < queue.length) {
        index = a.index;
        moved();
      }
      return null;
    },
    get_state: () => pstate(),
    get_queue: () => snapshot(),
    truncate_queue: (a) => {
      queue = queue.slice(0, Math.max(index + 1, a.fromIndex ?? queue.length));
      return snapshot();
    },
    shuffle_upcoming: () => {
      // Determinístico: inverte a cauda (o lab não sorteia).
      queue = [...queue.slice(0, index + 1), ...queue.slice(index + 1).reverse()];
      return snapshot();
    },
    set_repeat_mode: () => null,
    set_like: () => ({ seq: 1 }),
    widget_set_liked: () => null,
    widget_take_pending: () => ({ openNowPlaying: false, likes: [] }),
    add_items: (a) => {
      const add = fromItems(a.items ?? [], a.origin, a.contextId ?? null);
      if (a.mode === "next") queue.splice(index + 1, 0, ...add);
      else queue.push(...add);
      return snapshot();
    },
    updater_check: () => update,
    updater_install: () => installResult,
  };

  const fail = new Set(o.fail);
  const pend = new Set(o.pend);
  setDispatcher(async (cmd, args) => {
    const name = cmd.startsWith(PLUGIN) ? cmd.slice(PLUGIN.length) : cmd;
    if (pend.has(name) || (o.state === "carregando" && READS.has(name))) return new Promise(() => {});
    if (fail.has(name) || (o.state === "erro" && READS.has(name))) throw ERR;
    const h = H[name];
    if (!h) {
      noteMissing(cmd);
      throw `[lab] comando sem resposta no mock: ${cmd}`;
    }
    return h(args ?? {});
  });

  return {
    handlers: Object.keys(H),
    tracks: all,
    folders,
    stations,
    current: () => (index >= 0 ? byId.get(queue[index].trackId) ?? null : null),
    emitPlugin,
    /** O que o próximo `updater_check` / `updater_install` devolve. */
    setUpdate: (u: Record<string, unknown>) => (update = { ...update, ...u }),
    setInstallResult: (r: { status: string }) => (installResult = r),
  };
}

export type MobileMock = ReturnType<typeof installMobileMock>;
