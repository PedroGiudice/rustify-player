/* ============================================================
   ui-lab/lab/mock.ts — respostas de TODOS os comandos IPC do desktop.

   A lista de comandos sai do código (`node scripts/ui-lab/coverage.mjs`
   compara com `HANDLERS` e falha se faltar algum). Formatos espelham o que
   o Rust serializa (tipos em src/tauri.ts; Track = payload_to_track do
   query.rs). Agregados (álbuns, artistas, playlists, gêneros) saem das
   faixas da fixture, então as fixtures sintéticas e as reais usam o mesmo
   código.

   Estados (`?state=`):
     normal     — a fixture como veio;
     vazio      — acervo vazio, filas vazias, sem sessão para retomar;
     erro       — toda LEITURA rejeita ("Qdrant fora do ar");
     carregando — toda LEITURA fica pendente para sempre.
   Comandos de infraestrutura (tema, fontes, DSP, volume, ponte, player)
   respondem igual nos quatro estados: sem eles nem a casca do app monta.
   ============================================================ */

import { emit, noteMissing, setDispatcher, type Handler } from "./bus";
import { feedPosition, seekFeed, setFeedTrack, startFeeds, stopFeeds } from "./feeds";

export type LabState = "normal" | "vazio" | "erro" | "carregando";

export interface LabData {
  kind: string;
  t0: number;
  tracks: any[];
  history: string[];
  lyrics: Record<string, { t: number; line: string; header: boolean }[]>;
  album_color: Record<string, string>;
  album_palette: Record<string, string[]>;
  now_playing: {
    queue_ids: string[];
    index: number;
    position_ms: number;
    queue_scope: string;
    queue_source_kind: string | null;
    queue_source_name: string | null;
  } | null;
  aliases: Record<string, string>;
  stations: any[];
  mood_vocab: { moods: string[]; activities: string[]; genres: string[] };
  crate_jobs: any[];
  tidal: { jobs: any[]; pastas: string[] };
  radio_excluded: { familiarity_ready: boolean; tracks: any[] };
  sync: any[];
  playlists_extra?: string[];
}

export interface LabOptions {
  state: LabState;
  /** Faixa tocando: id ou apelido da fixture; "none" = sem sessão. */
  track: string | null;
  /** "playing" | "paused". */
  play: string;
  themes: Record<string, { vars: Record<string, string>; contrast: unknown[] }>;
  themeIndex: { filename: string; name: string; author: string }[];
}

const INFRA = new Set([
  "load_theme", "list_themes", "watch_theme", "unwatch_theme", "list_system_fonts",
  "bridge_get_status", "bridge_set_enabled", "norm_get_state", "norm_set_enabled", "norm_get_target",
  "norm_set_target", "player_set_volume", "player_pause", "player_resume", "player_seek",
  "player_enqueue_next", "player_set_origin", "player_play", "player_load_paused", "persist_save_state",
  "spectrum_subscribe", "spectrum_unsubscribe", "get_media_port", "list_shapes", "list_backgrounds",
  "get_system_resources", "restart_app", "install_update", "check_for_update", "lib_rescan", "get_state",
]);

const ERR = "Qdrant fora do ar (lab: --state erro)";

// ── Tempo: fixture em T0, deslocada para agora ─────────────────────────

function shiftTimes(d: LabData) {
  const delta = Math.floor(Date.now() / 1000) - d.t0;
  const sh = (v: unknown) => (typeof v === "number" ? v + delta : v);
  const fixTrack = (t: any) => {
    t.last_played = sh(t.last_played);
    t.indexed_at = sh(t.indexed_at);
    t.liked_at = sh(t.liked_at);
  };
  d.tracks.forEach(fixTrack);
  d.radio_excluded?.tracks.forEach((t) => {
    fixTrack(t);
    t.radio.never_at = sh(t.radio.never_at);
    t.radio.released_at = sh(t.radio.released_at);
  });
  d.stations.forEach((s) => (s.stats.last_played_at = sh(s.stats.last_played_at)));
  d.crate_jobs.forEach((j) => (j.created_at = sh(j.created_at)));
  d.sync.forEach((s) => (s.last_batch_at = sh(s.last_batch_at)));
}

function emptied(d: LabData): LabData {
  return {
    ...d,
    tracks: [],
    history: [],
    lyrics: {},
    now_playing: null,
    stations: [],
    crate_jobs: [],
    tidal: { jobs: [], pastas: d.tidal.pastas },
    radio_excluded: { familiarity_ready: true, tracks: [] },
    sync: [],
    playlists_extra: [],
  };
}

// ── Utilidades ─────────────────────────────────────────────────────────

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function seeded(seed: number) {
  let x = seed || 1;
  return () => ((x = Math.imul(x ^ (x >>> 15), 2246822507) ^ Math.imul(x ^ (x >>> 13), 3266489909)) >>> 0) / 4294967296;
}

const norm = (s: string | null | undefined) =>
  (s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function trackSort(a: any, b: any) {
  return (
    (a.album_title ?? "").localeCompare(b.album_title ?? "") ||
    (a.disc_number ?? 1) - (b.disc_number ?? 1) ||
    (a.track_number ?? 0) - (b.track_number ?? 0)
  );
}

export function installMock(raw: LabData, opts: LabOptions) {
  shiftTimes(raw);
  const data = opts.state === "vazio" ? emptied(raw) : raw;
  const byId = new Map<string, any>(data.tracks.map((t) => [t.id, t]));
  const liked = new Set<string>(data.tracks.filter((t) => t.liked_at).map((t) => t.id));

  const resolveTrack = (key: string | null): string | null => {
    if (!key || key === "none") return null;
    return data.aliases[key] ?? (byId.has(key) ? key : null);
  };

  function albums(filter: { artist?: string; genre?: string }) {
    const map = new Map<string, any>();
    for (const t of data.tracks) {
      if (filter.artist && t.artist_name !== filter.artist) continue;
      if (filter.genre && t.genre_name !== filter.genre) continue;
      const k = `${t.album_title}\u0000${t.artist_name}`;
      const a = map.get(k) ?? { title: t.album_title ?? "", artist_name: t.artist_name, cover_path: t.album_cover_path, year: t.album_year, track_count: 0 };
      a.track_count++;
      map.set(k, a);
    }
    return [...map.values()].sort((a, b) => a.title.localeCompare(b.title));
  }

  function artists(filter: { genre?: string }) {
    const map = new Map<string, any>();
    for (const t of data.tracks) {
      if (filter.genre && t.genre_name !== filter.genre) continue;
      const name = t.artist_name ?? "";
      const a = map.get(name) ?? { name, sort_name: null, track_count: 0, album_count: 0, cover_path: null, _albums: new Map<string, number>() };
      a.track_count++;
      a._albums.set(t.album_title, (a._albums.get(t.album_title) ?? 0) + 1);
      map.set(name, a);
    }
    return [...map.values()]
      .map((a) => {
        const top = [...a._albums.entries()].sort((x: any, y: any) => y[1] - x[1])[0]?.[0];
        const cover = data.tracks.find((t) => t.artist_name === a.name && t.album_title === top)?.album_cover_path ?? null;
        return { name: a.name, sort_name: null, track_count: a.track_count, album_count: a._albums.size, cover_path: cover };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function folders() {
    const map = new Map<string, any>();
    for (const t of data.tracks) {
      const f = map.get(t.genre_name) ?? { name: t.genre_name, track_count: 0, cover_path: null, cover_paths: [] as string[] };
      f.track_count++;
      if (t.album_cover_path && !f.cover_paths.includes(t.album_cover_path) && f.cover_paths.length < 4) f.cover_paths.push(t.album_cover_path);
      f.cover_path = f.cover_paths[0] ?? null;
      map.set(t.genre_name, f);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  function listTracks(a: Record<string, any>) {
    let out = data.tracks.filter(
      (t) =>
        (!a.album || t.album_title === a.album) &&
        (!a.artist || t.artist_name === a.artist) &&
        (!a.genre || t.genre_name === a.genre) &&
        (a.indexedSince == null || (t.indexed_at ?? 0) >= a.indexedSince),
    );
    if (a.indexedSince != null) out = out.sort((x, y) => (y.indexed_at ?? 0) - (x.indexed_at ?? 0));
    else out = out.sort(trackSort);
    return out.slice(0, a.limit ?? 5000).map(withLike);
  }

  function withLike(t: any) {
    return { ...t, liked_at: liked.has(t.id) ? t.liked_at ?? Math.floor(Date.now() / 1000) : null };
  }

  function pick(n: number, exclude: Set<string>, seed: string) {
    const rnd = seeded(hash(seed));
    const pool = data.tracks.filter((t) => !exclude.has(t.id));
    const out: any[] = [];
    while (out.length < n && pool.length) out.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
    return out.map(withLike);
  }

  function listenStats(a: { artist?: string | null; album?: string | null }) {
    const ts = data.tracks.filter((t) => (!a.artist || t.artist_name === a.artist) && (!a.album || t.album_title === a.album)).sort(trackSort);
    const q = { sem_corte: 0, provavel_lossy: 0, lossy: 0, hires_de_cd: 0, unmeasured: 0, lowest_cutoff_hz: null as number | null };
    for (const t of ts) {
      if (t.quality_class && t.quality_class in q) (q as any)[t.quality_class]++;
      else q.unmeasured++;
      if ((t.quality_class === "lossy" || t.quality_class === "provavel_lossy") && t.quality_cutoff_hz)
        q.lowest_cutoff_hz = Math.min(q.lowest_cutoff_hz ?? Infinity, t.quality_cutoff_hz);
    }
    const per = ts.map((t) => ({
      track_id: t.id,
      full_listens: Math.floor((t.play_count ?? 0) * 0.7),
      plays: t.play_count ?? 0,
      last_played_at: t.last_played ?? null,
      last_ended_at: t.last_played ?? null,
    }));
    const lp = per.reduce<number | null>((m, p) => (p.last_played_at && (!m || p.last_played_at > m) ? p.last_played_at : m), null);
    return {
      familiarity_ready: true,
      tracks: ts.length,
      listened_tracks: per.filter((p) => p.full_listens > 0).length,
      full_listens: per.reduce((s, p) => s + p.full_listens, 0),
      plays: per.reduce((s, p) => s + p.plays, 0),
      last_played_at: lp,
      last_ended_at: lp,
      quality: q,
      per_track: per,
    };
  }

  function trackInfo(t: any) {
    return {
      path: t.path,
      sample_rate: t.sample_rate ?? 44100,
      bit_depth: t.bit_depth ?? 16,
      channels: t.channels ?? 2,
      duration: { secs: Math.floor((t.duration_ms ?? 0) / 1000), nanos: 0 },
    };
  }

  // ── Player falso ────────────────────────────────────────────────────
  let playingId: string | null = null;
  let isPlaying = false;

  function startTrack(id: string | null, path: string, positionMs: number, autoplay: boolean) {
    const t = (id && byId.get(id)) || data.tracks.find((x) => x.path === path);
    if (!t) return;
    playingId = t.id;
    stopFeeds();
    setFeedTrack(t.id, t.sample_rate ?? 44100, positionMs);
    emit("player-state", { TrackStarted: trackInfo(t), track_id: t.id });
    if (positionMs > 0) seekFeed(positionMs);
    if (autoplay) play();
    else {
      isPlaying = false;
      emit("player-state", { StateChanged: "Paused", track_id: t.id });
    }
  }

  function play() {
    if (!playingId) return;
    isPlaying = true;
    emit("player-state", { StateChanged: "Playing", track_id: playingId });
    startFeeds();
  }

  function pause() {
    if (!playingId) return;
    isPlaying = false;
    stopFeeds();
    emit("player-state", { StateChanged: "Paused", track_id: playingId });
  }

  const ok = () => null;
  const startId = resolveTrack(opts.track);
  let bridgeEnabled = false;

  const H: Record<string, Handler> = {
    // ── tema, fontes, ponte, loudness ──
    list_themes: () => opts.themeIndex,
    load_theme: ({ filename }) => {
      const key = String(filename).replace(/\.yaml$/, "");
      const th = opts.themes[key];
      if (!th) throw new Error(`Não consegui ler o arquivo ${filename} (lab: tema sem fixture).`);
      return th;
    },
    watch_theme: ok,
    unwatch_theme: ok,
    list_system_fonts: () => ["Baumans", "Fraunces", "Instrument Sans", "Inter", "JetBrains Mono", "Righteous"],
    bridge_get_status: () => ({ enabled: bridgeEnabled, clients: 0 }),
    bridge_set_enabled: ({ enabled }) => ((bridgeEnabled = !!enabled), { enabled: bridgeEnabled, clients: 0 }),
    norm_get_state: () => true,
    norm_set_enabled: ok,
    norm_get_target: () => -14,
    norm_set_target: ok,
    get_media_port: () => 19876,
    list_shapes: () => [],
    list_backgrounds: () => [],
    get_system_resources: () => ({
      cpu_cores: [0.12, 0.3, 0.08, 0.22, 0.15, 0.4, 0.05, 0.18],
      cpu_overall: 0.19,
      ram_total: 16_000_000_000,
      ram_used: 7_200_000_000,
      ram_percent: 0.45,
      process_rss: 412_000_000,
      process_cpu: 0.06,
    }),
    check_for_update: () => ({ update_available: false, current: "lab", latest: "lab" }),
    install_update: ok,
    restart_app: ok,
    spectrum_subscribe: ok,
    spectrum_unsubscribe: ok,

    // ── player ──
    player_set_volume: ok,
    player_play: ({ path, trackId }) => (startTrack(trackId ?? null, path, 0, true), null),
    player_load_paused: ({ path, positionMs, trackId }) => {
      startTrack(trackId ?? null, path, positionMs ?? 0, opts.play === "playing");
      return null;
    },
    player_pause: () => (pause(), null),
    player_resume: () => (play(), null),
    player_seek: ({ seconds }) => (seekFeed((seconds ?? 0) * 1000), null),
    player_enqueue_next: ok,
    player_set_origin: ok,
    get_state: () => {
      const t = playingId ? byId.get(playingId) : null;
      return { current_track: t ? trackInfo(t) : null, current_library_track: t ? withLike(t) : null, is_playing: isPlaying };
    },
    persist_save_state: ok,
    persist_load_state: () => {
      const np = data.now_playing;
      if (!np || !startId) return null;
      let ids = np.queue_ids.filter((id) => byId.has(id));
      let index = ids.indexOf(startId);
      if (index < 0) {
        ids = [startId, ...ids.filter((id) => id !== startId)];
        index = 0;
      }
      return {
        track_id: startId,
        position_ms: np.position_ms,
        queue_ids: ids,
        queue_index: index,
        shuffle: np.queue_source_kind === "radio",
        repeat_mode: "off",
        recently_played: data.history.slice(0, 10),
        saved_at: Math.floor(Date.now() / 1000),
        queue_scope: np.queue_scope,
        queue_source_kind: np.queue_source_kind,
        queue_source_name: np.queue_source_name,
      };
    },

    // ── DSP: todos aceitam (o estado vive no localStorage do frontend) ──
    ...Object.fromEntries(
      [
        "dsp_set_bypass", "dsp_set_eq_enabled", "dsp_set_eq_mode", "dsp_set_eq_gain", "dsp_set_eq_band",
        "dsp_set_eq_filter_type", "dsp_set_eq_filter_mode", "dsp_set_eq_slope", "dsp_set_eq_solo", "dsp_set_eq_mute",
        "dsp_set_limiter_enabled", "dsp_set_limiter_threshold", "dsp_set_bass_bypass", "dsp_set_limiter_mode",
        "dsp_set_limiter_knee", "dsp_set_limiter_lookahead", "dsp_set_limiter_attack", "dsp_set_limiter_release",
        "dsp_set_limiter_gain", "dsp_set_limiter_boost", "dsp_set_limiter_sc_preamp", "dsp_set_limiter_stereo_link",
        "dsp_set_limiter_oversampling", "dsp_set_limiter_dither", "dsp_set_limiter_alr", "dsp_set_limiter_alr_attack",
        "dsp_set_limiter_alr_release", "dsp_set_bass_amount", "dsp_set_bass_drive", "dsp_set_bass_blend",
        "dsp_set_bass_freq", "dsp_set_bass_floor", "dsp_set_bass_floor_active", "dsp_set_bass_listen",
        "dsp_set_bass_levels",
      ].map((c) => [c, ok]),
    ),

    // ── acervo ──
    lib_snapshot: () => ({
      tracks_total: data.tracks.length,
      embeddings_done: data.tracks.filter((t) => t.embedding_status === "done").length,
      embeddings_pending: 0,
      embeddings_failed: 0,
      scan_in_progress: false,
    }),
    lib_list_genres: () => folders().map((f) => ({ name: f.name, track_count: f.track_count })),
    lib_list_albums: (a) => albums(a).slice(0, a.limit ?? Infinity),
    lib_list_artists: (a) => artists(a).slice(0, a.limit ?? Infinity),
    lib_list_tracks: (a) => listTracks(a),
    lib_get_tracks_by_ids: ({ ids }) => (ids as string[]).map((id) => byId.get(id)).filter(Boolean).map(withLike),
    lib_list_history: ({ limit }) => data.history.slice(0, limit ?? 50).map((id) => byId.get(id)).filter(Boolean).map(withLike),
    lib_list_liked: ({ limit }) =>
      data.tracks.filter((t) => liked.has(t.id)).sort((a, b) => (b.liked_at ?? 0) - (a.liked_at ?? 0)).slice(0, limit ?? 200).map(withLike),
    lib_shuffle: ({ limit }) => pick(limit ?? 50, new Set(), "shuffle"),
    lib_recommendations: () => {
      const mp = [...data.tracks].sort((a, b) => (b.play_count ?? 0) - (a.play_count ?? 0)).slice(0, 10);
      const never = data.tracks.filter((t) => !t.play_count && !t.last_played);
      return { most_played: mp.map(withLike), based_on_top: pick(10, new Set(mp.map((t) => t.id)), "top"), discover: never.slice(0, 10).map(withLike) };
    },
    lib_toggle_like: ({ trackId }) => (liked.has(trackId) ? liked.delete(trackId) : liked.add(trackId), liked.has(trackId)),
    lib_is_liked: ({ trackId }) => liked.has(trackId),
    lib_get_lyrics: ({ trackId }) => data.lyrics[trackId] ?? [],
    lib_record_play: ok,
    lib_rescan: ok,
    lib_autoplay_next: ({ trackId, excludeIds, limit }) =>
      pick(limit ?? 6, new Set([trackId, ...(excludeIds ?? [])]), `auto${trackId}`).map((t, i) => ({
        ...t,
        autoplay_reason: { kind: i % 3 === 2 ? "discovery" : "known", ended: i % 3 === 2 ? 0 : 4, liked: false, pool: "seed", seed_id: trackId },
        autoplay_pick: { kind: i % 3 === 2 ? "discovery" : "known", ended: i % 3 === 2 ? 0 : 4, liked: false },
      })),
    lib_search: ({ query, limit }) => {
      const q = norm(query);
      const lim = limit ?? 8;
      return {
        tracks: data.tracks.filter((t) => norm(`${t.title} ${t.artist_name} ${t.album_title}`).includes(q)).slice(0, lim).map(withLike),
        albums: albums({}).filter((a) => norm(`${a.title} ${a.artist_name}`).includes(q)).slice(0, lim),
        artists: artists({}).filter((a) => norm(a.name).includes(q)).slice(0, lim),
      };
    },
    lib_semantic_search: () => [],
    lib_mood_search: ({ query, limit }) => pick(limit ?? 50, new Set(), `mood${query}`),
    lib_list_folders: () => folders(),
    lib_list_folder_tracks: ({ folder }) => data.tracks.filter((t) => t.genre_name === folder).sort(trackSort).map(withLike),
    lib_list_playlists: () => [...new Set([...folders().map((f) => f.name), ...(data.playlists_extra ?? [])])].sort(),
    lib_move_tracks: ({ trackIds, destPlaylist }) => ({
      dest_playlist: destPlaylist,
      moved: 0,
      already_there: (trackIds as string[]).length,
      failed: 0,
      pending: 0,
      items: (trackIds as string[]).map((id) => ({ track_id: id, new_track_id: null, new_path: null, new_lrc_path: null, title: byId.get(id)?.title ?? null, status: "already_there", detail: null })),
    }),
    lib_track_profile: ({ trackId }) => {
      const rnd = seeded(hash(String(trackId)));
      const out: number[] = [];
      let v = 150;
      for (let i = 0; i < 400; i++) {
        const env = i < 12 ? i / 12 : i > 385 ? (400 - i) / 15 : 1;
        v += (rnd() - 0.5) * 22;
        v = Math.max(90, Math.min(240, v));
        out.push(Math.round(v * env + (i % 64 < 6 ? -40 : 0) * env));
      }
      return out;
    },
    lib_track_familiarity: ({ trackId }) => {
      const t = byId.get(trackId);
      return t ? { full_listens: Math.floor((t.play_count ?? 0) * 0.7), liked: liked.has(trackId) } : null;
    },
    lib_listen_stats: (a) => listenStats(a),
    lib_sync_status: () => data.sync,
    get_track_color: ({ trackId }) => {
      const t = byId.get(trackId);
      return data.album_color[t?.album_title] ?? "#7a7a7a";
    },
    get_track_palette: ({ trackId }) => {
      const t = byId.get(trackId);
      return data.album_palette[t?.album_title] ?? [data.album_color[t?.album_title] ?? "#7a7a7a"];
    },

    // ── rádio ──
    lib_radio_excluded: () => data.radio_excluded,
    lib_radio_refuse: ({ trackId, scope, stationId }) => radioChange(trackId, { never_at: scope === "never" ? Math.floor(Date.now() / 1000) : null, off_stations: scope === "station" ? [stationId] : [] }),
    lib_radio_return: ({ trackId }) => radioChange(trackId, { never_at: null, off_stations: [] }),
    lib_radio_restore: ({ trackId, state }) => radioChange(trackId, state),

    // ── stations ──
    lib_mood_vocabulary: () => data.mood_vocab,
    lib_list_stations: () => data.stations,
    lib_get_station: ({ id, limit }) => {
      const s = data.stations.find((x) => x.id === id);
      return s ? { ...s, tracks: pick(limit ?? 40, new Set(), `st${id}`) } : null;
    },
    lib_create_station: (a) => ({
      id: `${norm(a.name)}-${Date.now()}`, name: a.name, icon: a.icon ?? "lucide:sparkles", tone: a.tone ?? "tone-mint",
      desc: a.desc ?? "", kind: a.kind, seed_track_ids: a.seedTrackIds ?? [], query: a.query ?? null,
      stats: { played: 0, last_played_at: null, match_avg: null },
    }),
    lib_delete_station: () => true,
    lib_play_station: ({ id, limit }) => pick(limit ?? 40, new Set(), `st${id}`),
    lib_station_next: ({ stationId, excludeIds, limit }) => pick(limit ?? 6, new Set(excludeIds ?? []), `stn${stationId}`),

    // ── Crate: Soulseek, SoundCloud, Tidal ──
    slsk_status: () => ({ reachable: true, logged_in: true, network_connected: true, message: "conectado" }),
    slsk_search: () => "lab-search-1",
    slsk_results: () => ({ state: "done", elapsed_ms: 4200, responses_seen: 0, groups: [], note: null }),
    slsk_cancel_search: ok,
    slsk_dedup_probe: () => [],
    slsk_download: () => "job-new",
    slsk_jobs: () => data.crate_jobs,
    slsk_try_other_source: ({ jobId }) => jobId,
    slsk_cancel: ok,
    slsk_clear_finished: () => 0,
    crate_sc_search: () => [],
    crate_sc_resolve: () => { throw new Error("link não reconhecido (lab)"); },
    crate_sc_probe: () => ({ ext: "wav", size: 52_000_000, kbps_est: 1411, format_label: "WAV 16/44", allowed: true, reason: null }),
    crate_sc_artwork: () => "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
    crate_download: () => "job-new",
    crate_sources_status: () => ({ soundcloud: "token_ok", ffmpeg: true, uv: true, bandcamp_identity: true, tidal: "token_ok" }),
    crate_tidal_jobs: () => data.tidal,
    crate_tidal_enqueue: () => "t-new",
    crate_tidal_resend: ({ jobId }) => jobId,
    crate_tidal_search: ({ q }) => ({ q, top: null, faixas: [], albuns: [], artistas: [], playlists: [] }),
    crate_tidal_artist: () => { throw new Error("Tidal sem resposta (lab)"); },
    crate_tidal_preview: () => { throw new Error("Tidal sem resposta (lab)"); },
    crate_tidal_cover: () => "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
  };

  function radioChange(trackId: string, after: Record<string, unknown>) {
    const before = { never_at: null, off_stations: [], release_skips: 0, released_at: null };
    return { track_id: trackId, before, after: { ...before, ...after } };
  }

  setDispatcher(async (cmd, args) => {
    const h = H[cmd];
    if (!h) {
      noteMissing(cmd);
      throw new Error(`[lab] comando sem resposta no mock: ${cmd}`);
    }
    if (!INFRA.has(cmd) && !cmd.startsWith("dsp_")) {
      if (opts.state === "erro") throw ERR;
      if (opts.state === "carregando") return new Promise(() => {});
    }
    return h(args);
  });

  return {
    handlers: H,
    startId,
    positionMs: () => feedPosition(),
  };
}
