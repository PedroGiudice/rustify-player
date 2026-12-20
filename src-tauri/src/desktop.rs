use crate::{capture, device_identity, persistence, qdrant_process, slsk, sync_receiver};

/// cogmem (BGE-M3) para os vetores `lyrics`. IP tailnet da VM dedicada (extractlab,
/// desde 18/09/2026). O literal antigo apontava para a VPS desligada
/// (100.123.73.128) e cada letra nova falhava em silêncio após 30 s de timeout
/// (visto no log da cmr-auto em 13/10/2026). Override: RUSTIFY_LYRICS_EMBED_URL.
const LYRICS_EMBED_DEFAULT: &str = "http://100.64.242.118:3939";

use audio_engine::{
    Command as EngineCommand, Engine, EngineHandle, PlaybackState, StateUpdate, TrackInfo,
};
use library_indexer::radio_refusal::{self, RadioGate, RadioState};
use library_indexer::{
    familiarity, rerank, Album, AlbumFilter, Artist, ArtistFilter, EmbedClient, Genre, Indexer, IndexerConfig,
    IndexerHandle, LyricLine, PlaylistSearchResult, SearchResults,
    Track, TrackFilter, TrackOrder,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};

// ---------------------------------------------------------------------------
// State wrappers
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(crate) struct Library {
    pub(crate) handle: IndexerHandle,
    pub(crate) cache_dir: PathBuf,
    pub(crate) music_root: PathBuf,
    pub(crate) data_dir: PathBuf,
}
struct Player(Mutex<Option<EngineHandle>>);
// Qdrant state removed — IndexerHandle now owns the QdrantClient.
/// Keeps the Qdrant child process alive for the duration of the app.
/// Drop impl kills the process on app exit.
#[allow(dead_code)]
struct QdrantSidecar(Mutex<Option<qdrant_process::QdrantProcess>>);

/// Payload emitted to frontend via "audio-fft" event.
/// `stream_time_ms` is the track position (ms) this FFT frame belongs to.
///
/// Os campos `*_band_mag` / `rms_energy` carregam envelope beat-sync
/// computados no Rust (one-pole IIR no `fft_worker_loop`) e são consumidos
/// pelo SpectrumCanvas. Range 0..1, sempre. A reatividade do bg pondera
/// as três bandas via Tweaks (bgBassGain / bgMidGain / bgTrebleGain).
///
/// Snake-case é preservado para retro-compatibilidade com o frontend atual
/// que já consome `stream_time_ms` (sem `rename_all` no struct).
#[derive(Clone, Serialize)]
struct FftPayload {
    stream_time_ms: u64,
    magnitudes: Vec<u8>,
    low_band_mag: f32,
    mid_band_mag: f32,
    high_band_mag: f32,
    rms_energy: f32,
    /// Sample rate negociada pelo PipeWire (Hz). 0 enquanto nao
    /// negociado. Frontend usa pra calcular bin->banda do RTA
    /// 1/3 oitava ISO no overlay do EqCanvas.
    sample_rate: u32,
    /// Níveis lineares 0..1 por canal (monitor do sink, depois da cadeia DSP).
    /// RMS = último bloco de captura (~21 ms); pico = máximo desde o quadro
    /// anterior. Captura mono replica nos dois lados.
    level_l_rms: f32,
    level_r_rms: f32,
    level_l_peak: f32,
    level_r_peak: f32,
}

/// Refcount de assinantes do spectrum-emitter. Cada consumidor de `audio-fft`
/// (SpectrumCanvas do shell, overlay do EqCanvas, Visualizer) chama
/// `spectrum_subscribe` ao montar e `spectrum_unsubscribe` ao desmontar; o
/// emitter roda enquanto o contador for > 0. Antes era um `AtomicBool` global
/// (ultimo a chamar vencia), o que fazia o unsubscribe de um consumidor
/// desligar o feed dos demais.
struct SpectrumActive(Arc<AtomicUsize>);

/// Tira um assinante do contador, parando em 0: unsubscribe desbalanceado
/// nunca dá a volta para usize::MAX (o que deixaria o emitter preso ligado).
/// Laço de compare-exchange escrito à mão: o Rust 1.100 marca `fetch_update`
/// como deprecado e o substituto, `try_update`, não existe no 1.78 que o
/// workspace declara como mínimo.
fn release_subscriber(count: &AtomicUsize) {
    let mut cur = count.load(Ordering::Relaxed);
    while cur > 0 {
        match count.compare_exchange_weak(cur, cur - 1, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(now) => cur = now,
        }
    }
}

/// Snapshot of engine state, updated by the event-listener thread.
/// Read by the `get_state` command so the frontend can hydrate views
/// without waiting for the next event push.
///
/// `current_track` exposes the engine's decoder-level `TrackInfo` (path,
/// sample rate, channels, bit depth). `current_library_track` enriches
/// the snapshot with library metadata resolved by looking up
/// `current_track.path` in the indexer (title, artist, cover, lrc path,
/// ...). Both are cleared when playback stops.
#[derive(Default, Clone, Serialize)]
struct PlayerSnapshot {
    current_track: Option<TrackInfo>,
    current_library_track: Option<Track>,
    is_playing: bool,
    volume: f32,
    current_origin: Option<String>,
    current_track_id: Option<u64>,
    /// Identificador da RODADA de audição corrente (ex.: sessão de station),
    /// aditivo — Fase 2 do session-awareness. `None` fora de uma rodada
    /// rastreada (playlist, álbum, busca...).
    current_context_id: Option<String>,
    started_at: Option<i64>,
    last_position_ms: Option<i64>,
}

/// Escuta pendente da faixa corrente, já tirada do snapshot: o que basta
/// para gravar o `play_event` sem o lock preso. Usado no fim natural
/// (`track_ended`), no pulo (`track_skipped`) e no fechamento da janela.
#[derive(Debug, Clone, PartialEq)]
struct PendingPlay {
    track_id: u64,
    origin: String,
    started_at: i64,
    end_position_ms: u64,
    duration_ms: u64,
    context_id: Option<String>,
}

/// Tira a escuta pendente do snapshot e limpa os campos. Estado incompleto
/// (sem id, origem, início ou duração) devolve `None` e deixa tudo como
/// está, como o `flush_play_event` antigo fazia ao não gravar.
///
/// `ended_id` (A40): id da faixa que o ENGINE diz ter terminado. Se o
/// snapshot já é de outra faixa (o `player_play` da próxima chegou antes do
/// fim tardio da anterior), o fim não é desta escuta: `None`, slot intacto.
fn take_pending_play(snap: &mut PlayerSnapshot, ended_id: Option<u64>) -> Option<PendingPlay> {
    if let (Some(ended), Some(cur)) = (ended_id, snap.current_track_id) {
        if ended != cur {
            return None;
        }
    }
    let (track_id, origin, started_at, duration_ms) = match (
        snap.current_track_id,
        snap.current_origin.clone(),
        snap.started_at,
        snap.current_track
            .as_ref()
            .and_then(|t| t.duration)
            .map(|d| d.as_millis() as u64),
    ) {
        (Some(tid), Some(o), Some(s), Some(d)) => (tid, o, s, d),
        _ => return None,
    };
    let pending = PendingPlay {
        track_id,
        origin,
        started_at,
        end_position_ms: snap.last_position_ms.unwrap_or(0).max(0) as u64,
        duration_ms,
        context_id: snap.current_context_id.take(),
    };
    snap.current_origin = None;
    snap.current_track_id = None;
    snap.started_at = None;
    snap.last_position_ms = None;
    Some(pending)
}

/// Id de biblioteca das últimas faixas que o ENGINE carregou, pelo handle
/// dele (A40). O fim de uma faixa chega pelo handle; no gapless o
/// `TrackEnded(A)` sai antes do `TrackStarted(B)`, mas o frontend pode já
/// ter pedido B: guardar algumas entradas resolve o fim tardio de A.
#[derive(Debug, Default)]
struct EngineTrackIds {
    recent: std::collections::VecDeque<(audio_engine::TrackHandle, u64)>,
}

impl EngineTrackIds {
    const KEEP: usize = 4;

    fn note(&mut self, handle: audio_engine::TrackHandle, track_id: u64) {
        self.recent.retain(|(h, _)| *h != handle);
        self.recent.push_back((handle, track_id));
        while self.recent.len() > Self::KEEP {
            self.recent.pop_front();
        }
    }

    fn get(&self, handle: audio_engine::TrackHandle) -> Option<u64> {
        self.recent.iter().find(|(h, _)| *h == handle).map(|(_, id)| *id)
    }
}

/// Handle do engine a que o evento se refere, quando ele diz.
fn event_track_handle(ev: &StateUpdate) -> Option<audio_engine::TrackHandle> {
    match ev {
        StateUpdate::TrackStarted(info) => Some(info.handle),
        StateUpdate::TrackEnded(h) => Some(*h),
        StateUpdate::Position(p) => Some(p.track),
        StateUpdate::StateChanged(ps) => match ps {
            PlaybackState::Loading { track, .. }
            | PlaybackState::Playing { track, .. }
            | PlaybackState::Paused { track, .. } => Some(*track),
            PlaybackState::Error { track, .. } => *track,
            PlaybackState::Idle | PlaybackState::Stopped => None,
        },
        _ => None,
    }
}

/// Corpo do evento `player-state`: o JSON de sempre do `StateUpdate`
/// (`{"TrackEnded": 3}`, `{"Position": {...}}`) com `track_id` ao lado
/// quando se sabe de que faixa da biblioteca ele é (A40). Texto, porque o id
/// é u64 e passa de 2^53. O frontend descarta fim/posição de faixa que não
/// é a atual; quem não lê o campo (S24, código antigo) não percebe.
fn player_state_payload(ev: &StateUpdate, track_id: Option<u64>) -> serde_json::Value {
    let mut v = serde_json::to_value(ev).unwrap_or(serde_json::Value::Null);
    if let (Some(id), Some(obj)) = (track_id, v.as_object_mut()) {
        obj.insert("track_id".into(), serde_json::Value::String(id.to_string()));
    }
    v
}

/// Grava a escuta (I/O no Qdrant; nunca com o lock do snapshot preso).
fn write_play_event(indexer: &library_indexer::IndexerHandle, p: &PendingPlay, event_type: &str) -> bool {
    if let Err(e) = indexer.client().insert_play_event(
        event_type,
        p.track_id,
        &p.origin,
        p.started_at,
        unix_now(),
        p.end_position_ms,
        p.duration_ms,
        p.context_id.as_deref(),
    ) {
        tracing::warn!(?e, track_id = p.track_id, event_type, "failed to record play event");
        return false;
    }
    true
}

/// Grava a escuta numa thread própria: quem chama é a thread da janela
/// (`player_play`, `player_stop`) e não pode esperar o Qdrant (A40).
fn write_play_event_detached(
    indexer: &library_indexer::IndexerHandle,
    p: PendingPlay,
    event_type: &'static str,
) {
    let indexer = indexer.clone();
    let spawned = std::thread::Builder::new()
        .name("play-event-write".into())
        .spawn(move || {
            write_play_event(&indexer, &p, event_type);
        });
    if let Err(e) = spawned {
        tracing::warn!(error = %e, event_type, "play_event: thread de gravação não subiu");
    }
}
struct Snapshot(Arc<Mutex<PlayerSnapshot>>);

/// Port on which the local media HTTP server is listening.
/// Fixed at 19876 so the Tauri CSP can allowlist it statically.
struct MediaServerPort(u16);

// ---------------------------------------------------------------------------
// Error bridging — Tauri commands return Result<T, String>
// ---------------------------------------------------------------------------

fn parse_id(s: &str) -> Result<u64, String> {
    s.parse::<u64>().map_err(|e| format!("invalid track id: {e}"))
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

// ---------------------------------------------------------------------------
// A40: comando que fala com o Qdrant/disco nunca roda na thread da janela
// ---------------------------------------------------------------------------
//
// No Tauri 2, comando sem `async` roda na thread PRINCIPAL (a do WebKitGTK):
// com o Qdrant lento (leitura até 30 s no `QdrantClient`), fundo, barra e
// janela inteira paravam esperando. Todo comando de biblioteca é `async` e
// manda o trabalho para fora com [`off_main`]. O contrato de IPC (nome,
// argumentos, retorno) não muda: o frontend e o S24 não percebem.

/// Teto de espera dos comandos de leitura do caminho quente da barra (perfil,
/// familiaridade, cor da capa, letra): passando disso a UI segue sem o dado.
pub(crate) const IPC_QUICK: std::time::Duration = std::time::Duration::from_secs(5);
/// Teto das varreduras (listas, busca, rádio) e das escritas. Igual ao
/// timeout de leitura do `QdrantClient`: escrita que estoura o prazo ainda
/// pode terminar depois, então o teto não pode mentir antes do próprio client.
const IPC_SCAN: std::time::Duration = std::time::Duration::from_secs(30);

/// Roda `f` numa thread própria e espera no máximo `limit`. Estourado o
/// prazo, devolve erro na hora (o trabalho segue até terminar e o resultado
/// é descartado). Pânico em `f` vira erro, não derruba quem espera.
fn run_with_deadline<T: Send + 'static>(
    label: &'static str,
    limit: std::time::Duration,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = crossbeam_channel::bounded(1);
    std::thread::Builder::new()
        .name(format!("ipc-{label}"))
        .spawn(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| format!("{label}: thread não subiu: {e}"))?;
    match rx.recv_timeout(limit) {
        Ok(r) => r,
        Err(crossbeam_channel::RecvTimeoutError::Timeout) => {
            tracing::warn!(label, secs = limit.as_secs_f32(), "comando estourou o prazo");
            Err(format!("{label}: o acervo não respondeu em {} s", limit.as_secs()))
        }
        Err(crossbeam_channel::RecvTimeoutError::Disconnected) => {
            Err(format!("{label}: falhou sem resposta"))
        }
    }
}

/// [`run_with_deadline`] num thread do pool de bloqueio do runtime: o
/// comando `async` só aguarda, nunca prende a thread da janela.
pub(crate) async fn off_main<T: Send + 'static>(
    label: &'static str,
    limit: std::time::Duration,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || run_with_deadline(label, limit, f))
        .await
        .map_err(err)?
}

// ---------------------------------------------------------------------------
// Library commands
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_list_genres(lib: State<'_, Library>) -> Result<Vec<Genre>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_genres", IPC_SCAN, move || lib_list_genres_blocking(&lib)).await
}

fn lib_list_genres_blocking(lib: &Library) -> Result<Vec<Genre>, String> {
    lib.handle.list_genres().map_err(err)
}

/// Vocabulario pra UI de criacao de mood stations: moods/activities vem do
/// vocabulario canonico do parser (`MoodFilters::parse` so reconhece estes
/// tokens — ver `library_indexer::qdrant_client`), genres reusa a mesma
/// fonte de `lib_list_genres` (pastas de 1o nivel = generos).
#[derive(Debug, Clone, Serialize)]
pub struct MoodVocabulary {
    pub moods: Vec<String>,
    pub activities: Vec<String>,
    pub genres: Vec<String>,
}

#[tauri::command]
async fn lib_mood_vocabulary(lib: State<'_, Library>) -> Result<MoodVocabulary, String> {
    let lib = lib.inner().clone();
    off_main("lib_mood_vocabulary", IPC_SCAN, move || lib_mood_vocabulary_blocking(&lib)).await
}

fn lib_mood_vocabulary_blocking(lib: &Library) -> Result<MoodVocabulary, String> {
    let genres = lib
        .handle
        .list_genres()
        .map_err(err)?
        .into_iter()
        .map(|g| g.name)
        .collect();
    Ok(MoodVocabulary {
        moods: library_indexer::MOOD_VOCAB.iter().map(|s| s.to_string()).collect(),
        activities: library_indexer::ACTIVITY_VOCAB.iter().map(|s| s.to_string()).collect(),
        genres,
    })
}

#[tauri::command]
async fn lib_list_tracks(
    lib: State<'_, Library>,
    genre: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    limit: Option<usize>,
    indexed_since: Option<i64>,
) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_tracks", IPC_SCAN, move || {
        lib_list_tracks_blocking(&lib, genre, artist, album, limit, indexed_since)
    })
    .await
}

/// `indexed_since` (segundos Unix): só o que o ingest gravou desde então, da
/// chegada mais nova para a mais velha ("Chegou esta semana" da Home, B12).
fn lib_list_tracks_blocking(
    lib: &Library,
    genre: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    limit: Option<usize>,
    indexed_since: Option<i64>,
) -> Result<Vec<Track>, String> {
    let filter = TrackFilter {
        genre,
        artist,
        album,
        limit,
        indexed_since,
        order: if indexed_since.is_some() { TrackOrder::RecentlyAdded } else { TrackOrder::default() },
        ..Default::default()
    };
    let mut tracks = lib.handle.list_tracks(filter).map_err(err)?;
    for track in &mut tracks {
        if let Some(rel) = &track.album_cover_path {
            track.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(tracks)
}

#[tauri::command]
async fn lib_list_albums(lib: State<'_, Library>, artist: Option<String>, genre: Option<String>, limit: Option<usize>) -> Result<Vec<Album>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_albums", IPC_SCAN, move || lib_list_albums_blocking(&lib, artist, genre, limit)).await
}

fn lib_list_albums_blocking(
    lib: &Library,
    artist: Option<String>,
    genre: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<Album>, String> {
    let filter = AlbumFilter {
        artist,
        genre,
        limit,
    };
    let mut albums = lib.handle.list_albums(filter).map_err(err)?;

    // Resolve absolute cover paths
    for album in &mut albums {
        if let Some(rel) = &album.cover_path {
            album.cover_path = Some(lib.cache_dir.join(rel));
        }
    }

    Ok(albums)
}

#[tauri::command]
async fn lib_list_artists(lib: State<'_, Library>, genre: Option<String>, limit: Option<usize>) -> Result<Vec<Artist>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_artists", IPC_SCAN, move || lib_list_artists_blocking(&lib, genre, limit)).await
}

fn lib_list_artists_blocking(
    lib: &Library,
    genre: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<Artist>, String> {
    let filter = ArtistFilter {
        genre,
        limit,
    };
    let mut artists = lib.handle.list_artists(filter).map_err(err)?;
    // Capa do artista (B3): caminho relativo ao cache, como a do álbum.
    for artist in &mut artists {
        if let Some(rel) = &artist.cover_path {
            artist.cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(artists)
}

#[tauri::command]
async fn lib_search(lib: State<'_, Library>, query: String, limit: Option<usize>) -> Result<SearchResults, String> {
    let lib = lib.inner().clone();
    off_main("lib_search", IPC_SCAN, move || lib_search_blocking(&lib, query, limit)).await
}

fn lib_search_blocking(
    lib: &Library,
    query: String,
    limit: Option<usize>,
) -> Result<SearchResults, String> {
    let mut results = lib
        .handle
        .search(&query, limit.unwrap_or(20))
        .map_err(err)?;

    // Resolve absolute cover paths in albums search results
    for album in &mut results.albums {
        if let Some(rel) = &album.cover_path {
            album.cover_path = Some(lib.cache_dir.join(rel));
        }
    }

    // Resolve absolute cover paths in tracks search results
    for track in &mut results.tracks {
        if let Some(rel) = &track.album_cover_path {
            track.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }

    Ok(results)
}

#[tauri::command]
async fn lib_semantic_search(lib: State<'_, Library>, query: String, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_semantic_search", IPC_SCAN, move || lib_semantic_search_blocking(&lib, query, limit)).await
}

fn lib_semantic_search_blocking(
    lib: &Library,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let client = lib.handle.client();
    // Mesmo endpoint/override do setup — o literal fixo aqui ignorava o
    // RUSTIFY_LYRICS_EMBED_URL documentado.
    let lyrics_url = std::env::var("RUSTIFY_LYRICS_EMBED_URL")
        .unwrap_or_else(|_| LYRICS_EMBED_DEFAULT.to_string());
    let embedder = library_indexer::LyricsEmbedClient::new(lyrics_url);
    let vector = embedder.embed_text(&query).map_err(err)?;
    let results = client.semantic_search(&vector, limit.unwrap_or(10)).map_err(err)?;

    let mut tracks = Vec::new();
    for (track_id, _score) in results {
        if let Ok(Some(mut t)) = lib.handle.track(track_id) {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
            tracks.push(t);
        }
    }
    Ok(tracks)
}

#[tauri::command]
async fn lib_mood_search(lib: State<'_, Library>, query: String, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_mood_search", IPC_SCAN, move || lib_mood_search_blocking(&lib, query, limit)).await
}

fn lib_mood_search_blocking(
    lib: &Library,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let client = lib.handle.client();
    let filters = library_indexer::MoodFilters::parse(&query);
    if filters.is_empty() {
        return Ok(Vec::new());
    }
    let ids = client.mood_search_enrichments(&filters, limit.unwrap_or(50)).map_err(err)?;

    let mut tracks = Vec::new();
    for track_id in ids {
        if let Ok(Some(mut t)) = lib.handle.track(track_id) {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
            if let Some(ref genre_filter) = filters.genre {
                if let Some(ref track_genre) = t.genre_name {
                    if track_genre != genre_filter {
                        continue;
                    }
                } else {
                    continue;
                }
            }
            tracks.push(t);
        }
    }
    Ok(tracks)
}

#[tauri::command]
async fn lib_get_track(lib: State<'_, Library>, id: u64) -> Result<Option<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_get_track", IPC_QUICK, move || lib_get_track_blocking(&lib, id)).await
}

fn lib_get_track_blocking(lib: &Library, id: u64) -> Result<Option<Track>, String> {
    let track = lib.handle.track(id).map_err(err)?;
    Ok(track.map(|mut t| {
        if let Some(rel) = &t.album_cover_path {
            t.album_cover_path = Some(lib.cache_dir.join(rel));
        }
        t
    }))
}

#[tauri::command]
async fn lib_find_similar(lib: State<'_, Library>, track_id: String, limit: Option<usize>) -> Result<Vec<SimilarTrack>, String> {
    let lib = lib.inner().clone();
    off_main("lib_find_similar", IPC_SCAN, move || lib_find_similar_blocking(&lib, track_id, limit)).await
}

fn lib_find_similar_blocking(
    lib: &Library,
    track_id: String,
    limit: Option<usize>,
) -> Result<Vec<SimilarTrack>, String> {
    let tid = parse_id(&track_id)?;
    lib.handle
        .similar(tid, limit.unwrap_or(10))
        .map(|v| {
            v.into_iter()
                .map(|(t, s)| SimilarTrack { track: t, score: s })
                .collect()
        })
        .map_err(err)
}

#[derive(Serialize)]
struct SimilarTrack {
    track: Track,
    score: f32,
}

#[tauri::command]
async fn lib_shuffle(lib: State<'_, Library>, genre: Option<String>, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_shuffle", IPC_SCAN, move || lib_shuffle_blocking(&lib, genre, limit)).await
}

fn lib_shuffle_blocking(
    lib: &Library,
    genre: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let filter = TrackFilter {
        genre,
        order: TrackOrder::Random,
        limit,
        ..Default::default()
    };
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    lib.handle
        .shuffle(filter, seed, limit.unwrap_or(50))
        .map_err(err)
}

/// Saida do re-rank com o score final de cada track e o conjunto de
/// curtidas entre seed + candidatos (lido do MESMO batch de enrichments, sem
/// chamada extra). `liked = None` quando o batch falhou: quem usa o like
/// (filtro de nunca-termina) nao pode adivinhar.
struct RerankOut {
    scored: Vec<(f64, Track)>,
    liked: Option<std::collections::HashSet<u64>>,
}

/// Re-rankeia a uniao de `pools` (cada um ja em ordem de rank MERT) pela
/// vibe do seed: busca os enrichments do seed + candidatos numa UNICA
/// chamada batch e aplica o re-rank hibrido multi-pool (melhor rank MERT
/// entre os pools, normalizado + energy/valence/mood_tags/genre contra o
/// seed, dedup por id). O genre do seed vem do Track dele (payload de
/// rustify_tracks), nao do enrichment.
///
/// Falha do batch NAO derruba o fluxo: warn + degrada pra concatenacao dos
/// pools com dedup, mantendo o rank MERT (cap por artista e shuffle seguem
/// valendo no chamador).
fn rerank_by_seed_vibe_pools_scored(lib: &Library, seed_id: u64, pools: Vec<Vec<Track>>) -> RerankOut {
    let client = lib.handle.client();
    let mut batch_ids: Vec<u64> = pools.iter().flatten().map(|t| t.id).collect();
    batch_ids.push(seed_id);
    match client.get_enrichments_batch(&batch_ids) {
        Ok(enrichments) => {
            let seed_genre = lib
                .handle
                .track(seed_id)
                .ok()
                .flatten()
                .and_then(|t| t.genre_name);
            let null = serde_json::Value::Null;
            let seed_vibe = rerank::vibe_from_enrichment(
                enrichments.get(&seed_id).unwrap_or(&null),
                seed_genre,
            );
            let liked = library_indexer::qdrant_client::liked_ids(&enrichments);
            let pools_with_vibes: Vec<Vec<(Track, rerank::VibeProfile)>> = pools
                .into_iter()
                .map(|pool| {
                    pool.into_iter()
                        .map(|t| {
                            let vibe = rerank::vibe_from_enrichment(
                                enrichments.get(&t.id).unwrap_or(&null),
                                t.genre_name.clone(),
                            );
                            (t, vibe)
                        })
                        .collect()
                })
                .collect();
            RerankOut {
                scored: rerank::hybrid_rerank_pools_scored(&seed_vibe, pools_with_vibes),
                liked: Some(liked),
            }
        }
        Err(e) => {
            tracing::warn!(seed_id, error = %e, "re-rank: enrichments batch falhou — mantendo rank MERT");
            let mut seen = std::collections::HashSet::new();
            let flat: Vec<Track> = pools
                .into_iter()
                .flatten()
                .filter(|t| seen.insert(t.id))
                .collect();
            // Score sintetico decrescente = a propria ordem MERT.
            let n = flat.len().max(1) as f64;
            let scored = flat
                .into_iter()
                .enumerate()
                .map(|(i, t)| (1.0 - i as f64 / n, t))
                .collect();
            RerankOut { scored, liked: None }
        }
    }
}

/// Atalho sem score/likes do [`rerank_by_seed_vibe_pools_scored`] — usado
/// pelas stations, onde cada seed re-rankeia so a propria vizinhanca.
fn rerank_by_seed_vibe(lib: &Library, seed_id: u64, candidates: Vec<Track>) -> Vec<Track> {
    rerank_by_seed_vibe_pools_scored(lib, seed_id, vec![candidates])
        .scored
        .into_iter()
        .map(|(_, t)| t)
        .collect()
}

/// Decisoes do CEO sobre o radio (B9) para o contexto: autoplay (`None`) ou
/// a station dada. Falha do Qdrant degrada para "sem recusas" (o radio
/// segue como antes), nunca para "tudo recusado".
fn radio_gate(lib: &Library, station: Option<&str>) -> RadioGate {
    match lib.handle.client().radio_states() {
        Ok(states) => RadioGate::new(states, station),
        Err(e) => {
            tracing::warn!(error = %e, "radio: estados de recusa indisponiveis — seguindo sem eles");
            RadioGate::default()
        }
    }
}

/// Ids, entre `ids`, que o filtro de nunca-termina tira das candidatas
/// (`familiarity::never_ends`: pulada cedo 3+ vezes quando o motor a serviu,
/// nunca ouvida ate o fim, sem like). Busca likes SO dos suspeitos (batch
/// pequeno, e so quando ha suspeito). Indice ainda nao montado ou falha nos
/// likes devolve vazio: o filtro degrada pra "nao filtra", nunca pra "tira
/// faixa curtida".
///
/// `gate` (B9) desconta os pulos perdoados quando o CEO devolveu a faixa ao
/// radio.
fn never_ending_ids(lib: &Library, ids: &[u64], gate: &RadioGate) -> std::collections::HashSet<u64> {
    let client = lib.handle.client();
    let Some(fam) = client.familiarity() else {
        tracing::debug!("familiarity ainda nao montada — sem filtro de nunca-termina");
        return Default::default();
    };
    let suspects: Vec<u64> = ids
        .iter()
        .copied()
        .filter(|id| gate.never_ends(*id, fam.get(*id), false))
        .collect();
    if suspects.is_empty() {
        return Default::default();
    }
    match client.liked_among(&suspects) {
        Ok(liked) => suspects.into_iter().filter(|id| !liked.contains(id)).collect(),
        Err(e) => {
            tracing::warn!(error = %e, "likes dos suspeitos falharam — sem filtro de nunca-termina");
            Default::default()
        }
    }
}

/// Familiaridade + mistura 2:1 sobre as candidatas ja re-rankeadas do
/// autoplay. Ordem dos passos (cada um com o motivo):
/// 1. metadata-lixo fora antes de tudo (nao consome slot de artista);
/// 2. nunca-termina fora (precisa do like: sem `liked`, nao filtra);
/// 3. cap de 2 por artista sobre a lista inteira (como antes);
/// 4. particao conhecida/descoberta mantendo a ordem do re-rank;
/// 5. sorteio ponderado DENTRO de cada grupo (variedade entre chamadas, como
///    o antigo sorteio sobre a lista inteira);
/// 6. intercalacao K, K, D a partir de `mix_slot`.
///
/// Sem indice de familiaridade (Qdrant falhou na montagem), cai no
/// comportamento anterior: cap + sorteio na lista inteira.
fn autoplay_mix(
    scored: Vec<(f64, Track)>,
    liked: Option<&std::collections::HashSet<u64>>,
    fam: Option<&familiarity::FamiliarityIndex>,
    gate: &RadioGate,
    mix_slot: usize,
    lim: usize,
    seed: u64,
) -> Vec<Track> {
    // Recusa do CEO (B9) sai antes de tudo, como o lixo: o filtro duro do
    // recommend ja a tira, isto cobre o que chegar por outro caminho.
    let mut scored: Vec<(f64, Track)> = scored
        .into_iter()
        .filter(|(_, t)| !rerank::is_junk_artist(t.artist_name.as_deref()) && !gate.is_refused(t.id))
        .collect();
    if let (Some(fam), Some(liked)) = (fam, liked) {
        scored.retain(|(_, t)| !gate.never_ends(t.id, fam.get(t.id), liked.contains(&t.id)));
    }
    // cap_per_artist trabalha sobre Track; o score volta pelo id.
    let scores: HashMap<u64, f64> = scored.iter().map(|(s, t)| (t.id, *s)).collect();
    let capped = rerank::cap_per_artist(scored.into_iter().map(|(_, t)| t).collect(), 2);
    let prefix = (lim * 5).max(8);
    let Some(fam) = fam else {
        let mut ranked = capped;
        weighted_pick_prefix(&mut ranked, prefix, seed);
        ranked.truncate(lim);
        return ranked;
    };
    let pairs: Vec<(f64, Track)> = capped
        .into_iter()
        .map(|t| (scores.get(&t.id).copied().unwrap_or(0.0), t))
        .collect();
    let empty = std::collections::HashSet::new();
    let liked = liked.unwrap_or(&empty);
    let (mut known, mut discovery) =
        familiarity::partition_known(pairs, |t| t.id, fam, |id| liked.contains(&id));
    tracing::debug!(
        known = known.len(),
        discovery = discovery.len(),
        mix_slot,
        "autoplay: mistura conhecida/descoberta"
    );
    weighted_pick_prefix(&mut known, prefix, seed);
    weighted_pick_prefix(&mut discovery, prefix, seed ^ 0xD15C_0FE5_D15C_0FE5);
    let mut ranked = familiarity::interleave_mix(known, discovery, mix_slot);
    ranked.truncate(lim);
    ranked
}

/// Camada 2 do autoplay: tira metadata-lixo e nunca-termina (`never`, ja
/// com os likes considerados) e corta em `lim`, mantendo a ordem do
/// recommend.
fn filter_fallback_candidates(
    tracks: Vec<Track>,
    never: &std::collections::HashSet<u64>,
    lim: usize,
) -> Vec<Track> {
    let mut out: Vec<Track> = tracks
        .into_iter()
        .filter(|t| !rerank::is_junk_artist(t.artist_name.as_deref()) && !never.contains(&t.id))
        .collect();
    out.truncate(lim);
    out
}

/// Camada 3 do autoplay: shuffle sem as faixas de `exclude`. Se o exclude
/// cobrir tudo o que veio, devolve o shuffle cru: repetir uma faixa e melhor
/// que o radio parar.
fn shuffle_excluding(tracks: Vec<Track>, exclude: &[u64], lim: usize) -> Vec<Track> {
    let excl: std::collections::HashSet<u64> = exclude.iter().copied().collect();
    let (mut keep, rest): (Vec<Track>, Vec<Track>) =
        tracks.into_iter().partition(|t| !excl.contains(&t.id));
    if keep.is_empty() {
        keep = rest;
    }
    keep.truncate(lim);
    keep
}

/// Por que o radio escolheu a faixa (chip "radio · descoberta" da barra).
/// So existe quando a mistura conhecida/descoberta rodou (camada 1 com o
/// indice de familiaridade montado); camadas 2 e 3 nao classificam. Mesma
/// regra do `partition_known` (`familiarity::is_known`). O S24 nao manda o
/// campo: no frontend ele e opcional.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
struct AutoplayPick {
    /// "known" ou "discovery".
    kind: &'static str,
    /// Vezes ouvida ate o fim (motivo no tooltip).
    ended: u32,
    liked: bool,
}

fn autoplay_pick(f: familiarity::TrackFamiliarity, liked: bool) -> AutoplayPick {
    AutoplayPick {
        kind: if familiarity::is_known(f, liked) { "known" } else { "discovery" },
        ended: f.ended,
        liked,
    }
}

/// Motivo curto e estruturado da escolha do radio (B10), para a fila e o Now
/// Playing dizerem por que a faixa veio. Vem em TODA faixa de
/// `lib_autoplay_next`, nas tres camadas; `autoplay_pick` fica como estava
/// (o chip da barra le ele). O S24 nao manda: no frontend e opcional.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct AutoplayReason {
    /// "known" (conhecida: 3+ fins ou curtida), "discovery" (descoberta),
    /// "similar" (parecida com a semente, sem o indice de familiaridade ou
    /// pela camada 2) ou "shuffle" (camada 3, sorteio do acervo).
    kind: &'static str,
    /// Vezes ouvida ate o fim; `None` sem o indice de familiaridade.
    ended: Option<u32>,
    /// Curtida; `None` quando o motor nao consultou (camadas 2 e 3, ou o
    /// batch de enrichments falhou).
    liked: Option<bool>,
    /// Camada 1: de onde a candidata veio. "seed" = vizinhanca da semente,
    /// "taste" = gosto geral, "both" = as duas. `None` nas camadas 2 e 3.
    pool: Option<&'static str>,
    /// A faixa que semeou o pedido (texto: u64 passa de 2^53).
    seed_id: String,
}

/// Camada do autoplay que produziu a faixa.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AutoplayLayer {
    Mix,
    Similar,
    Shuffle,
}

fn autoplay_reason(
    layer: AutoplayLayer,
    fam: Option<familiarity::TrackFamiliarity>,
    liked: Option<bool>,
    pool: Option<&'static str>,
    seed_id: u64,
) -> AutoplayReason {
    let kind = match (layer, fam) {
        (AutoplayLayer::Shuffle, _) => "shuffle",
        (AutoplayLayer::Mix, Some(f)) => {
            if familiarity::is_known(f, liked.unwrap_or(false)) {
                "known"
            } else {
                "discovery"
            }
        }
        _ => "similar",
    };
    AutoplayReason {
        kind,
        ended: fam.map(|f| f.ended),
        liked,
        pool: if layer == AutoplayLayer::Mix { pool } else { None },
        seed_id: seed_id.to_string(),
    }
}

/// De qual pool da camada 1 a faixa veio.
fn pool_of(
    id: u64,
    seed_pool: &std::collections::HashSet<u64>,
    taste_pool: &std::collections::HashSet<u64>,
) -> Option<&'static str> {
    match (seed_pool.contains(&id), taste_pool.contains(&id)) {
        (true, true) => Some("both"),
        (true, false) => Some("seed"),
        (false, true) => Some("taste"),
        (false, false) => None,
    }
}

/// Track + o motivo da escolha. `flatten` mantem o JSON de `Track` intacto:
/// quem nao le `autoplay_pick`/`autoplay_reason` nao percebe a diferenca.
#[derive(Serialize)]
struct AutoplayTrack {
    #[serde(flatten)]
    track: Track,
    #[serde(skip_serializing_if = "Option::is_none")]
    autoplay_pick: Option<AutoplayPick>,
    #[serde(skip_serializing_if = "Option::is_none")]
    autoplay_reason: Option<AutoplayReason>,
}

/// Faixas das camadas 2 e 3: sem `autoplay_pick` (o chip segue "radio"
/// puro), com o motivo da camada.
fn fallback_picks(
    tracks: Vec<Track>,
    layer: AutoplayLayer,
    fam: Option<&familiarity::FamiliarityIndex>,
    seed_id: u64,
) -> Vec<AutoplayTrack> {
    tracks
        .into_iter()
        .map(|track| {
            let reason = autoplay_reason(layer, fam.map(|f| f.get(track.id)), None, None, seed_id);
            AutoplayTrack { track, autoplay_pick: None, autoplay_reason: Some(reason) }
        })
        .collect()
}

#[tauri::command]
async fn lib_autoplay_next(lib: State<'_, Library>, track_id: String, exclude_ids: Vec<String>, session_negative_ids: Option<Vec<String>>, limit: Option<usize>, mix_slot: Option<usize>) -> Result<Vec<AutoplayTrack>, String> {
    let lib = lib.inner().clone();
    off_main("lib_autoplay_next", IPC_SCAN, move || lib_autoplay_next_blocking(&lib, track_id, exclude_ids, session_negative_ids, limit, mix_slot)).await
}

fn lib_autoplay_next_blocking(
    lib: &Library,
    track_id: String,
    exclude_ids: Vec<String>,
    session_negative_ids: Option<Vec<String>>,
    limit: Option<usize>,
    mix_slot: Option<usize>,
) -> Result<Vec<AutoplayTrack>, String> {
    let track_id = parse_id(&track_id)?;
    // Posicao da proxima faixa no ciclo K, K, D da rodada de radio
    // (radioSession.mixSlot no frontend). Ausente = inicio do ciclo.
    let mix_slot = mix_slot.unwrap_or(0);
    let mut exclude_ids: Vec<u64> = exclude_ids.iter().filter_map(|s| s.parse().ok()).collect();
    // "Nunca no rádio" (B9) entra como filtro duro nas tres camadas, junto do
    // exclude da rodada; "fora desta station" nao vale no autoplay.
    let gate = radio_gate(lib, None);
    exclude_ids.extend(gate.refused_ids());
    // Skips cedos da rodada de rádio (radioSession do frontend) — paridade
    // com lib_station_next: penalizam a vizinhança do rejeitado no
    // recommend, fundidos com os negativos globais de behavioral_signals.
    let session_negatives: Vec<u64> = session_negative_ids
        .unwrap_or_default()
        .iter()
        .filter_map(|s| s.parse().ok())
        .collect();
    let lim = limit.unwrap_or(5);
    let client = lib.handle.client();

    // Layer 1: Qdrant Recommendations API (strategy=best_score) com POOL
    // DUPLO + re-rank hibrido pela vibe do seed.
    //
    // Pool A = vizinhanca PURA do seed (recommend([seed])); pool B = gosto
    // global (positives = [seed] + historico comportamental, best_score).
    // O pool global sozinho nao traz a vizinhanca de um seed fora do
    // cluster dominante do gosto — o espaco MERT e anisotropico (sims
    // intra-cluster rap chegam a 0.744 vs ~0.599 do melhor techno contra
    // seed techno), entao um seed de psytrance retornava 0 candidatos
    // eletronicos em 60 e o re-rank nao tinha o que promover. A uniao dos
    // pools devolve esses candidatos (validado: 0/15 -> 7/15 eletronica no
    // top-15 com seed Astrix; seed de rap segue coerente, 11/15).
    //
    // O antigo SEED_WEIGHT (repetir o seed nos positives) foi removido: com
    // best_score o score e o MELHOR match individual, repeticao nao muda o
    // max. O resultado do recommend e tratado como RANK (nunca valor) e
    // re-rankeado por energy/valence/mood_tags/genre contra o seed
    // (rerank_by_seed_vibe_pools_scored), depois autoplay_mix (familiaridade
    // e cap de 2 por artista).
    //
    // exclude_ids segue como filtro duro (must_not has_id), NAO como
    // negative — negatives penalizam candidatos proximos de skips fortes.
    if client.is_healthy() {
        // Over-fetch por pool: espaco pro re-rank hibrido reordenar e pro
        // cap por artista descartar sem esvaziar o resultado final.
        const RECOMMEND_FETCH: usize = 60;
        match lib.handle.behavioral_signals() {
            Ok((history, global_negatives)) => {
                // session_negatives UNIAO globais, dedup — mesmo desenho do
                // combined_negatives de generate_station_batch.
                let negatives: Vec<u64> = {
                    let mut set: std::collections::HashSet<u64> =
                        global_negatives.into_iter().collect();
                    set.extend(session_negatives.iter().copied());
                    set.into_iter().collect()
                };
                let mut positives: Vec<u64> = vec![track_id];
                positives.extend(history.into_iter().filter(|id| *id != track_id));
                let fetch = lim.max(RECOMMEND_FETCH);
                let mut seed_pool = client
                    .recommend(&[track_id], &negatives, &exclude_ids, fetch)
                    .unwrap_or_else(|e| {
                        tracing::warn!(track_id, error = %e, "autoplay: seed-pool recommend falhou");
                        Vec::new()
                    });
                // Negatives podem esvaziar a vizinhanca de um seed "cercado"
                // de skips; sem retry o resultado ignoraria o seed em silencio
                // (so gosto global). Paridade com a cadeia das stations.
                if seed_pool.is_empty() && !negatives.is_empty() {
                    seed_pool = client
                        .recommend(&[track_id], &[], &exclude_ids, fetch)
                        .unwrap_or_default();
                }
                // Sem historico, positives == [seed] e o taste-pool seria
                // uma copia identica do seed-pool — pula a segunda chamada.
                let taste_pool = if positives.len() > 1 {
                    client
                        .recommend(&positives, &negatives, &exclude_ids, fetch)
                        .unwrap_or_else(|e| {
                            tracing::warn!(track_id, error = %e, "autoplay: taste-pool recommend falhou");
                            Vec::new()
                        })
                } else {
                    Vec::new()
                };
                if !(seed_pool.is_empty() && taste_pool.is_empty()) {
                    // Resolve as tracks de cada pool preservando a ordem
                    // (= rank MERT daquele pool).
                    let resolve = |recs: &[(u64, f64)]| -> Vec<Track> {
                        let mut out = Vec::new();
                        for (rec_id, _score) in recs {
                            if let Ok(Some(t)) = lib.handle.track(*rec_id) {
                                out.push(t);
                            }
                        }
                        out
                    };
                    let pools = vec![resolve(&seed_pool), resolve(&taste_pool)];
                    let seed_ids: std::collections::HashSet<u64> = seed_pool.iter().map(|(id, _)| *id).collect();
                    let taste_ids: std::collections::HashSet<u64> = taste_pool.iter().map(|(id, _)| *id).collect();

                    // Re-rank da uniao pela vibe do seed, depois familiaridade
                    // (filtro de nunca-termina + mistura 2:1) e cap de 2 por
                    // artista — ver autoplay_mix.
                    let out = rerank_by_seed_vibe_pools_scored(&lib, track_id, pools);
                    // Nunca espera I/O: sem indice montado ainda, None e a
                    // mistura cai no comportamento anterior.
                    let fam = client.familiarity();

                    // Variedade entre chamadas sem destruir o re-rank:
                    // sorteio ponderado geometrico (r=0.7) sobre o topo de
                    // cada grupo — com o lookahead 1 do frontend, o rank-1
                    // vence ~30% das vezes e a cauda do top-8 participa.
                    let seed = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_nanos() as u64)
                        .unwrap_or(0x9E3779B97F4A7C15)
                        .wrapping_add(track_id);
                    let mut ranked = autoplay_mix(
                        out.scored,
                        out.liked.as_ref(),
                        fam.as_deref(),
                        &gate,
                        mix_slot,
                        lim,
                        seed,
                    );

                    for t in &mut ranked {
                        if let Some(rel) = &t.album_cover_path {
                            t.album_cover_path = Some(lib.cache_dir.join(rel));
                        }
                    }
                    if !ranked.is_empty() {
                        let picked = ranked
                            .into_iter()
                            .map(|track| {
                                let liked = out.liked.as_ref().map(|l| l.contains(&track.id));
                                let f = fam.as_deref().map(|fam| fam.get(track.id));
                                let autoplay_pick = f.map(|f| autoplay_pick(f, liked.unwrap_or(false)));
                                let reason = autoplay_reason(
                                    AutoplayLayer::Mix,
                                    f,
                                    liked,
                                    pool_of(track.id, &seed_ids, &taste_ids),
                                    track_id,
                                );
                                AutoplayTrack { track, autoplay_pick, autoplay_reason: Some(reason) }
                            })
                            .collect();
                        return Ok(picked);
                    }
                }
            }
            Err(e) => {
                tracing::warn!(track_id, error = %e, "autoplay: behavioral_signals failed");
            }
        }
    }

    // Layer 2: Similar via Qdrant recommend. Chega aqui quando a camada 1
    // falhou OU quando lixo + nunca-termina esvaziaram as candidatas dela —
    // por isso os mesmos dois filtros valem aqui (over-fetch pra compensar).
    // Erro do recommend nao derruba: cai no shuffle.
    let recs = lib
        .handle
        .autoplay_next(track_id, &exclude_ids, lim.saturating_mul(4).max(lim + 10))
        .unwrap_or_else(|e| {
            tracing::warn!(track_id, error = %e, "autoplay: camada 2 falhou");
            Vec::new()
        });
    if !recs.is_empty() {
        let mut tracks = Vec::new();
        for (rec_id, _score) in recs {
            if let Ok(Some(t)) = lib.handle.track(rec_id) {
                tracks.push(t);
            }
        }
        let never = never_ending_ids(&lib, &tracks.iter().map(|t| t.id).collect::<Vec<_>>(), &gate);
        let mut tracks = filter_fallback_candidates(tracks, &never, lim);
        for t in &mut tracks {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
        }
        if !tracks.is_empty() {
            let fam = client.familiarity();
            return Ok(fallback_picks(tracks, AutoplayLayer::Similar, fam.as_deref(), track_id));
        }
    }

    // Layer 3: Shuffle fallback, respeitando exclude_ids (over-fetch do
    // tamanho do exclude); se o exclude cobrir tudo, o shuffle cru — o radio
    // nunca fica sem proxima faixa.
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let shuffled = lib.handle
        .shuffle(TrackFilter::default(), seed, lim + exclude_ids.len())
        .map_err(err)?;
    let mut tracks = shuffle_excluding(shuffled, &exclude_ids, lim);
    for t in &mut tracks {
        if let Some(rel) = &t.album_cover_path {
            t.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }

    let fam = client.familiarity();
    Ok(fallback_picks(tracks, AutoplayLayer::Shuffle, fam.as_deref(), track_id))
}

#[tauri::command]
fn lib_snapshot(lib: State<Library>) -> library_indexer::IndexerSnapshot {
    lib.handle.snapshot()
}

// ---------------------------------------------------------------------------
// Folder-based playlists
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_list_folders(lib: State<'_, Library>) -> Result<Vec<library_indexer::FolderPlaylist>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_folders", IPC_SCAN, move || lib_list_folders_blocking(&lib)).await
}

fn lib_list_folders_blocking(lib: &Library) -> Result<Vec<library_indexer::FolderPlaylist>, String> {
    let root = lib.music_root.to_string_lossy();
    let mut folders = lib.handle.list_folders(&root).map_err(err)?;
    // cover_path / cover_paths sao relativos ao cache_dir — converter pra absolute
    // pra `convertFileSrc` no frontend conseguir resolver.
    for folder in &mut folders {
        if let Some(rel) = &folder.cover_path {
            folder.cover_path = Some(lib.cache_dir.join(rel));
        }
        for cover in &mut folder.cover_paths {
            *cover = lib.cache_dir.join(&*cover);
        }
    }
    Ok(folders)
}

#[tauri::command]
async fn lib_list_folder_tracks(lib: State<'_, Library>, folder: String) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_folder_tracks", IPC_SCAN, move || lib_list_folder_tracks_blocking(&lib, folder)).await
}

fn lib_list_folder_tracks_blocking(lib: &Library, folder: String) -> Result<Vec<Track>, String> {
    let root = lib.music_root.to_string_lossy();
    let mut tracks = lib.handle.list_folder_tracks(&root, &folder).map_err(err)?;
    for track in &mut tracks {
        if let Some(rel) = &track.album_cover_path {
            track.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(tracks)
}

// ---------------------------------------------------------------------------
// Playlist search
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_search_playlists(lib: State<'_, Library>, query: String, limit: Option<usize>) -> Result<Vec<PlaylistSearchResult>, String> {
    let lib = lib.inner().clone();
    off_main("lib_search_playlists", IPC_SCAN, move || lib_search_playlists_blocking(&lib, query, limit)).await
}

fn lib_search_playlists_blocking(
    lib: &Library,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<PlaylistSearchResult>, String> {
    let mut results = lib
        .handle
        .search_playlists(
            lib.music_root.to_str().unwrap_or(""),
            &query,
            limit.unwrap_or(50),
        )
        .map_err(err)?;

    for result in &mut results {
        for t in &mut result.tracks {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
        }
    }

    Ok(results)
}

// ---------------------------------------------------------------------------
// Library management
// ---------------------------------------------------------------------------

#[tauri::command]
fn lib_rescan(lib: State<Library>) -> Result<(), String> {
    lib.handle
        .send(library_indexer::IndexerCommand::Rescan)
        .map_err(err)
}

/// Pastas de 1º nível de `music_root` que servem de playlist: sem as
/// ocultas (`.rustify-incoming`, `.quarentena`) e as de sistema (`_…`).
fn list_playlist_dirs(music_root: &std::path::Path) -> std::io::Result<Vec<String>> {
    let mut names: Vec<String> = std::fs::read_dir(music_root)?
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| !n.starts_with('.') && !n.starts_with('_'))
        .collect();
    names.sort_by_key(|n| n.to_lowercase());
    Ok(names)
}

/// Nome final da playlist de destino. Pasta que JÁ EXISTE é usada como
/// está (sanitizar `Funk: BR` criaria `Funk_ BR`, uma duplicata, e a
/// faixa deixaria de ser reconhecida como "já está lá"); só pasta nova
/// passa pelo `sanitize_component` do Crate. Nome NOVO que só difere de uma
/// pasta existente na caixa é recusado: o storage do Android é
/// case-insensitive e as duas pastas virariam uma só no celular.
fn resolve_dest_playlist(existing: &[String], requested: &str) -> Result<String, String> {
    if existing.iter().any(|n| n == requested) {
        return Ok(requested.to_string());
    }
    let name = slskd_client::stage_plan::sanitize_component(requested);
    if existing.iter().any(|n| *n == name) {
        return Ok(name);
    }
    // Compara também a forma sanitizada da existente: o phone sync troca
    // `:` por `_` do mesmo jeito, então "Funk: BR" e "FUNK_ br" colidem lá.
    let key = name.to_lowercase();
    let clash = |n: &String| {
        n.to_lowercase() == key || slskd_client::stage_plan::sanitize_component(n).to_lowercase() == key
    };
    if let Some(n) = existing.iter().find(|n| clash(n)) {
        return Err(format!("já existe a playlist \"{n}\" (mesmo nome com outra caixa)"));
    }
    Ok(name)
}

/// Playlists existentes no DISCO. Diferente de `lib_list_folders`, inclui
/// pasta vazia: é o seletor de destino do "Mover para playlist…".
#[tauri::command]
fn lib_list_playlists(lib: State<Library>) -> Result<Vec<String>, String> {
    list_playlist_dirs(&lib.music_root).map_err(err)
}

/// "Mover para playlist…" (CMR-298): move os arquivos para
/// `~/Music/<dest>/<Artista>/<Álbum>/` e leva junto vetores, letra externa,
/// like/vibe (`track_enrichments`) e `play_events` para o id novo. O
/// trabalho roda na thread do indexador (serializado com o scan do
/// watcher); aqui só se espera fora da thread principal. O resultado
/// também sai como evento (`lib-tracks-moved`, ver `forward_indexer_events`)
/// — é ele que atualiza o snapshot do player e a fila do frontend, mesmo
/// quando esta chamada desiste por timeout (itens `pending`).
#[tauri::command]
async fn lib_move_tracks(
    lib: State<'_, Library>,
    track_ids: Vec<String>,
    dest_playlist: String,
) -> Result<library_indexer::MoveReport, String> {
    let ids = track_ids
        .iter()
        .map(|s| parse_id(s))
        .collect::<Result<Vec<u64>, String>>()?;
    let existing = list_playlist_dirs(&lib.music_root).map_err(err)?;
    let dest = resolve_dest_playlist(&existing, &dest_playlist)?;
    let handle = lib.handle.clone();
    tauri::async_runtime::spawn_blocking(move || handle.move_tracks(ids, dest))
        .await
        .map_err(err)
}

/// Tira a marca ` [tidal]` da pasta do álbum das faixas de `playlist`
/// (decisão do CEO, 17/10/2026: faixa da Tidal mora no caminho normal). Mesma
/// maquinaria do `lib_move_tracks` (id novo com vetores, letra, like/vibe e
/// plays; mesmo evento `lib-tracks-moved`). Uma playlist por chamada; não
/// cria playlist: o nome tem de ser uma pasta que já existe.
#[tauri::command]
async fn lib_unmark_tidal(
    lib: State<'_, Library>,
    track_ids: Vec<String>,
    playlist: String,
) -> Result<library_indexer::MoveReport, String> {
    let ids = track_ids
        .iter()
        .map(|s| parse_id(s))
        .collect::<Result<Vec<u64>, String>>()?;
    let existing = list_playlist_dirs(&lib.music_root).map_err(err)?;
    if !existing.iter().any(|p| *p == playlist) {
        return Err(format!("playlist não existe: {playlist}"));
    }
    let handle = lib.handle.clone();
    tauri::async_runtime::spawn_blocking(move || handle.unmark_tidal(ids, playlist))
        .await
        .map_err(err)
}

/// Faixa movida de playlist (CMR-298) muda de id e de caminho. O snapshot
/// do player passa aos novos: sem isto, o `flush_play_event` do fim da faixa
/// tocando gravaria o play no id que acabou de ser apagado.
fn remap_snapshot_after_move(snap: &mut PlayerSnapshot, report: &library_indexer::MoveReport) {
    for it in report.items.iter().filter(|i| i.status == library_indexer::MoveStatus::Moved) {
        let (Ok(old), Some(new), Some(path)) = (
            it.track_id.parse::<u64>(),
            it.new_track_id.as_deref().and_then(|s| s.parse::<u64>().ok()),
            it.new_path.as_deref(),
        ) else {
            continue;
        };
        let lib_match = snap.current_library_track.as_ref().is_some_and(|t| t.id == old);
        if snap.current_track_id != Some(old) && !lib_match {
            continue;
        }
        if snap.current_track_id == Some(old) {
            snap.current_track_id = Some(new);
        }
        if let Some(t) = snap.current_track.as_mut() {
            t.path = PathBuf::from(path);
        }
        if let Some(t) = snap.current_library_track.as_mut().filter(|t| t.id == old) {
            t.id = new;
            t.path = PathBuf::from(path);
            t.lrc_path = it.new_lrc_path.as_deref().map(PathBuf::from);
            t.genre_name = Some(report.dest_playlist.clone());
        }
    }
}

/// Consome os eventos do indexador. Hoje só `TracksMoved` interessa ao app:
/// atualiza o snapshot e repassa ao frontend como `lib-tracks-moved`.
fn forward_indexer_events(
    rx: crossbeam_channel::Receiver<library_indexer::IndexerEvent>,
    snapshot: Arc<Mutex<PlayerSnapshot>>,
    app: tauri::AppHandle,
) {
    for ev in rx.iter() {
        if let library_indexer::IndexerEvent::TracksMoved(report) = ev {
            if let Ok(mut s) = snapshot.lock() {
                remap_snapshot_after_move(&mut s, &report);
            }
            if report.moved > 0 {
                let _ = app.emit("lib-tracks-moved", &report);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Lyrics
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_get_lyrics(lib: State<'_, Library>, track_id: String) -> Result<Vec<LyricLine>, String> {
    let lib = lib.inner().clone();
    off_main("lib_get_lyrics", IPC_QUICK, move || lib_get_lyrics_blocking(&lib, track_id)).await
}

fn lib_get_lyrics_blocking(lib: &Library, track_id: String) -> Result<Vec<LyricLine>, String> {
    lib.handle.get_lyrics(parse_id(&track_id)?).map_err(err)
}

// ---------------------------------------------------------------------------
// Playback history
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_record_play(lib: State<'_, Library>, track_id: String) -> Result<(), String> {
    let lib = lib.inner().clone();
    off_main("lib_record_play", IPC_SCAN, move || lib_record_play_blocking(&lib, track_id)).await
}

fn lib_record_play_blocking(lib: &Library, track_id: String) -> Result<(), String> {
    lib.handle.record_play(parse_id(&track_id)?).map_err(err)
}

#[tauri::command]
async fn lib_list_history(lib: State<'_, Library>, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_history", IPC_SCAN, move || lib_list_history_blocking(&lib, limit)).await
}

fn lib_list_history_blocking(lib: &Library, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let mut tracks = lib.handle.list_history(limit.unwrap_or(50)).map_err(err)?;
    for track in &mut tracks {
        if let Some(rel) = &track.album_cover_path {
            track.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(tracks)
}

// ---------------------------------------------------------------------------
// Likes / Favorites
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_toggle_like(lib: State<'_, Library>, track_id: String) -> Result<bool, String> {
    let lib = lib.inner().clone();
    off_main("lib_toggle_like", IPC_SCAN, move || lib_toggle_like_blocking(&lib, track_id)).await
}

fn lib_toggle_like_blocking(lib: &Library, track_id: String) -> Result<bool, String> {
    lib.handle.toggle_like(parse_id(&track_id)?).map_err(err)
}

#[tauri::command]
async fn lib_list_liked(lib: State<'_, Library>, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_list_liked", IPC_SCAN, move || lib_list_liked_blocking(&lib, limit)).await
}

fn lib_list_liked_blocking(lib: &Library, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let mut tracks = lib.handle.list_liked(limit.unwrap_or(200)).map_err(err)?;
    for t in &mut tracks {
        if let Some(rel) = &t.album_cover_path {
            t.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(tracks)
}

#[tauri::command]
async fn lib_is_liked(lib: State<'_, Library>, track_id: String) -> Result<bool, String> {
    let lib = lib.inner().clone();
    off_main("lib_is_liked", IPC_QUICK, move || lib_is_liked_blocking(&lib, track_id)).await
}

fn lib_is_liked_blocking(lib: &Library, track_id: String) -> Result<bool, String> {
    lib.handle.is_liked(parse_id(&track_id)?).map_err(err)
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

#[tauri::command]
async fn lib_recommendations(lib: State<'_, Library>) -> Result<library_indexer::Recommendations, String> {
    let lib = lib.inner().clone();
    off_main("lib_recommendations", IPC_SCAN, move || lib_recommendations_blocking(&lib)).await
}

fn lib_recommendations_blocking(
    lib: &Library,
) -> Result<library_indexer::Recommendations, String> {
    let mut recs = lib.handle.recommendations().map_err(err)?;
    // Resolve cover paths to absolute
    for track in recs
        .most_played
        .iter_mut()
        .chain(recs.based_on_top.iter_mut())
        .chain(recs.discover.iter_mut())
    {
        if let Some(rel) = &track.album_cover_path {
            track.album_cover_path = Some(lib.cache_dir.join(rel));
        }
    }
    Ok(recs)
}

// ---------------------------------------------------------------------------
// Mood playlists
// ---------------------------------------------------------------------------

// Mood playlists: removed in Qdrant-only model (moods are search queries now).

// ---------------------------------------------------------------------------
// Qdrant sync
// ---------------------------------------------------------------------------

#[tauri::command]
fn list_backgrounds() -> Result<Vec<String>, String> {
    let bg_dir = dirs_home()
        .join(".local/share/rustify-player/media/bg");
    let mut names = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&bg_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".webp") || name.ends_with(".png") || name.ends_with(".jpg") {
                names.push(name);
            }
        }
    }
    names.sort();
    Ok(names)
}

#[tauri::command]
fn spectrum_subscribe(active: State<SpectrumActive>) {
    // Refcount: +1 assinante. Ver `SpectrumActive`.
    active.0.fetch_add(1, Ordering::Relaxed);
}

#[tauri::command]
fn spectrum_unsubscribe(active: State<SpectrumActive>) {
    // Refcount: -1 assinante, saturado em 0. Ver `release_subscriber`.
    release_subscriber(&active.0);
}


fn themes_dir() -> PathBuf {
    dirs_home().join(".local/share/rustify-player/themes")
}

/// Converte uma key YAML (e.g. "fg-1", "surfaces-lowest") na CSS custom
/// property correspondente. Retorna None se a key nao for reconhecida.
///
/// Estrategia em duas camadas:
///   1. Aliases legados (Editorial Hi-Fi Dark) — mantemos por retrocompat
///      com YAMLs criados antes do Extractor Lab redesign.
///   2. Tokens Extractor Lab (atuais) — pass-through direto. Aceita qualquer
///      key que case com um prefixo conhecido do design system ativo:
///      fg-*, bg-*, line-*, tone-*, blue-*, green-*, amber-*, rose-*,
///      purple-*, radius-*, shadow-*, dur-*, ease-*, font-*, lyrics-*,
///      ring-focus, sidebar-w, playerbar-h, titlebar-h.
fn yaml_key_to_css_prop(key: &str) -> Option<String> {
    // Camada 1 — aliases legados.
    let legacy = match key {
        "surfaces-lowest" => Some("--surface-lowest"),
        "surfaces-base" => Some("--surface"),
        "surfaces-container-low" => Some("--surface-container-low"),
        "surfaces-container" => Some("--surface-container"),
        "surfaces-container-high" => Some("--surface-container-high"),
        "surfaces-container-highest" => Some("--surface-container-highest"),
        "dividers-subtle" => Some("--divider"),
        "dividers-prominent" => Some("--divider-hi"),
        "accent-primary" => Some("--primary"),
        "accent-primary-container" => Some("--primary-container"),
        "accent-primary-fixed-dim" => Some("--primary-fixed-dim"),
        "accent-on-primary" => Some("--on-primary"),
        "accent-on-primary-container" => Some("--on-primary-container"),
        "text-primary" => Some("--on-surface"),
        "text-secondary" => Some("--on-surface-variant"),
        "text-muted" => Some("--on-surface-mute"),
        "text-outline" => Some("--outline-variant"),
        "signal-ok" => Some("--sig-ok"),
        "signal-warn" => Some("--sig-warn"),
        "signal-error" => Some("--sig-err"),
        "typography-body" => Some("--font-body"),
        "typography-display" => Some("--font-display"),
        "typography-mono" => Some("--font-mono"),
        "typography-mono-legacy" => Some("--font-mono"),
        "typography-technical" => Some("--font-technical"),
        "effects-glow" => Some("--glow"),
        "effects-halo" => Some("--halo-alpha"),
        "effects-surface-blur" => Some("--surface-blur"),
        "effects-surface-opacity" => Some("--surface-opacity"),
        // ── Themes boost (2026-07): superfícies novas ──
        "glass-tint" => Some("--glass-tint"),
        "glass-alpha" => Some("--glass-alpha"),
        "glass-blur" => Some("--glass-blur"),
        "background-ink" => Some("--bg-ink"),
        "motion-fast" => Some("--dur-fast"),
        "motion-base" => Some("--dur-base"),
        "motion-med" => Some("--dur-med"),
        "motion-ease" => Some("--ease-out"),
        "motion-ease-in" => Some("--ease-in"),
        "motion-screen" => Some("--dur-screen"),
        "motion-enter" => Some("--dur-enter"),
        "motion-press" => Some("--dur-press"),
        "motion-stagger" => Some("--stagger-step"),
        _ => None,
    };
    if let Some(prop) = legacy {
        return Some(prop.to_string());
    }

    // Seções estruturadas plurais mapeiam pros tokens singulares da camada 2:
    // `tones.mint.bg` (achatado "tones-mint-bg") → `--tone-mint-bg`,
    // `shadows.card` → `--shadow-card`. `radius.*` já coincide com o token.
    if let Some(rest) = key.strip_prefix("tones-") {
        return Some(format!("--tone-{rest}"));
    }
    if let Some(rest) = key.strip_prefix("shadows-") {
        return Some(format!("--shadow-{rest}"));
    }

    // Camada 2 — Extractor Lab tokens (atuais).
    // Pass-through: a key vira `--{key}` se casar com um prefixo conhecido.
    const ALLOWED_PREFIXES: &[&str] = &[
        // Foreground / background scales
        "fg-", "bg-", "line-",
        // Tones (album cover pastels)
        "tone-",
        // Semantic colors (ring/bg/fg triplets)
        "blue-", "green-", "amber-", "rose-", "purple-",
        // Layout primitives
        "radius-", "shadow-",
        // Motion
        "dur-", "ease-",
        // Type
        "font-",
        // Card de letras do Now Playing (--lyrics-bg-alpha/-brightness):
        // o knob "Lyrics glass" é regido por tema e só assim o tema o rege.
        "lyrics-",
    ];
    const ALLOWED_EXACT: &[&str] = &[
        "ring-focus", "sidebar-w", "playerbar-h", "titlebar-h",
    ];

    if ALLOWED_EXACT.contains(&key) || ALLOWED_PREFIXES.iter().any(|p| key.starts_with(p)) {
        return Some(format!("--{key}"));
    }
    None
}

fn yaml_to_css_vars(val: &serde_yaml::Value, prefix: &str, out: &mut std::collections::HashMap<String, String>) {
    match val {
        serde_yaml::Value::Mapping(map) => {
            for (k, v) in map {
                let key = k.as_str().unwrap_or("");
                if key == "name" || key == "author" { continue; }
                let new_prefix = if prefix.is_empty() { key.to_string() } else { format!("{prefix}-{key}") };
                yaml_to_css_vars(v, &new_prefix, out);
            }
        }
        serde_yaml::Value::String(s) => {
            if let Some(prop) = yaml_key_to_css_prop(prefix) {
                out.insert(prop, s.clone());
            }
        }
        serde_yaml::Value::Number(n) => {
            if let Some(prop) = yaml_key_to_css_prop(prefix) {
                out.insert(prop, n.to_string());
            }
        }
        _ => {}
    }
}

#[derive(Serialize, Clone)]
struct ThemeInfo {
    filename: String,
    name: String,
    author: String,
}

#[tauri::command]
fn list_themes() -> Vec<ThemeInfo> {
    let dir = themes_dir();
    std::fs::create_dir_all(&dir).ok();
    let mut themes = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if !fname.ends_with(".yaml") && !fname.ends_with(".yml") { continue; }
            if let Ok(content) = std::fs::read_to_string(entry.path()) {
                if let Ok(val) = serde_yaml::from_str::<serde_yaml::Value>(&content) {
                    themes.push(ThemeInfo {
                        filename: fname,
                        name: val["name"].as_str().unwrap_or("Untitled").to_string(),
                        author: val["author"].as_str().unwrap_or("").to_string(),
                    });
                }
            }
        }
    }
    themes.sort_by(|a, b| a.name.cmp(&b.name));
    themes
}

fn hex_to_rgb(hex: &str) -> Option<(f64, f64, f64)> {
    let hex = hex.trim_start_matches('#');
    if hex.len() < 6 { return None; }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()? as f64 / 255.0;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()? as f64 / 255.0;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()? as f64 / 255.0;
    Some((r, g, b))
}

fn relative_luminance(r: f64, g: f64, b: f64) -> f64 {
    let linearize = |c: f64| if c <= 0.03928 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) };
    0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b)
}

fn contrast_ratio(l1: f64, l2: f64) -> f64 {
    let (lighter, darker) = if l1 > l2 { (l1, l2) } else { (l2, l1) };
    (lighter + 0.05) / (darker + 0.05)
}

fn rgb_to_hsl(r: f64, g: f64, b: f64) -> (f64, f64, f64) {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let l = (max + min) / 2.0;
    if (max - min).abs() < f64::EPSILON {
        return (0.0, 0.0, l);
    }
    let d = max - min;
    let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
    let h = if (max - r).abs() < f64::EPSILON {
        ((g - b) / d + if g < b { 6.0 } else { 0.0 }) / 6.0
    } else if (max - g).abs() < f64::EPSILON {
        ((b - r) / d + 2.0) / 6.0
    } else {
        ((r - g) / d + 4.0) / 6.0
    };
    (h, s, l)
}

fn hsl_to_hex(h: f64, s: f64, l: f64) -> String {
    let hue = |p: f64, q: f64, mut t: f64| {
        if t < 0.0 { t += 1.0; }
        if t > 1.0 { t -= 1.0; }
        if t < 1.0 / 6.0 { return p + (q - p) * 6.0 * t; }
        if t < 1.0 / 2.0 { return q; }
        if t < 2.0 / 3.0 { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
        p
    };
    let (r, g, b) = if s <= f64::EPSILON {
        (l, l, l)
    } else {
        let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
        let p = 2.0 * l - q;
        (hue(p, q, h + 1.0 / 3.0), hue(p, q, h), hue(p, q, h - 1.0 / 3.0))
    };
    let c = |v: f64| (v * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{:02x}{:02x}{:02x}", c(r), c(g), c(b))
}

/// Garante que o ink de bg tenha presença mínima contra o canvas do tema.
///
/// Todos os temas atuais declaram `background.ink` = canvas (o ink nasce
/// invisível por construção); este passo corrige na SAÍDA do load_theme:
/// preserva o hue e caminha a luminância na direção que afasta do canvas
/// até `min_ratio`. Retorna None quando o ink já contrasta (ou não parseia
/// — vars não-hex passam intocadas).
fn ensure_bg_ink_contrast(ink_hex: &str, canvas_hex: &str, min_ratio: f64) -> Option<String> {
    let (ir, ig, ib) = hex_to_rgb(ink_hex)?;
    let (cr, cg, cb) = hex_to_rgb(canvas_hex)?;
    let canvas_y = relative_luminance(cr, cg, cb);
    if contrast_ratio(relative_luminance(ir, ig, ib), canvas_y) >= min_ratio {
        return None;
    }
    let (h, s, mut l) = rgb_to_hsl(ir, ig, ib);
    let dark_canvas = canvas_y < 0.18; // ~L 0.5 em luminância relativa
    let mut hex = hsl_to_hex(h, s, l);
    for _ in 0..40 {
        let (r, g, b) = hex_to_rgb(&hex)?;
        if contrast_ratio(relative_luminance(r, g, b), canvas_y) >= min_ratio {
            return Some(hex);
        }
        l = if dark_canvas { (l + 0.02).min(0.85) } else { (l - 0.02).max(0.08) };
        hex = hsl_to_hex(h, s, l);
    }
    Some(hex)
}

/// `#rrggbb`, `#rrggbbaa`, `rgb(r,g,b)` ou `rgba(r,g,b,a)` -> (r,g,b,a) em
/// 0..1. Diferente do `hex_to_rgb`, entende rgba e NAO descarta o alpha.
fn parse_css_color(v: &str) -> Option<(f64, f64, f64, f64)> {
    let v = v.trim();
    if let Some(h) = v.strip_prefix('#') {
        if h.len() != 6 && h.len() != 8 {
            return None;
        }
        let ch = |i: usize| u8::from_str_radix(h.get(i..i + 2)?, 16).ok().map(|x| x as f64 / 255.0);
        let a = if h.len() == 8 { ch(6)? } else { 1.0 };
        return Some((ch(0)?, ch(2)?, ch(4)?, a));
    }
    let low = v.to_ascii_lowercase();
    if !(low.starts_with("rgb(") || low.starts_with("rgba(")) || !low.ends_with(')') {
        return None;
    }
    let inner = &v[v.find('(')? + 1..v.len() - 1];
    let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
    if parts.len() != 3 && parts.len() != 4 {
        return None;
    }
    let r = parts[0].parse::<f64>().ok()? / 255.0;
    let g = parts[1].parse::<f64>().ok()? / 255.0;
    let b = parts[2].parse::<f64>().ok()? / 255.0;
    let a = if parts.len() == 4 { parts[3].parse::<f64>().ok()?.clamp(0.0, 1.0) } else { 1.0 };
    Some((r, g, b, a))
}

type Rgb = (f64, f64, f64);

fn over(c: (f64, f64, f64, f64), bg: Rgb) -> Rgb {
    let (r, g, b, a) = c;
    (r * a + bg.0 * (1.0 - a), g * a + bg.1 * (1.0 - a), b * a + bg.2 * (1.0 - a))
}

fn mix(x: Rgb, y: Rgb, t: f64) -> Rgb {
    (x.0 * (1.0 - t) + y.0 * t, x.1 * (1.0 - t) + y.1 * t, x.2 * (1.0 - t) + y.2 * t)
}

fn rgb_to_hex(c: Rgb) -> String {
    let q = |v: f64| (v * 255.0).round().clamp(0.0, 255.0) as u8;
    format!("#{:02x}{:02x}{:02x}", q(c.0), q(c.1), q(c.2))
}

/// Garante a rampa fg decrescente na ponta fraca: fg-7 e fg-8 nunca com mais
/// contraste contra o canvas que o degrau anterior. Corrige no lugar e
/// devolve (chave, antes, depois) de cada troca.
///
/// Motivo (sistema-v1): os YAMLs da cmr-auto derivaram fg-8 de
/// `dividers.prominent` como "alias rgb, sem alpha" — o rgba(texto, 0.16)
/// virou o proprio texto. fg-8 == fg-1 em 4 temas (fundo do `.tog`
/// desligado igual ao do ligado, bordas "sutis" brancas) e fg-7 mais claro
/// que fg-5 em 9. Reposicao: o "chao" e `dividers.prominent` COMPOSTO sobre
/// o canvas (o que os temas pretendiam); fg-7 = 60% do degrau ancora (fg-6,
/// senao fg-5) + 40% do chao. `scripts/themes/validate.py` replica, com os
/// mesmos numeros no teste.
fn enforce_fg_ramp(
    vars: &mut std::collections::HashMap<String, String>,
) -> Vec<(String, String, String)> {
    let mut fixes = Vec::new();
    let Some(canvas_c) = vars.get("--bg-canvas").and_then(|v| parse_css_color(v)) else {
        return fixes;
    };
    let canvas: Rgb = (canvas_c.0, canvas_c.1, canvas_c.2);
    let canvas_y = relative_luminance(canvas.0, canvas.1, canvas.2);
    let strength = |c: Rgb| contrast_ratio(relative_luminance(c.0, c.1, c.2), canvas_y);
    let parsed = |vars: &std::collections::HashMap<String, String>, k: &str| {
        vars.get(k).and_then(|v| parse_css_color(v))
    };

    let anchor_key = if parsed(vars, "--fg-6").is_some() { "--fg-6" } else { "--fg-5" };
    let Some(anchor_c) = parsed(vars, anchor_key) else {
        return fixes;
    };
    let anchor = over(anchor_c, canvas);
    let s_anchor = strength(anchor);

    let floor = parsed(vars, "--divider-hi")
        .map(|d| over(d, canvas))
        .filter(|d| strength(*d) < s_anchor)
        .unwrap_or_else(|| mix(anchor, canvas, 0.5));

    let mut rgb7: Option<Rgb> = None;
    if let Some(c7) = parsed(vars, "--fg-7") {
        let mut cur = over(c7, canvas);
        if strength(cur) > s_anchor {
            let new = rgb_to_hex(mix(anchor, floor, 0.4));
            let old = vars.insert("--fg-7".to_string(), new.clone()).unwrap_or_default();
            if let Some(p) = parse_css_color(&new) {
                cur = (p.0, p.1, p.2);
            }
            fixes.push(("--fg-7".to_string(), old, new));
        }
        rgb7 = Some(cur);
    }
    if let Some(c8) = parsed(vars, "--fg-8") {
        let reference = rgb7.map_or(s_anchor, strength);
        if strength(over(c8, canvas)) > reference {
            let pick = if strength(floor) <= reference {
                floor
            } else {
                mix(rgb7.unwrap_or(anchor), canvas, 0.5)
            };
            let new = rgb_to_hex(pick);
            let old = vars.insert("--fg-8".to_string(), new.clone()).unwrap_or_default();
            fixes.push(("--fg-8".to_string(), old, new));
        }
    }
    fixes
}

#[derive(Serialize)]
struct ContrastCheck {
    pair: String,
    ratio: f64,
    pass_aa: bool,
    pass_aaa: bool,
}

#[derive(Serialize)]
struct ThemeLoadResult {
    vars: std::collections::HashMap<String, String>,
    contrast: Vec<ContrastCheck>,
}

/// Bridge YAMLs legados (Editorial Hi-Fi Dark) pro design system atual
/// (Extractor Lab). Quando o tema seta uma var legacy, tambem espelhamos
/// pro token equivalente do design atual — assim YAMLs pre-redesign
/// voltam a pintar componentes que so leem tokens novos.
fn bridge_legacy_to_extractor_lab(vars: &mut std::collections::HashMap<String, String>) {
    // (legacy_var, [tokens_atuais]) — so escreve o token atual se ainda nao foi
    // definido pelo proprio YAML. Ordem importa: os itens mais basicos primeiro,
    // para que derivacoes posteriores (ex: fg-2 a partir de fg-1) possam ler
    // o valor ja inserido na mesma passagem.
    //
    // Estrategia de mapeamento para a escala fg-*:
    //   fg-1  = text.primary   (mais escuro / mais contrastante)
    //   fg-2  = text.primary   (sem segundo tom no YAML — reutiliza)
    //   fg-3  = text.secondary (intermediario mais legivel)
    //   fg-4  = text.secondary
    //   fg-5  = text.muted     (intermediario apagado)
    //   fg-6  = text.muted
    //   fg-7  = text.muted     (decorativo apenas)
    //   fg-8  = divider-hi     (quase invisivel — borda)
    const BRIDGE: &[(&str, &[&str])] = &[
        // ── Surfaces ─────────────────────────────────────────────
        ("--surface-lowest",            &["--bg-canvas"]),
        ("--surface",                   &["--bg-paper"]),
        ("--surface-container-low",     &["--bg-sunken"]),
        ("--surface-container",         &["--bg-soft"]),
        ("--surface-container-high",    &["--bg-tint"]),
        ("--surface-container-highest", &["--bg-faint"]),
        // ── Lines / dividers ─────────────────────────────────────
        ("--divider",    &["--line-2", "--line-3"]),
        ("--divider-hi", &["--line-1"]),
        // ── Escala de foreground (fg-1..fg-8) ────────────────────
        ("--on-surface",         &["--fg-1", "--fg-2"]),
        ("--on-surface-variant", &["--fg-3", "--fg-4"]),
        ("--on-surface-mute",    &["--fg-5", "--fg-6", "--fg-7"]),
        ("--divider-hi",         &["--fg-8"]),
        // ── Accent principal → tokens azuis ──────────────────────
        // (os temas YAML usam `accent.primary` como cor de destaque
        // unica; espelhamos para todo o triplet blue-*)
        ("--primary",           &["--blue-fg", "--blue-ring"]),
        ("--surface-container", &["--blue-bg"]),
        // ── Signal colors → triplets semanticos ──────────────────
        // verde (ok)
        ("--sig-ok",            &["--green-fg", "--green-ring"]),
        ("--surface-container-low", &["--green-bg"]),
        // ambar (warn)
        ("--sig-warn",          &["--amber-fg", "--amber-ring"]),
        ("--surface-container-low", &["--amber-bg"]),
        // rosa/vermelho (erro)
        ("--sig-err",           &["--rose-fg", "--rose-ring"]),
        ("--surface-container-low", &["--rose-bg"]),
        // violeta — nao tem equivalente YAML; usa accent + surface dim
        ("--primary",           &["--purple-fg", "--purple-ring"]),
        ("--surface-container-low", &["--purple-bg"]),
    ];
    for (legacy, targets) in BRIDGE {
        if let Some(val) = vars.get(*legacy).cloned() {
            for target in *targets {
                vars.entry(target.to_string()).or_insert_with(|| val.clone());
            }
        }
    }
}

/// Fundo opaco de um par de contraste. Hex passa direto; rgba/#rrggbbaa
/// translúcido é composto sobre o paper (onde pílula e lavagem são pintadas).
/// Sem paper opaco, o par é pulado. Espelho de `opaque_bg` no validate.py.
fn opaque_bg(v: &str, vars: &std::collections::HashMap<String, String>) -> Option<Rgb> {
    let (r, g, b, a) = parse_css_color(v)?;
    if a >= 1.0 {
        return Some((r, g, b));
    }
    let (pr, pg, pb, pa) = parse_css_color(vars.get("--bg-paper")?)?;
    if pa < 1.0 {
        return None;
    }
    Some(over((r, g, b, a), (pr, pg, pb)))
}

/// Pares WCAG que o `load_theme` reporta (Settings mostra AA/AAA por par).
/// Mesmos pares do scripts/themes/validate.py, que reprova o que aqui sai
/// com `pass_aa = false`.
fn theme_contrast_checks(vars: &std::collections::HashMap<String, String>) -> Vec<ContrastCheck> {
    let mut checks = Vec::new();
    // Pares semanticamente relevantes para verificacao WCAG.
    // Somente pares cujos dois tokens existem no mapa sao incluidos.
    // Apos o bridge, todos os pares abaixo devem estar populados para
    // YAMLs que seguem o vocabulario legado (surfaces/text/accent/signal).
    let pairs = [
        // Texto principal
        ("texto/canvas",      "--fg-1",    "--bg-canvas"),
        ("texto/paper",       "--fg-1",    "--bg-paper"),
        ("secundario/canvas", "--fg-3",    "--bg-canvas"),
        ("secundario/paper",  "--fg-3",    "--bg-paper"),
        ("apagado/paper",     "--fg-5",    "--bg-paper"),
        ("apagado/canvas",    "--fg-5",    "--bg-canvas"),
        // Accent azul
        ("accent/canvas",     "--blue-fg", "--bg-canvas"),
        ("accent/paper",      "--blue-fg", "--bg-paper"),
        ("texto/accent-bg",   "--fg-1",    "--blue-bg"),
        // Sinais semanticos (ok / warn / erro)
        ("ok/canvas",         "--green-fg","--bg-canvas"),
        ("warn/canvas",       "--amber-fg","--bg-canvas"),
        ("erro/canvas",       "--rose-fg", "--bg-canvas"),
        // Sinais onde moram (A22, 31/10/2026): pílula do Crate sobre o card
        // (soft), fader ativo e linha (faint), e o próprio fundo -bg (rgba
        // composto sobre o paper). Só contra o canvas, o erro do Really Dark
        // passava a 4,56 e lia a 3,62:1 sobre o faint. Espelho do validate.py.
        ("ok/soft",           "--green-fg","--bg-soft"),
        ("warn/soft",         "--amber-fg","--bg-soft"),
        ("erro/soft",         "--rose-fg", "--bg-soft"),
        ("ok/faint",          "--green-fg","--bg-faint"),
        ("warn/faint",        "--amber-fg","--bg-faint"),
        ("erro/faint",        "--rose-fg", "--bg-faint"),
        ("ok/fundo",          "--green-fg","--green-bg"),
        ("warn/fundo",        "--amber-fg","--amber-bg"),
        ("erro/fundo",        "--rose-fg", "--rose-bg"),
        // Texto sobre o accent (botões primary). Buraco histórico: Uvinha
        // shipava on-primary 1.46:1 sobre primary sem o checker acusar.
        ("on-primary/primary",    "--on-primary", "--primary"),
        ("on-primary/container",  "--on-primary-container", "--primary-container"),
    ];
    // Tones declarados pelo tema: o texto principal precisa ler sobre cada
    // card pastel. Só checa os que o YAML define — tema sem tones não ganha
    // pares extras (mesma semântica dos pares fixos com token ausente).
    let mut tone_pairs: Vec<(String, &'static str, String)> = vars
        .keys()
        .filter_map(|k| {
            let name = k.strip_prefix("--tone-")?.strip_suffix("-bg")?;
            Some((format!("tone-{name}"), "--fg-1", k.clone()))
        })
        .collect();
    tone_pairs.sort();

    let all_pairs = pairs
        .iter()
        .map(|(l, f, b)| (l.to_string(), *f, b.to_string()))
        .chain(tone_pairs);

    for (label, fg_key, bg_key) in all_pairs {
        if let (Some(fg), Some(bg)) = (vars.get(fg_key), vars.get(bg_key.as_str())) {
            if let (Some(fg_rgb), Some(bg_rgb)) = (hex_to_rgb(fg), opaque_bg(bg, vars)) {
                let l1 = relative_luminance(fg_rgb.0, fg_rgb.1, fg_rgb.2);
                let l2 = relative_luminance(bg_rgb.0, bg_rgb.1, bg_rgb.2);
                let ratio = contrast_ratio(l1, l2);
                checks.push(ContrastCheck {
                    pair: label,
                    ratio: (ratio * 100.0).round() / 100.0,
                    pass_aa: ratio >= 4.5,
                    pass_aaa: ratio >= 7.0,
                });
            }
        }
    }

    checks
}

/// Texto de tela para YAML de tema inválido (linha 1-based quando o serde a conhece).
fn theme_yaml_error_msg(filename: &str, line: Option<usize>) -> String {
    match line {
        Some(l) => format!(
            "O tema {filename} tem um erro de YAML na linha {l}. Corrija o arquivo em ~/.local/share/rustify-player/themes/."
        ),
        None => format!(
            "O tema {filename} tem um erro de YAML. Corrija o arquivo em ~/.local/share/rustify-player/themes/."
        ),
    }
}

#[tauri::command]
fn load_theme(filename: String) -> Result<ThemeLoadResult, String> {
    let path = themes_dir().join(&filename);
    // Mensagens vão para a tela do Settings: PT-BR, com o nome do arquivo e
    // onde corrigir; o erro cru do serde fica no log.
    let content = std::fs::read_to_string(&path).map_err(|e| {
        tracing::warn!("load_theme: leitura de {filename} falhou: {e}");
        format!("Não consegui ler o arquivo {filename} em ~/.local/share/rustify-player/themes/.")
    })?;
    let val: serde_yaml::Value = serde_yaml::from_str(&content).map_err(|e| {
        tracing::warn!("load_theme: YAML inválido em {filename}: {e}");
        theme_yaml_error_msg(&filename, e.location().map(|l| l.line()))
    })?;
    let mut vars = std::collections::HashMap::new();
    yaml_to_css_vars(&val, "", &mut vars);
    bridge_legacy_to_extractor_lab(&mut vars);

    // Enforcement: rampa fg decrescente na ponta fraca (fg-7/fg-8). Temas
    // com a rampa invertida são corrigidos na saída; o validate.py avisa.
    for (key, before, after) in enforce_fg_ramp(&mut vars) {
        tracing::warn!(theme = %filename, %key, %before, %after, "rampa fg invertida corrigida");
    }

    // Enforcement: nenhum tema entrega ink de bg invisível. O piso 3:1
    // (não-texto WCAG) vale pro fallback do tema; o adaptive ink da capa
    // mira 4:1 por conta própria (deriveInk v3 no frontend).
    if let (Some(ink), Some(canvas)) = (
        vars.get("--bg-ink").cloned(),
        vars.get("--bg-canvas").cloned(),
    ) {
        if let Some(lifted) = ensure_bg_ink_contrast(&ink, &canvas, 3.0) {
            vars.insert("--bg-ink".to_string(), lifted);
        }
    }

    let checks = theme_contrast_checks(&vars);
    Ok(ThemeLoadResult { vars, contrast: checks })
}

/// Estado global do watcher de tema ativo. Garante que trocar de tema N vezes
/// nao acumule N threads + inotify watchers imortais: cada `watch_theme`
/// derruba o handle anterior (drop do `notify::Watcher` + join da thread de
/// debounce) antes de instalar o novo. Sem isso, o watcher stale do tema A
/// continuava emitindo `theme-changed("A")` e revertia o app pro tema A quando
/// o YAML de A mudava no disco, mesmo com B ativo.
struct ThemeWatchState(Mutex<Option<ThemeWatchHandle>>);

impl ThemeWatchState {
    /// Derruba o watcher ativo, se houver. `take` + `stop` fora do lock: nao
    /// seguramos o Mutex durante o join da thread.
    fn stop_current(&self) {
        let previous = self.0.lock().unwrap().take();
        if let Some(prev) = previous {
            prev.stop();
        }
    }
}

/// Handle de um watcher de tema ativo. Segurar este valor mantem o watcher e a
/// thread de debounce vivos; `stop()` os derruba de forma ordenada.
struct ThemeWatchHandle {
    /// `Option` para permitir dropar o watcher explicitamente antes do join.
    /// Dropar o watcher para de observar o arquivo E fecha o canal do callback,
    /// desbloqueando o `recv()` da thread de debounce (que entao encerra).
    watcher: Option<notify::RecommendedWatcher>,
    /// Sinaliza a thread a sair sem emitir, mesmo que um evento chegue no meio
    /// do teardown.
    shutdown: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl ThemeWatchHandle {
    /// Derruba o watcher e aguarda a thread de debounce encerrar: sinaliza
    /// shutdown, dropa o watcher (fecha o canal) e faz join.
    fn stop(mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        // Dropar o watcher ANTES do join fecha o canal do callback e
        // desbloqueia o `recv()` bloqueante da thread.
        self.watcher = None;
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Loop de debounce da thread de watcher: aguarda eventos de modificacao,
/// agrupa rajadas dentro de `debounce` e chama `on_change` uma vez por rajada.
/// Encerra quando o canal fecha (watcher dropado) ou `shutdown` esta setado.
/// Extraido como funcao livre para ser testavel sem `notify`.
fn theme_debounce_loop(
    rx: std::sync::mpsc::Receiver<()>,
    shutdown: &AtomicBool,
    debounce: std::time::Duration,
    mut on_change: impl FnMut(),
) {
    loop {
        match rx.recv() {
            Ok(()) => {
                if shutdown.load(Ordering::Relaxed) {
                    break;
                }
                // Drena a rajada de eventos dentro da janela de debounce.
                while rx.recv_timeout(debounce).is_ok() {}
                if shutdown.load(Ordering::Relaxed) {
                    break;
                }
                on_change();
            }
            Err(_) => break, // canal fechado: watcher foi dropado
        }
    }
}

#[tauri::command]
fn watch_theme(
    app: tauri::AppHandle,
    filename: String,
    state: State<ThemeWatchState>,
) -> Result<(), String> {
    let path = themes_dir().join(&filename);
    if !path.exists() {
        return Err(format!("Tema não encontrado: {filename}"));
    }

    // Derruba o watcher anterior (se houver) ANTES de criar o novo.
    state.stop_current();

    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let mut watcher: notify::RecommendedWatcher = notify::Watcher::new(
        move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                if matches!(event.kind, notify::EventKind::Modify(_)) {
                    let _ = tx.send(());
                }
            }
        },
        notify::Config::default(),
    )
    .map_err(|e| format!("Failed to create theme watcher: {e}"))?;

    notify::Watcher::watch(&mut watcher, &path, notify::RecursiveMode::NonRecursive)
        .map_err(|e| format!("Failed to watch theme {}: {e}", path.display()))?;

    tracing::info!("Watching theme: {}", path.display());

    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_thread = shutdown.clone();
    let app_handle = app.clone();
    let emit_name = filename.clone();
    let thread = std::thread::Builder::new()
        .name("theme-watcher".into())
        .spawn(move || {
            theme_debounce_loop(
                rx,
                &shutdown_thread,
                std::time::Duration::from_millis(500),
                || {
                    let _ = app_handle.emit("theme-changed", emit_name.clone());
                },
            );
        })
        .map_err(|e| format!("Failed to spawn theme watcher: {e}"))?;

    *state.0.lock().unwrap() = Some(ThemeWatchHandle {
        watcher: Some(watcher),
        shutdown,
        thread: Some(thread),
    });
    Ok(())
}

/// Para o watcher do tema ativo. O Settings chama ao voltar pro Default: sem
/// isto o watcher do tema anterior seguia vivo e, a cada edicao do YAML dele,
/// emitia `theme-changed` pra um tema que o usuario ja tinha abandonado.
#[tauri::command]
fn unwatch_theme(state: State<ThemeWatchState>) {
    state.stop_current();
}

#[tauri::command]
fn list_shapes() -> Result<Vec<String>, String> {
    let shapes_dir = dirs_home().join(".local/share/rustify-player/media/shapes");
    std::fs::create_dir_all(&shapes_dir).ok();
    let mut names = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&shapes_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".png") || name.ends_with(".svg") || name.ends_with(".webp") || name.ends_with(".jpg") || name.ends_with(".jpeg") {
                names.push(name);
            } else if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                // Directory shapes hold pre-generated normal-map sequences
                // (manifest.json + normal_*.png) for animated visuals.
                let manifest = entry.path().join("manifest.json");
                if manifest.is_file() {
                    names.push(name);
                }
            }
        }
    }
    names.sort();
    Ok(names)
}

/// Perfil de volume da faixa para o seek: 400 inteiros 0..=255 (0 = -60 dBFS
/// ou menos, 255 = 0 dBFS, RMS mono por balde de tempo igual). `None` enquanto
/// o backfill não calculou (ou se o cálculo falhou nesta faixa).
#[tauri::command]
async fn lib_track_profile(lib: State<'_, Library>, track_id: String) -> Result<Option<Vec<u8>>, String> {
    let lib = lib.inner().clone();
    off_main("lib_track_profile", IPC_QUICK, move || lib_track_profile_blocking(&lib, track_id)).await
}

fn lib_track_profile_blocking(lib: &Library, track_id: String) -> Result<Option<Vec<u8>>, String> {
    let tid = parse_id(&track_id)?;
    lib.handle.client().get_wave_profile(tid).map_err(err)
}

/// Familiaridade da faixa para a UI.
#[derive(Serialize, Debug, PartialEq, Eq)]
struct TrackFamiliarityDto {
    /// Vezes ouvida até o fim (todo o histórico, qualquer origem).
    full_listens: u32,
    liked: bool,
}

fn familiarity_dto(f: familiarity::TrackFamiliarity, liked: bool) -> TrackFamiliarityDto {
    TrackFamiliarityDto { full_listens: f.ended, liked }
}

/// `None` quando o cache de familiaridade ainda não foi montado (boot, ou
/// remontagem após invalidação): o cache nunca faz I/O nem espera lock. O like
/// vem de uma consulta pontual de 1 id em `track_enrichments`.
#[tauri::command]
async fn lib_track_familiarity(lib: State<'_, Library>, track_id: String) -> Result<Option<TrackFamiliarityDto>, String> {
    let lib = lib.inner().clone();
    off_main("lib_track_familiarity", IPC_QUICK, move || lib_track_familiarity_blocking(&lib, track_id)).await
}

fn lib_track_familiarity_blocking(
    lib: &Library,
    track_id: String,
) -> Result<Option<TrackFamiliarityDto>, String> {
    let tid = parse_id(&track_id)?;
    let client = lib.handle.client();
    let Some(fam) = client.familiarity() else {
        return Ok(None);
    };
    let liked = client.liked_among(&[tid]).map_err(err)?.contains(&tid);
    Ok(Some(familiarity_dto(fam.get(tid), liked)))
}

// ---------------------------------------------------------------------------
// B11: escuta viva e qualidade medida onde se navega (álbum, artista)
// ---------------------------------------------------------------------------

/// Escuta viva de uma faixa: `play_events` via cache de familiaridade, nunca
/// os campos fósseis `play_count`/`last_played` de `rustify_tracks`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct TrackListenStats {
    track_id: String,
    /// Vezes ouvida até o fim (qualquer origem).
    full_listens: u32,
    /// Escutas registradas (fim + pulo, qualquer origem).
    plays: u32,
    last_played_at: Option<i64>,
    last_ended_at: Option<i64>,
}

/// Qualidade medida no conteúdo (corte espectral), contada por classe.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
struct QualitySummary {
    /// Conferidas sem corte.
    sem_corte: u32,
    /// Corte entre 19,5 e 20,6 kHz (provável MP3 320/AAC alto).
    provavel_lossy: u32,
    /// Corte abaixo de 19,5 kHz.
    lossy: u32,
    /// Hi-res com corte de CD (upsample).
    hires_de_cd: u32,
    /// Sem medida (ainda não medida ou medição indeterminada).
    unmeasured: u32,
    /// Menor corte entre as com corte de lossy (Hz), para "corte em 16,1 kHz".
    lowest_cutoff_hz: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct ListenStats {
    /// `false` = índice do motor ainda montando: os contadores de escuta vêm
    /// zerados (a qualidade vale).
    familiarity_ready: bool,
    tracks: u32,
    /// Faixas ouvidas até o fim pelo menos uma vez.
    listened_tracks: u32,
    full_listens: u32,
    plays: u32,
    last_played_at: Option<i64>,
    last_ended_at: Option<i64>,
    quality: QualitySummary,
    /// Na ordem de `lib_list_tracks` (disco, faixa).
    per_track: Vec<TrackListenStats>,
}

fn listen_stats_of(tracks: &[Track], fam: Option<&familiarity::FamiliarityIndex>) -> ListenStats {
    use library_indexer::spectral::QualityClass;
    let mut q = QualitySummary::default();
    let mut per_track = Vec::with_capacity(tracks.len());
    for t in tracks {
        match t.quality_class {
            Some(QualityClass::SemCorte) => q.sem_corte += 1,
            Some(QualityClass::ProvavelLossy) => q.provavel_lossy += 1,
            Some(QualityClass::Lossy) => q.lossy += 1,
            Some(QualityClass::HiresDeCd) => q.hires_de_cd += 1,
            None => q.unmeasured += 1,
        }
        if matches!(t.quality_class, Some(QualityClass::ProvavelLossy | QualityClass::Lossy)) {
            if let Some(hz) = t.quality_cutoff_hz {
                q.lowest_cutoff_hz = Some(q.lowest_cutoff_hz.map_or(hz, |cur| cur.min(hz)));
            }
        }
        let (f, l) = fam
            .map(|fam| (fam.get(t.id), fam.listens(t.id)))
            .unwrap_or_default();
        per_track.push(TrackListenStats {
            track_id: t.id.to_string(),
            full_listens: f.ended,
            plays: l.plays,
            last_played_at: l.last_played_at,
            last_ended_at: l.last_ended_at,
        });
    }
    ListenStats {
        familiarity_ready: fam.is_some(),
        tracks: tracks.len() as u32,
        listened_tracks: per_track.iter().filter(|p| p.full_listens > 0).count() as u32,
        full_listens: per_track.iter().map(|p| p.full_listens).sum(),
        plays: per_track.iter().map(|p| p.plays).sum(),
        last_played_at: per_track.iter().filter_map(|p| p.last_played_at).max(),
        last_ended_at: per_track.iter().filter_map(|p| p.last_ended_at).max(),
        quality: q,
        per_track,
    }
}

/// Escuta viva e qualidade medida de um álbum (`artist` + `album`; só
/// `album` mistura álbuns homônimos de artistas diferentes) ou de um artista
/// (só `artist`). Um dos dois é obrigatório.
#[tauri::command]
async fn lib_listen_stats(
    lib: State<'_, Library>,
    artist: Option<String>,
    album: Option<String>,
) -> Result<ListenStats, String> {
    if artist.is_none() && album.is_none() {
        return Err("lib_listen_stats: informe artist e/ou album".into());
    }
    let lib = lib.inner().clone();
    off_main("lib_listen_stats", IPC_SCAN, move || {
        let tracks = lib
            .handle
            .list_tracks(TrackFilter { artist, album, ..Default::default() })
            .map_err(err)?;
        let fam = lib.handle.client().familiarity();
        Ok(listen_stats_of(&tracks, fam.as_deref()))
    })
    .await
}

// ---------------------------------------------------------------------------
// B14: quando o S24 (ou outro dispositivo) sincronizou
// ---------------------------------------------------------------------------

struct SyncStatusState(Arc<sync_receiver::SyncStatus>);

/// Último lote aceito pelo receptor do sync, por dispositivo, o mais recente
/// primeiro. Vazio se nenhum aparelho sincronizou desde que o arquivo existe
/// (ou o receptor não subiu: sem IP da tailnet). Só memória: não espera nada.
#[tauri::command]
fn lib_sync_status(status: State<SyncStatusState>) -> Vec<sync_receiver::DeviceSync> {
    status.0.snapshot()
}

// ---------------------------------------------------------------------------
// B9: "Fora do rádio" e recusa com escopo
// ---------------------------------------------------------------------------

/// Por que a faixa está fora do rádio, em números. Uma faixa pode estar fora
/// por mais de um motivo (o motor tirou E o CEO recusou).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct RadioExclusion {
    /// O motor tirou (nunca-termina, já descontado o perdão da devolução).
    never_ends: bool,
    /// Vezes que autoplay/station a serviram (todo o histórico).
    motor_attempts: u32,
    /// Pulos cedo que contam hoje (depois da última devolução).
    early_skips: u32,
    /// Pulos cedo em todo o histórico.
    early_skips_total: u32,
    /// Vezes ouvida até o fim.
    ended: u32,
    /// "Nunca no rádio" desde (unix s).
    never_at: Option<i64>,
    /// Ids das stations de onde o CEO a tirou.
    off_stations: Vec<String>,
    /// Última devolução ao rádio (unix s).
    released_at: Option<i64>,
}

#[derive(Serialize)]
struct RadioExcludedTrack {
    #[serde(flatten)]
    track: Track,
    radio: RadioExclusion,
}

#[derive(Serialize)]
struct RadioExcludedList {
    /// `false` = índice de familiaridade ainda montando: a lista traz só as
    /// recusas do CEO, não o que o motor tirou.
    familiarity_ready: bool,
    tracks: Vec<RadioExcludedTrack>,
}

/// Seleção pura da lista: o que o motor tirou (`never_ends` com perdão, sem
/// like) mais o que o CEO recusou. Ordem: recusa mais recente primeiro, depois
/// o que o motor tirou com mais pulos cedo.
fn radio_excluded_rows(
    fam: Option<&familiarity::FamiliarityIndex>,
    gate: &RadioGate,
    liked: &std::collections::HashSet<u64>,
) -> Vec<(u64, RadioExclusion)> {
    let mut ids: std::collections::BTreeSet<u64> = gate
        .states()
        .iter()
        .filter(|(_, s)| s.never_at.is_some() || !s.off_stations.is_empty())
        .map(|(id, _)| *id)
        .collect();
    if let Some(fam) = fam {
        ids.extend(
            fam.iter()
                .filter(|(id, f)| gate.never_ends(*id, *f, liked.contains(id)))
                .map(|(id, _)| id),
        );
    }
    let mut rows: Vec<(u64, RadioExclusion)> = ids
        .into_iter()
        .map(|id| {
            let f = fam.map(|fam| fam.get(id)).unwrap_or_default();
            let st = gate.state(id).cloned().unwrap_or_default();
            let ex = RadioExclusion {
                never_ends: fam.is_some() && gate.never_ends(id, f, liked.contains(&id)),
                motor_attempts: f.motor_attempts,
                early_skips: f.early_skips.saturating_sub(st.release_skips),
                early_skips_total: f.early_skips,
                ended: f.ended,
                never_at: st.never_at,
                off_stations: st.off_stations,
                released_at: st.released_at,
            };
            (id, ex)
        })
        .collect();
    rows.sort_by(|(a_id, a), (b_id, b)| {
        b.never_at
            .cmp(&a.never_at)
            .then(b.early_skips.cmp(&a.early_skips))
            .then(a_id.cmp(b_id))
    });
    rows
}

/// Lista "Fora do rádio" (B9): faixas que o motor tirou do autoplay e das
/// stations (nunca-termina) e as que o CEO recusou, com o motivo em números.
#[tauri::command]
async fn lib_radio_excluded(lib: State<'_, Library>) -> Result<RadioExcludedList, String> {
    let lib = lib.inner().clone();
    off_main("lib_radio_excluded", IPC_SCAN, move || {
        let client = lib.handle.client();
        let gate = RadioGate::new(client.radio_states().map_err(err)?, None);
        let fam = client.familiarity();
        // Likes só dos suspeitos do motor (mesmo desenho do never_ending_ids).
        let suspects: Vec<u64> = fam
            .as_deref()
            .map(|f| f.iter().filter(|(id, f)| gate.never_ends(*id, *f, false)).map(|(id, _)| id).collect())
            .unwrap_or_default();
        let liked = client.liked_among(&suspects).map_err(err)?;
        let rows = radio_excluded_rows(fam.as_deref(), &gate, &liked);
        let mut tracks = Vec::with_capacity(rows.len());
        for (id, radio) in rows {
            // Faixa que saiu do acervo não aparece (o estado fica, inofensivo).
            if let Ok(Some(mut t)) = lib.handle.track(id) {
                if let Some(rel) = &t.album_cover_path {
                    t.album_cover_path = Some(lib.cache_dir.join(rel));
                }
                tracks.push(RadioExcludedTrack { track: t, radio });
            }
        }
        Ok(RadioExcludedList { familiarity_ready: fam.is_some(), tracks })
    })
    .await
}

/// Resultado de uma mudança no estado do rádio: o antes serve ao "desfazer"
/// (`lib_radio_restore` com `before`).
#[derive(Debug, Serialize)]
struct RadioChange {
    track_id: String,
    before: RadioState,
    after: RadioState,
}

fn parse_refusal(scope: &str, station_id: Option<String>) -> Result<radio_refusal::Refusal, String> {
    match (scope, station_id) {
        ("never", _) => Ok(radio_refusal::Refusal::Never),
        ("station", Some(id)) if !id.is_empty() => Ok(radio_refusal::Refusal::Station(id)),
        ("station", _) => Err("recusa de station sem station_id".into()),
        (other, _) => Err(format!("escopo de recusa desconhecido: {other}")),
    }
}

fn parse_return(scope: Option<&str>, station_id: Option<String>) -> Result<radio_refusal::Return, String> {
    match (scope, station_id) {
        (None | Some("all"), _) => Ok(radio_refusal::Return::All),
        (Some("never"), _) => Ok(radio_refusal::Return::Never),
        (Some("motor"), _) => Ok(radio_refusal::Return::Motor),
        (Some("station"), Some(id)) if !id.is_empty() => Ok(radio_refusal::Return::Station(id)),
        (Some("station"), _) => Err("devolução de station sem station_id".into()),
        (Some(other), _) => Err(format!("escopo de devolução desconhecido: {other}")),
    }
}

/// Lê o estado, aplica `change` e grava; devolve antes e depois.
fn change_radio_state(
    lib: &Library,
    track_id: &str,
    change: impl FnOnce(&RadioState, familiarity::TrackFamiliarity) -> RadioState,
) -> Result<RadioChange, String> {
    let tid = parse_id(track_id)?;
    let client = lib.handle.client();
    let before = client.radio_state(tid).map_err(err)?;
    let f = client.familiarity().map(|fam| fam.get(tid)).unwrap_or_default();
    let after = change(&before, f);
    if after != before {
        client.set_radio_state(tid, &after).map_err(err)?;
    }
    Ok(RadioChange { track_id: tid.to_string(), before, after })
}

/// Recusa com escopo (B9): `scope` = "never" (nunca no rádio: autoplay e
/// todas as stations) ou "station" (só a station `station_id`).
#[tauri::command]
async fn lib_radio_refuse(
    lib: State<'_, Library>,
    track_id: String,
    scope: String,
    station_id: Option<String>,
) -> Result<RadioChange, String> {
    let refusal = parse_refusal(&scope, station_id)?;
    let lib = lib.inner().clone();
    off_main("lib_radio_refuse", IPC_SCAN, move || {
        change_radio_state(&lib, &track_id, |s, _| radio_refusal::refuse(s, &refusal, unix_now()))
    })
    .await
}

/// Devolve ao rádio (B9). `scope` ausente ou "all" = devolve tudo (tira as
/// recusas e perdoa os pulos cedo do nunca-termina; volta a sair se for
/// pulada cedo mais 3 vezes); "never", "station" (com `station_id`) ou
/// "motor" = só aquela parte (desfazer de uma recusa).
#[tauri::command]
async fn lib_radio_return(
    lib: State<'_, Library>,
    track_id: String,
    scope: Option<String>,
    station_id: Option<String>,
) -> Result<RadioChange, String> {
    let ret = parse_return(scope.as_deref(), station_id)?;
    let lib = lib.inner().clone();
    off_main("lib_radio_return", IPC_SCAN, move || {
        // A familiaridade ainda montando daria early_skips 0 e o perdão não
        // perdoaria nada: recusa em vez de gravar um perdão vazio.
        if matches!(ret, radio_refusal::Return::All | radio_refusal::Return::Motor)
            && lib.handle.client().familiarity().is_none()
        {
            return Err("familiaridade ainda montando; tente de novo em instantes".into());
        }
        change_radio_state(&lib, &track_id, |s, f| radio_refusal::give_back(s, &ret, f.early_skips, unix_now()))
    })
    .await
}

/// Grava o estado dado (o `before` de uma mudança): é o "desfazer".
#[tauri::command]
async fn lib_radio_restore(
    lib: State<'_, Library>,
    track_id: String,
    state: RadioState,
) -> Result<RadioChange, String> {
    let lib = lib.inner().clone();
    off_main("lib_radio_restore", IPC_SCAN, move || change_radio_state(&lib, &track_id, |_, _| state)).await
}

#[tauri::command]
async fn get_track_color(lib: State<'_, Library>, track_id: String) -> Result<String, String> {
    let lib = lib.inner().clone();
    off_main("get_track_color", IPC_QUICK, move || get_track_color_blocking(&lib, track_id)).await
}

fn get_track_color_blocking(lib: &Library, track_id: String) -> Result<String, String> {
    let tid = parse_id(&track_id)?;
    let client = lib.handle.client();

    let enr = client.get_enrichment(tid).map_err(err)?;
    // Chave versionada: v1 = média-1x1 (lamacenta), v2 = quantização em
    // buckets (dividia o voto do vermelho no wrap do hue e diluía na média),
    // v3 = eleição de família de hue + núcleo saturado. Valores de versões
    // antigas são ignorados; cada faixa recalcula lazy no primeiro play.
    if let Some(color) = enr["dominant_color_v3"].as_str().filter(|s| !s.is_empty()) {
        return Ok(color.to_string());
    }

    // Fallback: compute from cached cover, persist in enrichments
    let payload = client.get_payload(tid).map_err(err)?;
    if let Some(rel) = payload["cover_path"].as_str() {
        let cover_file = lib.cache_dir.join(rel);
        if cover_file.exists() {
            let source = library_indexer::CoverSource::FolderFile(cover_file);
            if let Some(hex) = library_indexer::dominant_color(&source) {
                client.set_enrichment(tid, serde_json::json!({"dominant_color_v3": hex})).ok();
                return Ok(hex);
            }
        }
    }

    Ok(String::new())
}

/// Paleta dominante da capa (até 3 famílias de hue, ordenadas por
/// densidade — item 0 == dominant_color). Cache lazy no enrichment
/// `dominant_palette_v4`, mesmo padrão versionado do v3: valores de
/// versões antigas são ignorados, cada faixa recalcula no 1º uso.
/// Escreve o v3 junto (mesma matemática do item 0) pra manter o
/// `get_track_color` legado consistente.
#[tauri::command]
async fn get_track_palette(lib: State<'_, Library>, track_id: String) -> Result<Vec<String>, String> {
    let lib = lib.inner().clone();
    off_main("get_track_palette", IPC_QUICK, move || get_track_palette_blocking(&lib, track_id)).await
}

fn get_track_palette_blocking(lib: &Library, track_id: String) -> Result<Vec<String>, String> {
    let tid = parse_id(&track_id)?;
    let client = lib.handle.client();

    let enr = client.get_enrichment(tid).map_err(err)?;
    if let Some(arr) = enr["dominant_palette_v4"].as_array() {
        let palette: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();
        if !palette.is_empty() {
            return Ok(palette);
        }
    }

    // Fallback: computa da capa cacheada e persiste no enrichment.
    let payload = client.get_payload(tid).map_err(err)?;
    if let Some(rel) = payload["cover_path"].as_str() {
        let cover_file = lib.cache_dir.join(rel);
        if cover_file.exists() {
            let source = library_indexer::CoverSource::FolderFile(cover_file);
            if let Some(palette) = library_indexer::dominant_palette(&source, 3) {
                client
                    .set_enrichment(
                        tid,
                        serde_json::json!({
                            "dominant_palette_v4": palette,
                            "dominant_color_v3": palette[0],
                        }),
                    )
                    .ok();
                return Ok(palette);
            }
        }
    }

    Ok(Vec::new())
}

// qdrant_sync removed — pipeline writes directly to Qdrant during scan.

#[tauri::command]
async fn log_event(lib: State<'_, Library>, payload: serde_json::Value) -> Result<(), String> {
    let lib = lib.inner().clone();
    off_main("log_event", IPC_SCAN, move || log_event_blocking(&lib, payload)).await
}

fn log_event_blocking(lib: &Library, payload: serde_json::Value) -> Result<(), String> {
    let event_type = payload
        .get("event_type")
        .and_then(|v| v.as_str())
        .ok_or("missing event_type")?;
    if event_type.is_empty() {
        return Err("empty event_type".into());
    }
    payload.get("timestamp").ok_or("missing timestamp")?;

    let client = lib.handle.client();
    client.insert_raw_event(&payload).map_err(err)
}

// ---------------------------------------------------------------------------
// Player commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn player_play(
    player: State<Player>,
    snapshot: State<Snapshot>,
    library: State<Library>,
    path: String,
    origin: Option<String>,
    track_id: Option<String>,
    context_id: Option<String>,
) -> Result<(), String> {
    let tid = track_id.as_deref().and_then(|s| s.parse::<u64>().ok());
    let skipped = snapshot.0.lock().ok().and_then(|mut s| {
        // If a track was already playing, this call is a skip — take it out
        // of the snapshot before overwriting it. The write itself happens
        // off this thread (A40: this is the window's thread, and the Qdrant
        // write can take up to the client's 30 s read timeout).
        let skipped = take_pending_play(&mut s, None);
        s.current_origin = origin.or_else(|| Some("manual".to_string()));
        s.current_track_id = tid;
        s.current_context_id = context_id;
        s.started_at = None;
        s.last_position_ms = None;
        skipped
    });
    if let Some(p) = skipped {
        write_play_event_detached(&library.handle, p, "track_skipped");
    }
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::Load(PathBuf::from(&path)))
        .map_err(err)?;
    handle.send(EngineCommand::Play).map_err(err)
}

#[tauri::command]
fn player_set_origin(
    snapshot: State<Snapshot>,
    origin: String,
    track_id: Option<String>,
    context_id: Option<String>,
) -> Result<(), String> {
    let tid = track_id.as_deref().and_then(|s| s.parse::<u64>().ok());
    if let Ok(mut s) = snapshot.0.lock() {
        s.current_origin = Some(origin);
        s.current_track_id = tid;
        s.current_context_id = context_id;
        if s.started_at.is_none() {
            s.started_at = Some(unix_now());
        }
    }
    Ok(())
}

#[tauri::command]
fn player_pause(player: State<Player>) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle.send(EngineCommand::Pause).map_err(err)
}

#[tauri::command]
fn player_resume(player: State<Player>) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle.send(EngineCommand::Play).map_err(err)
}

#[tauri::command]
fn player_stop(
    player: State<Player>,
    snapshot: State<Snapshot>,
    library: State<Library>,
) -> Result<(), String> {
    let skipped = snapshot.0.lock().ok().and_then(|mut s| take_pending_play(&mut s, None));
    if let Some(p) = skipped {
        write_play_event_detached(&library.handle, p, "track_skipped");
    }
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle.send(EngineCommand::Stop).map_err(err)
}

#[tauri::command]
fn player_seek(player: State<Player>, seconds: f64) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::Seek(std::time::Duration::from_secs_f64(
            seconds,
        )))
        .map_err(err)
}

#[tauri::command]
fn player_set_volume(player: State<Player>, volume: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle.send(EngineCommand::SetVolume(volume)).map_err(err)
}

// ---------------------------------------------------------------------------
// DSP commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn dsp_set_eq_band(
    player: State<Player>,
    band: u8,
    freq: f32,
    gain_db: f32,
    q: f32,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqBand { band, freq, gain_db, q })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_filter_type(
    player: State<Player>,
    band: u8,
    filter_type: i32,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqFilterType { band, filter_type })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_filter_mode(
    player: State<Player>,
    band: u8,
    mode: i32,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqFilterMode { band, mode })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_slope(
    player: State<Player>,
    band: u8,
    slope: i32,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqSlope { band, slope })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_solo(
    player: State<Player>,
    band: u8,
    solo: bool,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqSolo { band, solo })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_mute(
    player: State<Player>,
    band: u8,
    mute: bool,
) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqMute { band, mute })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_mode(player: State<Player>, mode: i32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle.send(EngineCommand::DspSetEqMode(mode)).map_err(err)
}

#[tauri::command]
fn dsp_set_eq_gain(player: State<Player>, input: f32, output: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqGain { input, output })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_eq_enabled(player: State<Player>, enabled: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetEqEnabled(enabled))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_enabled(player: State<Player>, enabled: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterEnabled(enabled))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_threshold(player: State<Player>, threshold_db: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterThreshold(threshold_db))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_knee(player: State<Player>, knee: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterKnee(knee))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_lookahead(player: State<Player>, lookahead: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterLookahead(lookahead))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_mode(player: State<Player>, mode: i32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterMode(mode))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_gain(player: State<Player>, input: f32, output: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterGain { input, output })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_boost(player: State<Player>, boost: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterBoost(boost))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_attack(player: State<Player>, attack: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterAttack(attack))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_release(player: State<Player>, release: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterRelease(release))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_stereo_link(player: State<Player>, link: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterStereoLink(link))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_sc_preamp(player: State<Player>, preamp: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterScPreamp(preamp))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_oversampling(player: State<Player>, ovs: i32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterOversampling(ovs))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_dither(player: State<Player>, dither: i32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterDither(dither))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_alr(player: State<Player>, alr: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterAlr(alr))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_alr_attack(player: State<Player>, attack: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterAlrAttack(attack))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_limiter_alr_release(player: State<Player>, release: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetLimiterAlrRelease(release))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_amount(player: State<Player>, amount: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassAmount(amount))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_drive(player: State<Player>, drive: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassDrive(drive))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_blend(player: State<Player>, blend: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassBlend(blend))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_freq(player: State<Player>, freq: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassFreq(freq))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_floor(player: State<Player>, floor: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassFloor(floor))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_bypass(player: State<Player>, bypass: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassBypass(bypass))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_levels(player: State<Player>, input: f32, output: f32) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassLevels { input, output })
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_floor_active(player: State<Player>, active: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassFloorActive(active))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bass_listen(player: State<Player>, listen: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBassListen(listen))
        .map_err(err)
}

#[tauri::command]
fn dsp_set_bypass(player: State<Player>, bypass: bool) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetBypass(bypass))
        .map_err(err)
}

// ---------------------------------------------------------------------------
// Loudness normalization
// ---------------------------------------------------------------------------

/// Default program loudness in LUFS for the normalization stage. The user
/// can now override this at runtime via the Tweaks panel; this constant is
/// only the initial value seeded into `NormState`.
const NORM_TARGET_LUFS: f32 = -14.0;

/// Sane bounds for the user-selectable normalization target, in LUFS.
/// The UI slider is narrower (-20..-6) but the command clamps defensively
/// in case a caller pushes an out-of-range value.
const NORM_TARGET_MIN: f32 = -30.0;
const NORM_TARGET_MAX: f32 = 0.0;

/// User-controlled state for loudness normalization.
///
/// - `enabled`: master on/off toggle (default ON).
/// - `target_bits`: the target LUFS encoded as `f32::to_bits` inside an
///   `AtomicU32` (the std has no atomic f32). Shared via `Arc` with the
///   event-listener thread so per-track gain is computed against the live
///   target without a lock.
struct NormState {
    enabled: AtomicBool,
    target_bits: Arc<AtomicU32>,
}

impl NormState {
    /// Build with a pre-existing shared target cell. The same `Arc` is
    /// cloned into the event-listener thread so both sides observe the
    /// current target.
    fn with_target(target_bits: Arc<AtomicU32>) -> Self {
        Self {
            enabled: AtomicBool::new(true),
            target_bits,
        }
    }

    fn target_lufs(&self) -> f32 {
        f32::from_bits(self.target_bits.load(Ordering::Relaxed))
    }
}

/// Read the target LUFS out of a shared `Arc<AtomicU32>` cell.
fn norm_target_from_cell(cell: &AtomicU32) -> f32 {
    f32::from_bits(cell.load(Ordering::Relaxed))
}

#[tauri::command]
fn norm_set_enabled(
    player: State<Player>,
    norm: State<NormState>,
    enabled: bool,
) -> Result<(), String> {
    norm.enabled.store(enabled, Ordering::Relaxed);
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::DspSetNormEnabled(enabled))
        .map_err(err)
}

#[tauri::command]
fn norm_get_state(norm: State<NormState>) -> bool {
    norm.enabled.load(Ordering::Relaxed)
}

// ── Ponte MCP: cadeado (29/10/2026) ─────────────────────────────────
// O interruptor vive no Tweaks ("Controle remoto", `remoteBridge`) e chega
// aqui por IPC; o estado real mora no plugin (crates/mcp-bridge, gate.rs),
// que nasce DESLIGADO e recusa todo comando do WebSocket que lê ou mexe
// na tela enquanto o interruptor não liga. `bridge_get_status` devolve
// ligado + nº de clientes conectados (o chip da sidebar).

#[tauri::command]
fn bridge_set_enabled(app: tauri::AppHandle, enabled: bool) -> Result<tauri_plugin_mcp_bridge::BridgeStatus, String> {
    tauri_plugin_mcp_bridge::set_enabled(&app, enabled).ok_or_else(|| "ponte não montada".to_string())
}

#[tauri::command]
fn bridge_get_status(app: tauri::AppHandle) -> Result<tauri_plugin_mcp_bridge::BridgeStatus, String> {
    tauri_plugin_mcp_bridge::status(&app).ok_or_else(|| "ponte não montada".to_string())
}

/// Set the normalization target loudness (LUFS) at runtime.
///
/// Applies immediately to the track playing right now: if the current
/// library track has a measured `lufs_integrated`, the per-track gain is
/// recomputed against the new target and pushed to the engine so the user
/// hears the slider move. This is a deliberate, conscious adjustment — the
/// "never change gain mid-track" rule in the loudness backfill worker is
/// about surprise jumps from background analysis, not this slider.
///
/// If nothing is playing or the current track has no LUFS measurement, the
/// new target is just stored; the next track to start picks it up.
#[tauri::command]
fn norm_set_target(
    player: State<Player>,
    snapshot: State<Snapshot>,
    norm: State<NormState>,
    lufs: f32,
) -> Result<(), String> {
    let target = if lufs.is_finite() {
        lufs.clamp(NORM_TARGET_MIN, NORM_TARGET_MAX)
    } else {
        NORM_TARGET_LUFS
    };
    norm.target_bits.store(target.to_bits(), Ordering::Relaxed);

    // Resolve the LUFS of whatever is playing right now, if any.
    let current_lufs = snapshot
        .0
        .lock()
        .ok()
        .and_then(|s| s.current_library_track.as_ref().and_then(|t| t.lufs_integrated));

    if let Some(lufs_integrated) = current_lufs {
        let gain_db = audio_engine::loudness::lufs_to_gain_db(lufs_integrated, target);
        let guard = player.0.lock().map_err(err)?;
        let handle = guard.as_ref().ok_or("engine not started")?;
        handle
            .send(EngineCommand::DspSetNormGainDb(gain_db))
            .map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
fn norm_get_target(norm: State<NormState>) -> f32 {
    norm.target_lufs()
}

#[tauri::command]
fn player_enqueue_next(player: State<Player>, path: String) -> Result<(), String> {
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::EnqueueNext(PathBuf::from(path)))
        .map_err(err)
}

/// Load a track without starting playback. Used by session resume to
/// restore the previous track + position in a paused state so the user
/// chooses when to continue, instead of auto-playing on launch.
#[tauri::command]
fn player_load_paused(
    player: State<Player>,
    snapshot: State<Snapshot>,
    path: String,
    position_ms: Option<u64>,
    track_id: Option<String>,
) -> Result<(), String> {
    let tid = track_id.as_deref().and_then(|s| s.parse::<u64>().ok());
    if let Ok(mut s) = snapshot.0.lock() {
        s.current_origin = Some("resume".to_string());
        s.current_track_id = tid;
        s.started_at = None;
        s.last_position_ms = position_ms.map(|ms| ms as i64);
    }
    let guard = player.0.lock().map_err(err)?;
    let handle = guard.as_ref().ok_or("engine not started")?;
    handle
        .send(EngineCommand::Load(PathBuf::from(&path)))
        .map_err(err)?;
    if let Some(ms) = position_ms {
        if ms > 0 {
            handle
                .send(EngineCommand::Seek(std::time::Duration::from_millis(ms)))
                .map_err(err)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn persist_load_state(lib: State<Library>) -> Option<persistence::PersistedState> {
    persistence::load(&lib.data_dir)
}

#[tauri::command]
fn persist_save_state(
    lib: State<Library>,
    state: persistence::PersistedState,
) -> Result<(), String> {
    persistence::save(&lib.data_dir, &state)
}

#[tauri::command]
async fn lib_get_tracks_by_ids(lib: State<'_, Library>, ids: Vec<String>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_get_tracks_by_ids", IPC_SCAN, move || lib_get_tracks_by_ids_blocking(&lib, ids)).await
}

fn lib_get_tracks_by_ids_blocking(
    lib: &Library,
    ids: Vec<String>,
) -> Result<Vec<Track>, String> {
    let mut out = Vec::with_capacity(ids.len());
    for raw in &ids {
        let Ok(id) = raw.parse::<u64>() else { continue };
        if let Ok(Some(mut t)) = lib.handle.track(id) {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
            out.push(t);
        }
    }
    Ok(out)
}

#[tauri::command]
fn get_state(snapshot: State<Snapshot>) -> Result<serde_json::Value, String> {
    let snap = snapshot.0.lock().map_err(err)?;
    serde_json::to_value(&*snap).map_err(err)
}

// ---------------------------------------------------------------------------
// System resources — reads /proc directly, zero external dependencies.
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct SystemResources {
    /// Per-core CPU usage (0.0–1.0). Length = number of logical cores.
    cpu_cores: Vec<f64>,
    /// Overall CPU usage (0.0–1.0), average of all cores.
    cpu_overall: f64,
    /// Total physical RAM in bytes.
    ram_total: u64,
    /// Used RAM in bytes (total - available).
    ram_used: u64,
    /// RAM usage fraction (0.0–1.0).
    ram_percent: f64,
    /// Rustify player process RSS in bytes (0 if not found).
    process_rss: u64,
    /// Rustify player process CPU% since last sample (0.0–1.0).
    process_cpu: f64,
}

/// Previous CPU jiffy snapshot for delta computation.
static CPU_PREV: Mutex<Option<Vec<(u64, u64)>>> = Mutex::new(None);
static PROC_PREV: Mutex<Option<(u64, u64)>> = Mutex::new(None); // (utime+stime, total_jiffies)

fn read_file(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
fn fs_read_text(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

#[tauri::command]
fn fs_write_text(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, &contents).map_err(|e| format!("{path}: {e}"))
}

type CpuSnapshot = (Vec<(u64, u64)>, (u64, u64));

fn parse_cpu_cores() -> Result<CpuSnapshot, String> {
    let stat = read_file("/proc/stat")?;
    let mut cores = Vec::new();
    let mut overall = (0u64, 0u64);
    for line in stat.lines() {
        if line.starts_with("cpu") {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 5 {
                continue;
            }
            let vals: Vec<u64> = parts[1..]
                .iter()
                .filter_map(|s| s.parse().ok())
                .collect();
            let total: u64 = vals.iter().sum();
            // idle is field 4 (index 3)
            let idle = vals.get(3).copied().unwrap_or(0)
                + vals.get(4).copied().unwrap_or(0); // iowait
            let busy = total.saturating_sub(idle);
            if parts[0] == "cpu" {
                overall = (busy, total);
            } else {
                cores.push((busy, total));
            }
        }
    }
    Ok((cores, overall))
}

fn parse_meminfo() -> Result<(u64, u64), String> {
    let info = read_file("/proc/meminfo")?;
    let mut total = 0u64;
    let mut available = 0u64;
    for line in info.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total = rest.split_whitespace().next()
                .and_then(|s| s.parse::<u64>().ok()).unwrap_or(0) * 1024;
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            available = rest.split_whitespace().next()
                .and_then(|s| s.parse::<u64>().ok()).unwrap_or(0) * 1024;
        }
    }
    Ok((total, total.saturating_sub(available)))
}

fn parse_process_stat() -> Result<(u64, u64), String> {
    let pid = std::process::id();
    let stat = read_file(&format!("/proc/{pid}/stat"))?;
    // Fields 14 (utime) and 15 (stime) are 0-indexed after splitting by space.
    let parts: Vec<&str> = stat.split_whitespace().collect();
    let utime: u64 = parts.get(13).and_then(|s| s.parse().ok()).unwrap_or(0);
    let stime: u64 = parts.get(14).and_then(|s| s.parse().ok()).unwrap_or(0);
    // RSS is field 24 (pages)
    let rss_pages: u64 = parts.get(23).and_then(|s| s.parse().ok()).unwrap_or(0);
    let page_size = 4096u64; // almost always 4K on Linux
    Ok((utime + stime, rss_pages * page_size))
}

#[tauri::command]
fn get_system_resources() -> Result<SystemResources, String> {
    let (cores_now, overall_now) = parse_cpu_cores()?;
    let (ram_total, ram_used) = parse_meminfo()?;
    let (proc_ticks, proc_rss) = parse_process_stat()?;

    // CPU deltas
    let mut prev_guard = CPU_PREV.lock().map_err(err)?;
    let cpu_cores: Vec<f64> = if let Some(prev) = prev_guard.as_ref() {
        cores_now
            .iter()
            .zip(prev.iter())
            .map(|((busy, total), (pb, pt))| {
                let dt = total.saturating_sub(*pt);
                if dt == 0 { 0.0 } else { (busy.saturating_sub(*pb)) as f64 / dt as f64 }
            })
            .collect()
    } else {
        vec![0.0; cores_now.len()]
    };
    *prev_guard = Some(cores_now);
    drop(prev_guard);

    let cpu_overall = if cpu_cores.is_empty() {
        0.0
    } else {
        cpu_cores.iter().sum::<f64>() / cpu_cores.len() as f64
    };

    // Process CPU delta
    let mut proc_guard = PROC_PREV.lock().map_err(err)?;
    let process_cpu = if let Some((prev_ticks, prev_total)) = proc_guard.as_ref() {
        let dt = overall_now.1.saturating_sub(*prev_total);
        if dt == 0 { 0.0 } else {
            let dp = proc_ticks.saturating_sub(*prev_ticks);
            dp as f64 / dt as f64
        }
    } else {
        0.0
    };
    *proc_guard = Some((proc_ticks, overall_now.1));
    drop(proc_guard);

    let ram_percent = if ram_total == 0 { 0.0 } else { ram_used as f64 / ram_total as f64 };

    Ok(SystemResources {
        cpu_cores,
        cpu_overall,
        ram_total,
        ram_used,
        ram_percent,
        process_rss: proc_rss,
        process_cpu,
    })
}

// ---------------------------------------------------------------------------
// Self-update commands (delegate to /usr/bin/rustify-update, shipped in the
// .deb). Keeps signing-key / polkit concerns out of the Tauri process itself.
// ---------------------------------------------------------------------------

#[derive(Serialize)]
struct UpdateStatus {
    current_version: String,
    latest_version: String,
    update_available: bool,
    published_at: Option<String>,
    download_url: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum UpdateCheckResult {
    Ok(UpdateStatus),
    Error { code: String, message: String },
}

fn run_updater(args: &[&str]) -> Result<std::process::Output, String> {
    // Prefer the installed binary path; fall back to PATH for dev runs.
    let exe = if std::path::Path::new("/usr/bin/rustify-update").exists() {
        "/usr/bin/rustify-update"
    } else {
        "rustify-update"
    };
    std::process::Command::new(exe)
        .args(args)
        .output()
        .map_err(|e| format!("failed to spawn rustify-update: {e}"))
}

#[tauri::command]
fn list_system_fonts() -> Result<Vec<String>, String> {
    let output = std::process::Command::new("fc-list")
        .args([":", "family"])
        .output()
        .map_err(|e| format!("fc-list failed: {e}"))?;
    let text = String::from_utf8_lossy(&output.stdout);
    let mut families: Vec<String> = text
        .lines()
        .flat_map(|line| line.split(','))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    families.sort_unstable();
    families.dedup();
    Ok(families)
}

#[tauri::command]
fn check_for_update() -> Result<UpdateCheckResult, String> {
    let output = run_updater(&["--check-json"])?;
    if !output.status.success() {
        return Err(format!(
            "rustify-update exited with status {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let json: serde_json::Value = serde_json::from_str(&stdout)
        .map_err(|e| format!("invalid JSON from rustify-update: {e}"))?;

    if let Some(code) = json.get("error").and_then(|v| v.as_str()) {
        let message = json
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        return Ok(UpdateCheckResult::Error {
            code: code.to_string(),
            message,
        });
    }

    let status = UpdateStatus {
        current_version: json
            .get("current_version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string(),
        latest_version: json
            .get("latest_version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string(),
        update_available: json
            .get("update_available")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        published_at: json
            .get("published_at")
            .and_then(|v| v.as_str())
            .map(String::from),
        download_url: json
            .get("download_url")
            .and_then(|v| v.as_str())
            .map(String::from),
    };
    Ok(UpdateCheckResult::Ok(status))
}

#[tauri::command]
async fn install_update() -> Result<(), String> {
    // Use spawn_blocking so the Tauri async runtime isn't blocked by pkexec
    // waiting on user input in the desktop-environment password prompt.
    tauri::async_runtime::spawn_blocking(|| {
        let output = run_updater(&["--install"])?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "rustify-update install failed ({}): {}",
                output.status, stderr
            ));
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("join error: {e}"))?
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

// ---------------------------------------------------------------------------
// Local media HTTP server (range-request capable)
// ---------------------------------------------------------------------------

/// Spawns a blocking HTTP server on 127.0.0.1:0 that serves files from
/// `media_dir`. Supports `Range` requests so `<video>` elements work on
/// WebKitGTK. Returns the bound port.
///
/// Security: only files directly inside `media_dir` are served. Any path
/// that would escape the directory (e.g. `../`) is rejected with 403.
fn start_media_server(media_dir: std::path::PathBuf) -> std::io::Result<u16> {
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:19876")?;
    let port = listener.local_addr()?.port();
    tracing::info!(port, "media HTTP server listening");

    std::thread::Builder::new()
        .name("media-server".to_string())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let dir = media_dir.clone();
                std::thread::Builder::new()
                    .name("media-conn".to_string())
                    .spawn(move || {
                        if let Err(e) = handle_media_request(&mut stream, &dir) {
                            tracing::debug!(?e, "media-server connection error");
                        }
                    })
                    .ok();
            }
        })?;

    Ok(port)
}

fn handle_media_request(
    stream: &mut std::net::TcpStream,
    media_dir: &std::path::Path,
) -> std::io::Result<()> {
    use std::io::{Read as IoRead, Write};

    // Read request headers (stop at blank line).
    let mut buf = [0u8; 8192];
    let mut total = 0usize;
    loop {
        let n = stream.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
        if buf[..total].windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if total >= buf.len() {
            break;
        }
    }

    let request = std::str::from_utf8(&buf[..total]).unwrap_or("");
    let first_line = request.lines().next().unwrap_or("");

    // Only GET is needed for media playback.
    if !first_line.starts_with("GET ") {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n");
        return Ok(());
    }

    // Extract path from "GET /filename HTTP/1.1"
    let path_raw = first_line
        .split_whitespace()
        .nth(1)
        .unwrap_or("/");

    // URL-decode percent-encoded sequences (basic, handles %20 etc.)
    let path_decoded = percent_decode(path_raw);

    // Strip leading slash, reject anything with ".."
    let rel = path_decoded.trim_start_matches('/');
    if rel.contains("..") || rel.contains('\0') {
        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
        return Ok(());
    }

    let file_path = media_dir.join(rel);

    // Confirm the resolved path is still inside media_dir.
    let canonical = match file_path.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\n\r\n");
            return Ok(());
        }
    };
    let canonical_dir = match media_dir.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\n\r\n");
            return Ok(());
        }
    };
    if !canonical.starts_with(&canonical_dir) {
        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
        return Ok(());
    }

    let mut file = match std::fs::File::open(&canonical) {
        Ok(f) => f,
        Err(_) => {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\n\r\n");
            return Ok(());
        }
    };

    let file_size = file.metadata()?.len();

    // Parse Range header if present.
    let range_header = request
        .lines()
        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
        .and_then(|l| l.splitn(2, ':').nth(1))
        .map(|v| v.trim().to_string());

    let (start, end, is_range) = if let Some(ref range) = range_header {
        // Expected format: "bytes=START-END" or "bytes=START-"
        if let Some(bytes) = range.strip_prefix("bytes=") {
            let parts: Vec<&str> = bytes.splitn(2, '-').collect();
            let s: u64 = parts.first().and_then(|v| v.parse().ok()).unwrap_or(0);
            let e: u64 = parts
                .get(1)
                .and_then(|v| if v.is_empty() { None } else { v.parse().ok() })
                .unwrap_or(file_size.saturating_sub(1));
            (s, e.min(file_size.saturating_sub(1)), true)
        } else {
            (0, file_size.saturating_sub(1), false)
        }
    } else {
        (0, file_size.saturating_sub(1), false)
    };

    let content_length = end.saturating_sub(start) + 1;

    let mime = mime_for_path(&canonical);

    let header = if is_range {
        format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nContent-Length: {content_length}\r\nContent-Range: bytes {start}-{end}/{file_size}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {content_length}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\n\r\n"
        )
    };

    stream.write_all(header.as_bytes())?;

    // Seek to the requested offset.
    use std::io::Seek;
    file.seek(std::io::SeekFrom::Start(start))?;

    // Stream in 64 KiB chunks.
    let mut remaining = content_length;
    let mut chunk = vec![0u8; 65536];
    while remaining > 0 {
        let to_read = (remaining as usize).min(chunk.len());
        let n = file.read(&mut chunk[..to_read])?;
        if n == 0 {
            break;
        }
        stream.write_all(&chunk[..n])?;
        remaining -= n as u64;
    }

    Ok(())
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn mime_for_path(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "m4a" | "aac" => "audio/aac",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
fn get_media_port(port: State<MediaServerPort>) -> u16 {
    port.0
}

// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------

pub fn run() {
    let spectrum_active = Arc::new(AtomicUsize::new(0));

    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .level_for("audio_engine", log::LevelFilter::Debug)
                // Target real = nome da LIB (ver mobile.rs — mesmo bug lá).
                .level_for("rustify_player_lib", log::LevelFilter::Debug)
                .target(tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout))
                .target(tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Webview))
                .target(tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir { file_name: None }))
                .build(),
        )
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            // 127.0.0.1 SEMPRE: o bridge executa JS/IPC arbitrário no app
            // sem auth — em 0.0.0.0 qualquer nó da LAN/tailnet vira RCE
            // (hardening 2026-07-17, spec full-pro). Probes de dev via
            // túnel SSH: ssh -L 9223:localhost:9223 cmr-auto@...
            tauri_plugin_mcp_bridge::Builder::new()
                .bind_address("127.0.0.1")
                .build(),
        )
        .on_window_event(|window, event| {
            // Última chance de flush do play_event pendente — sem isto a
            // track corrente morre sem evento quando o usuário fecha a
            // janela (caminho dominante; app.exit/SIGTERM seguem sem
            // cobertura). event_type "session_interrupted": fechar o app
            // não é rejeição da música — os filtros do behavioral_signals
            // só consomem track_ended/track_skipped, então o evento fica
            // fora de positives E negatives, mas preserva o dado.
            // O insert roda FORA do lock do Snapshot: com o sidecar hung o
            // ureq pode segurar ~30s e o lock preso travaria o fechamento.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if let (Some(snap), Some(lib)) = (
                    window.try_state::<Snapshot>(),
                    window.try_state::<Library>(),
                ) {
                    let pending = snap.0.lock().ok().map(|mut s| {
                        let mut owned = PlayerSnapshot::default();
                        std::mem::swap(&mut *s, &mut owned);
                        owned
                    });
                    // Síncrono de propósito: a janela está fechando e o
                    // processo pode sair antes de uma thread solta gravar.
                    if let Some(p) = pending.and_then(|mut owned| take_pending_play(&mut owned, None)) {
                        write_play_event(&lib.handle, &p, "session_interrupted");
                    }
                }
            }
        })
        .setup(move |_app| {
            // Devtools so abre quando o usuario pede (Ctrl+Shift+I), nao no startup.
            // Pra debug agressivo, descomente o bloco abaixo:
            // #[cfg(debug_assertions)]
            // if let Some(w) = _app.webview_windows().values().next() {
            //     w.open_devtools();
            // }

            let home = dirs_home();
            let data_dir = home.join(".local/share/rustify-player");
            let cache_dir = cache_dir();
            std::fs::create_dir_all(&data_dir).ok();
            std::fs::create_dir_all(&cache_dir).ok();

            // Media directory: served over localhost HTTP so WebKitGTK can
            // play <video> elements (asset:// protocol doesn't support ranges).
            let media_dir = data_dir.join("media");
            std::fs::create_dir_all(&media_dir).ok();
            let media_port = match start_media_server(media_dir) {
                Ok(p) => {
                    tracing::info!(port = p, "media HTTP server started");
                    p
                }
                Err(e) => {
                    tracing::error!(?e, "failed to start media HTTP server");
                    0
                }
            };
            _app.manage(MediaServerPort(media_port));

            let qdrant_url = std::env::var("RUSTIFY_QDRANT_URL")
                .unwrap_or_else(|_| "http://localhost:6333".to_string());
            let music_root = dirs_home().join("Music");

            let embed_url = std::env::var("RUSTIFY_EMBED_URL").ok().or_else(|| {
                Some("https://extractlab.cormorant-alpha.ts.net:8448".to_string())
            });

            // cogmem BGE-M3 para os vetores `lyrics`. Mesmo endpoint usado pelo
            // lib_semantic_search; override via RUSTIFY_LYRICS_EMBED_URL.
            let lyrics_url = std::env::var("RUSTIFY_LYRICS_EMBED_URL")
                .unwrap_or_else(|_| LYRICS_EMBED_DEFAULT.to_string());

            // Proveniência dos eventos (spec 2026-08-13): identidade estável
            // do dispositivo + versão do app (autoridade: tauri.conf.json).
            let device_id = device_identity::load_or_create(&data_dir);
            let app_version = _app.package_info().version.to_string();

            let config = IndexerConfig {
                qdrant_url: qdrant_url.clone(),
                music_root: music_root.clone(),
                cache_dir: cache_dir.clone(),
                embed_client: embed_url.as_deref().map(EmbedClient::new),
                lyrics_client: Some(library_indexer::LyricsEmbedClient::new(lyrics_url)),
                device_id,
                app_version,
                data_dir: Some(data_dir.clone()),
            };

            // Spawn Qdrant sidecar BEFORE the health probe — otherwise the
            // probe races against a process that hasn't started yet.
            let qdrant_proc = qdrant_process::QdrantProcess::spawn(&data_dir);
            _app.manage(QdrantSidecar(Mutex::new(qdrant_proc)));

            // Wait for Qdrant to become reachable (cold start + bind takes a
            // few hundred ms; on slow disks up to several seconds).
            {
                let probe = library_indexer::QdrantClient::new(&qdrant_url);
                let started = std::time::Instant::now();
                let timeout = std::time::Duration::from_secs(30);
                while !probe.is_healthy() {
                    if started.elapsed() > timeout {
                        panic!(
                            "Qdrant sidecar at {qdrant_url} did not become healthy within 30s"
                        );
                    }
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
                tracing::info!(elapsed_ms = started.elapsed().as_millis() as u64, "Qdrant healthy");
            }

            let indexer = Indexer::open(config).expect("failed to open library indexer");
            let indexer_for_events = indexer.clone();
            let indexer_for_slsk = indexer.clone();
            let music_root_for_slsk = music_root.clone();
            let cache_dir_for_events = cache_dir.clone();
            let library = Library {
                handle: indexer,
                cache_dir,
                music_root,
                data_dir: data_dir.clone(),
            };
            // Cria a station "Your Mix" caso o usuario nao tenha nenhuma ainda.
            maybe_seed_default_station(&library);
            // Aquece o indice de familiaridade (varre todo o play_events,
            // ~120 ms) fora do caminho do primeiro autoplay. O clone do
            // client compartilha o cache. Falha aqui so adia a montagem
            // (o autoplay tenta de novo em fundo, com backoff).
            {
                let client = library.handle.client().clone();
                std::thread::Builder::new()
                    .name("familiarity-warm".into())
                    .spawn(move || {
                        if let Err(e) = client.rebuild_familiarity() {
                            tracing::warn!(error = %e, "familiarity: aquecimento falhou");
                        }
                    })
                    .ok();
            }
            // Receptor do sync de play_events de outros dispositivos (S24).
            // Escuta no IP tailscale; sem tailnet simplesmente não sobe.
            // Token Bearer (CMR-194): mesmo arquivo que o export_manifest.py
            // leva ao aparelho; ausente = aceita sem verificação (como sempre).
            let sync_token = std::fs::read_to_string(data_dir.join("sync-token"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            // B14: instante do último lote aceito por dispositivo, persistido
            // e anunciado à tela como `sync-received`.
            let sync_status = sync_receiver::SyncStatus::load(Some(data_dir.join("sync-status.json")));
            {
                let app = _app.handle().clone();
                sync_status.set_on_update(move |d| {
                    let _ = app.emit("sync-received", d);
                });
            }
            sync_receiver::start(library.handle.client().clone(), sync_token, Arc::clone(&sync_status));
            _app.manage(SyncStatusState(sync_status));
            _app.manage(library);

            // Crate — busca e download Soulseek in-app (spec docs/superpowers/
            // specs/2026-08-07-crate-in-app-downloads-design.md). DEPOIS do
            // indexer existir: o coordinator injeta IndexerHandle::ingest_paths
            // e ::client() (pra OwnedIndex::build) direto no handle real.
            let slsk_state = slsk::Slsk::new(
                _app.handle().clone(),
                &data_dir,
                music_root_for_slsk,
                indexer_for_slsk,
            );
            _app.manage(slsk_state);

            let engine = Engine::start().expect("failed to start audio engine");

            let snapshot = Arc::new(Mutex::new(PlayerSnapshot {
                volume: 1.0,
                ..Default::default()
            }));

            // --- MPRIS2 media controls via souvlaki ---
            // Media key events (play/pause/next from keyboard or DE controls)
            // are translated into engine commands via a crossbeam channel.
            let engine_tx_media = engine.command_sender();
            let (media_cmd_tx, media_cmd_rx) =
                crossbeam_channel::unbounded::<souvlaki::MediaControlEvent>();

            // Spawn a dedicated thread for souvlaki. On Linux (zbus backend),
            // MediaControls must be created and used from the same thread.
            let media_controls: Arc<Mutex<Option<souvlaki::MediaControls>>> =
                Arc::new(Mutex::new(None));
            let mc_writer = media_controls.clone();

            std::thread::Builder::new()
                .name("media-controls".to_string())
                .spawn(move || {
                    let config = souvlaki::PlatformConfig {
                        dbus_name: "rustify_player",
                        display_name: "Rustify Player",
                        hwnd: None,
                    };
                    match souvlaki::MediaControls::new(config) {
                        Ok(mut mc) => {
                            let tx = media_cmd_tx.clone();
                            if let Err(e) = mc.attach(move |ev| {
                                let _ = tx.send(ev);
                            }) {
                                tracing::warn!(?e, "failed to attach media controls callback");
                            }
                            tracing::info!("MPRIS2 media controls registered");
                            if let Ok(mut slot) = mc_writer.lock() {
                                *slot = Some(mc);
                            }
                            // Keep thread alive so the dbus connection stays open.
                            // The media_cmd_rx being consumed in the engine listener
                            // thread handles shutdown implicitly.
                            loop {
                                std::thread::park();
                            }
                        }
                        Err(e) => {
                            tracing::warn!(?e, "failed to create media controls; media keys disabled");
                        }
                    }
                })
                .ok();

            // Qdrant sidecar already spawned + health-checked above (before
            // Indexer::open). Collections were ensured by Indexer::open.

            let spectrum_buf = engine.spectrum_buffer();
            let envelope_buf = engine.envelope_buffer();
            let sample_rate_buf = engine.sample_rate_buf();
            let levels_buf = engine.levels_buf();
            let spectrum_handle = _app.handle().clone();
            let spectrum_flag = spectrum_active.clone();
            _app.manage(SpectrumActive(spectrum_active));

            std::thread::Builder::new()
                .name("spectrum-emitter".to_string())
                .spawn(move || {
                    let mut last_gen: u64 = 0;
                    let mut tick_count: u64 = 0;

                    loop {
                        std::thread::sleep(std::time::Duration::from_millis(16));
                        tick_count += 1;

                        if spectrum_flag.load(Ordering::Relaxed) == 0 {
                            if tick_count % 300 == 0 {
                                tracing::debug!("spectrum-emitter: no subscribers");
                            }
                            continue;
                        }

                        let fft = if let Ok(buf) = spectrum_buf.lock() {
                            if buf.1.is_empty() {
                                if tick_count % 300 == 0 {
                                    tracing::info!("spectrum-emitter: buffer empty (PW capture not producing)");
                                }
                                continue;
                            }
                            // Frame novo? O FFT worker incrementa buf.0 a cada
                            // janela produzida (contador de geração). O dedup
                            // antigo por hash do 1º/último byte era frágil:
                            // com esses bins estáveis (kick saturado, agudo
                            // ~0) a emissão colapsava de ~60 Hz pra ~7 Hz e o
                            // beat-sync PLL ficava surdo (onsets quantizados
                            // em ~120 ms nunca travam fase).
                            if buf.0 == last_gen {
                                continue;
                            }
                            last_gen = buf.0;
                            buf.1.clone()
                        } else {
                            continue;
                        };

                        // Snapshot do envelope beat-sync. Fallback para zeros
                        // se o lock estiver poisoned (improvável).
                        let envelope = envelope_buf
                            .lock()
                            .map(|g| *g)
                            .unwrap_or_default();

                        if tick_count % 300 == 0 {
                            tracing::info!(
                                "spectrum-emitter: emitting frame len={} low={:.3} mid={:.3} high={:.3} rms={:.3}",
                                fft.len(),
                                envelope.low_band_mag,
                                envelope.mid_band_mag,
                                envelope.high_band_mag,
                                envelope.rms_energy,
                            );
                        }
                        let levels = levels_buf.take();
                        let payload = FftPayload {
                            stream_time_ms: 0,
                            magnitudes: fft,
                            low_band_mag: envelope.low_band_mag,
                            mid_band_mag: envelope.mid_band_mag,
                            high_band_mag: envelope.high_band_mag,
                            rms_energy: envelope.rms_energy,
                            sample_rate: sample_rate_buf.load(Ordering::Relaxed),
                            level_l_rms: levels.l_rms,
                            level_r_rms: levels.r_rms,
                            level_l_peak: levels.l_peak,
                            level_r_peak: levels.r_peak,
                        };
                        let _ = spectrum_handle.emit("audio-fft", &payload);
                    }
                })
                .ok();

            // Loudness backfill channel — declared before the event-listener
            // spawns so the listener can hand off track ids to the worker.
            let (lufs_backfill_tx, lufs_backfill_rx) =
                crossbeam_channel::unbounded::<u64>();

            // Shared loudness-normalization target (LUFS encoded as f32 bits).
            // Created here so the same Arc is observed by both the
            // event-listener thread (per-track gain) and the managed
            // `NormState` (the `norm_set_target` command writes through it).
            let norm_target_cell = Arc::new(AtomicU32::new(NORM_TARGET_LUFS.to_bits()));

            let rx = engine.subscribe();
            let app_handle = _app.handle().clone();
            let snap_writer = snapshot.clone();
            let mc_reader = media_controls.clone();
            let event_lufs_tx = lufs_backfill_tx.clone();
            let event_engine_tx = engine_tx_media.clone();
            let event_indexer = indexer_for_events.clone();
            let event_cache_dir = cache_dir_for_events.clone();
            let event_norm_target = norm_target_cell.clone();
            std::thread::Builder::new()
                .name("event-listener".to_string())
                .spawn(move || {
                    tracing::info!("event-listener thread started");
                    loop {
                        let result = std::panic::catch_unwind(
                            std::panic::AssertUnwindSafe(|| {
                                event_loop(
                                    &rx,
                                    &app_handle,
                                    &snap_writer,
                                    &mc_reader,
                                    &event_indexer,
                                    &event_cache_dir,
                                    &media_cmd_rx,
                                    &event_engine_tx,
                                    &event_lufs_tx,
                                    &event_norm_target,
                                )
                            }),
                        );
                        match result {
                            Ok(()) => {
                                // recv returned Err = channel closed.
                                tracing::warn!("event-listener: channel closed, exiting");
                                break;
                            }
                            Err(panic) => {
                                let msg = panic
                                    .downcast_ref::<String>()
                                    .map(|s| s.as_str())
                                    .or_else(|| panic.downcast_ref::<&str>().copied())
                                    .unwrap_or("unknown");
                                tracing::error!(
                                    "event-listener panicked: {msg} — restarting loop"
                                );
                                // Small pause to avoid hot-looping on repeated panics.
                                std::thread::sleep(std::time::Duration::from_millis(50));
                            }
                        }
                    }
                })
                .ok();

            {
                let rx = _app.state::<Library>().handle.subscribe();
                let snap = snapshot.clone();
                let app = _app.handle().clone();
                std::thread::Builder::new()
                    .name("indexer-events".into())
                    .spawn(move || forward_indexer_events(rx, snap, app))
                    .ok();
            }
            _app.manage(Snapshot(snapshot));
            _app.manage(Player(Mutex::new(Some(engine))));
            _app.manage(NormState::with_target(norm_target_cell));
            _app.manage(ThemeWatchState(Mutex::new(None)));

            // Background sync removed — pipeline writes directly to Qdrant.

            // ---------------------------------------------------------------
            // Loudness backfill worker
            //
            // Tracks indexed before the normalization feature landed have no
            // `lufs_integrated` payload field. When the user plays one we
            // queue its track id here; this worker decodes the file with
            // ebur128, persists the value in Qdrant, and emits an event
            // so the next playback starts normalized.
            //
            // Single dedicated thread to keep CPU bounded — feeding many
            // analyses in parallel would compete with playback decoding.
            // ---------------------------------------------------------------
            let lufs_indexer = indexer_for_events.clone();
            let lufs_engine_tx = engine_tx_media.clone();
            let lufs_app_handle = _app.handle().clone();
            // The original `lufs_backfill_tx` is dropped at end of setup; the
            // event-listener thread keeps its own clone, so the worker stays
            // alive until that thread shuts down.
            std::thread::Builder::new()
                .name("loudness-backfill".to_string())
                .spawn(move || {
                    use library_indexer::loudness::analyze_file;
                    while let Ok(track_id) = lufs_backfill_rx.recv() {
                        let track = match lufs_indexer.track(track_id) {
                            Ok(Some(t)) => t,
                            Ok(None) => continue,
                            Err(e) => {
                                tracing::warn!(
                                    track_id, ?e,
                                    "loudness-backfill: failed to load track"
                                );
                                continue;
                            }
                        };
                        // If another invocation populated the field meanwhile,
                        // skip work.
                        if track.lufs_integrated.is_some() {
                            continue;
                        }
                        let path = track.path.clone();
                        let analysis = match analyze_file(&path) {
                            Ok(a) => a,
                            Err(e) => {
                                tracing::warn!(
                                    track_id, path = %path.display(), %e,
                                    "loudness-backfill: analysis failed"
                                );
                                continue;
                            }
                        };
                        if let Err(e) =
                            lufs_indexer.set_track_lufs(track_id, analysis.integrated_lufs)
                        {
                            tracing::warn!(
                                track_id, ?e,
                                "loudness-backfill: persisting LUFS failed"
                            );
                            continue;
                        }
                        tracing::info!(
                            track_id,
                            lufs = analysis.integrated_lufs,
                            "loudness-backfill: track analyzed"
                        );
                        // Notify the frontend so any cached track lists can
                        // refresh if they care.
                        let _ = lufs_app_handle.emit(
                            "loudness-backfilled",
                            serde_json::json!({
                                "track_id": track_id.to_string(),
                                "lufs_integrated": analysis.integrated_lufs,
                            }),
                        );
                        // The track is currently playing under unity gain;
                        // applying mid-track would jump the volume. We
                        // intentionally do NOT push gain to the engine here
                        // — it will take effect on the next playback.
                        let _ = &lufs_engine_tx; // keep handle alive
                    }
                })
                .ok();

            #[allow(clippy::too_many_arguments)]
            fn event_loop(
                rx: &crossbeam_channel::Receiver<StateUpdate>,
                app_handle: &tauri::AppHandle,
                snap_writer: &Arc<Mutex<PlayerSnapshot>>,
                mc_reader: &Arc<Mutex<Option<souvlaki::MediaControls>>>,
                indexer: &library_indexer::IndexerHandle,
                cache_dir: &std::path::Path,
                media_cmd_rx: &crossbeam_channel::Receiver<souvlaki::MediaControlEvent>,
                engine_tx: &crossbeam_channel::Sender<EngineCommand>,
                lufs_backfill_tx: &crossbeam_channel::Sender<u64>,
                norm_target: &Arc<AtomicU32>,
            ) {
                let mut engine_ids = EngineTrackIds::default();
                while let Ok(event) = rx.recv() {
                    // A faixa da biblioteca é resolvida FORA do lock do
                    // snapshot (A40): o `player_play` da thread da janela
                    // trava nesse lock, e a consulta ao Qdrant pode demorar.
                    let started_track = match &event {
                        StateUpdate::TrackStarted(info) => {
                            match indexer.get_track_by_path(&info.path) {
                                Ok(Some(mut t)) => {
                                    if let Some(rel) = &t.album_cover_path {
                                        t.album_cover_path = Some(cache_dir.join(rel));
                                    }
                                    engine_ids.note(info.handle, t.id);
                                    Some(t)
                                }
                                Ok(None) => None,
                                Err(e) => {
                                    tracing::warn!(
                                        ?e,
                                        path = %info.path.display(),
                                        "failed to resolve library track"
                                    );
                                    None
                                }
                            }
                        }
                        _ => None,
                    };
                    let event_track_id = event_track_handle(&event).and_then(|h| engine_ids.get(h));
                    let mut ended_play: Option<PendingPlay> = None;
                    if let Ok(mut s) = snap_writer.lock() {
                        match &event {
                            StateUpdate::TrackStarted(info) => {
                                s.current_track = Some(info.clone());
                                let lib_track = started_track;

                                // Loudness normalization: compute the gain
                                // offset for this track and push it to the
                                // engine. Tracks without a LUFS measurement
                                // play at unity and are queued for backfill.
                                let (gain_db, needs_backfill) = match &lib_track {
                                    Some(t) => match t.lufs_integrated {
                                        Some(lufs) => (
                                            audio_engine::loudness::lufs_to_gain_db(
                                                lufs,
                                                norm_target_from_cell(norm_target),
                                            ),
                                            None,
                                        ),
                                        None => (0.0_f32, Some(t.id)),
                                    },
                                    None => (0.0_f32, None),
                                };
                                let _ = engine_tx
                                    .send(EngineCommand::DspSetNormGainDb(gain_db));
                                if let Some(id) = needs_backfill {
                                    if let Err(e) = lufs_backfill_tx.try_send(id) {
                                        tracing::debug!(
                                            track_id = id, ?e,
                                            "loudness-backfill: queue full or closed"
                                        );
                                    }
                                }

                                s.current_library_track = lib_track;
                                s.started_at = Some(unix_now());
                                if let Ok(mut mc) = mc_reader.lock() {
                                    if let Some(mc) = mc.as_mut() {
                                        let title = info
                                            .path
                                            .file_stem()
                                            .and_then(|os| os.to_str())
                                            .unwrap_or("Unknown");
                                        let _ = mc.set_metadata(souvlaki::MediaMetadata {
                                            title: Some(title),
                                            duration: info.duration,
                                            ..Default::default()
                                        });
                                    }
                                }
                            }
                            StateUpdate::StateChanged(ps) => {
                                s.is_playing =
                                    matches!(ps, PlaybackState::Playing { .. });
                                if matches!(
                                    ps,
                                    PlaybackState::Idle | PlaybackState::Stopped
                                ) {
                                    s.current_track = None;
                                    s.current_library_track = None;
                                }
                                if let Ok(mut mc) = mc_reader.lock() {
                                    if let Some(mc) = mc.as_mut() {
                                        let pb = match ps {
                                            PlaybackState::Playing { .. } => {
                                                souvlaki::MediaPlayback::Playing {
                                                    progress: None,
                                                }
                                            }
                                            PlaybackState::Paused { .. } => {
                                                souvlaki::MediaPlayback::Paused {
                                                    progress: None,
                                                }
                                            }
                                            _ => souvlaki::MediaPlayback::Stopped,
                                        };
                                        let _ = mc.set_playback(pb);
                                    }
                                }
                            }
                            StateUpdate::VolumeChanged(v) => {
                                s.volume = *v;
                            }
                            StateUpdate::Position(pos) => {
                                let ms = (pos.samples_played as f64
                                    / pos.sample_rate as f64
                                    * 1000.0) as i64;
                                // Posição atrasada da faixa anterior (o
                                // frontend já pediu a próxima) não entra na
                                // escuta da nova.
                                let same = match (event_track_id, s.current_track_id) {
                                    (Some(ev), Some(cur)) => ev == cur,
                                    _ => true,
                                };
                                if same {
                                    s.last_position_ms = Some(ms);
                                }
                            }
                            StateUpdate::TrackEnded(_) => {
                                ended_play = take_pending_play(&mut s, event_track_id);
                            }
                            StateUpdate::SpectrumData(_) => {}
                            _ => {}
                        }
                    }
                    if !matches!(&event, StateUpdate::SpectrumData(_)) {
                        let _ = app_handle.emit(
                            "player-state",
                            player_state_payload(&event, event_track_id),
                        );
                    }
                    // Gravação depois do emit e fora do lock: o fim chega à
                    // barra sem esperar o Qdrant, e o próximo evento do
                    // engine (TrackStarted do gapless) também não espera.
                    if let Some(p) = ended_play {
                        write_play_event_detached(indexer, p, "track_ended");
                    }

                    while let Ok(mev) = media_cmd_rx.try_recv() {
                        let cmd = match mev {
                            souvlaki::MediaControlEvent::Play => {
                                Some(EngineCommand::Play)
                            }
                            souvlaki::MediaControlEvent::Pause => {
                                Some(EngineCommand::Pause)
                            }
                            souvlaki::MediaControlEvent::Toggle => {
                                let playing = snap_writer
                                    .lock()
                                    .map(|s| s.is_playing)
                                    .unwrap_or(false);
                                if playing {
                                    Some(EngineCommand::Pause)
                                } else {
                                    Some(EngineCommand::Play)
                                }
                            }
                            souvlaki::MediaControlEvent::Stop => {
                                Some(EngineCommand::Stop)
                            }
                            souvlaki::MediaControlEvent::Next => {
                                let _ = app_handle.emit("mpris-command", "next");
                                None
                            }
                            souvlaki::MediaControlEvent::Previous => {
                                let _ =
                                    app_handle.emit("mpris-command", "previous");
                                None
                            }
                            _ => None,
                        };
                        if let Some(cmd) = cmd {
                            let _ = engine_tx.send(cmd);
                        }
                    }
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            capture::debug_capture_webview,
            lib_list_genres,
            lib_mood_vocabulary,
            lib_list_tracks,
            lib_list_albums,
            lib_list_artists,
            lib_search,
            lib_semantic_search,
            lib_mood_search,
            lib_get_track,
            lib_find_similar,
            lib_shuffle,
            lib_autoplay_next,
            lib_snapshot,
            lib_rescan,
            lib_list_playlists,
            lib_move_tracks,
            lib_unmark_tidal,
            lib_get_lyrics,
            lib_list_folders,
            lib_list_folder_tracks,
            lib_search_playlists,
            lib_record_play,
            lib_list_history,
            lib_toggle_like,
            lib_list_liked,
            lib_is_liked,
            lib_recommendations,
            list_backgrounds,
            list_shapes,
            spectrum_subscribe,
            spectrum_unsubscribe,
            list_themes,
            load_theme,
            watch_theme,
            unwatch_theme,
            get_track_color,
            lib_track_profile,
            lib_track_familiarity,
            lib_radio_excluded,
            lib_listen_stats,
            lib_sync_status,
            lib_radio_refuse,
            lib_radio_return,
            lib_radio_restore,
            get_track_palette,
            log_event,
            fs_read_text,
            fs_write_text,
            player_play,
            player_set_origin,
            player_pause,
            player_resume,
            player_stop,
            player_seek,
            player_set_volume,
            player_enqueue_next,
            player_load_paused,
            persist_load_state,
            persist_save_state,
            lib_get_tracks_by_ids,
            dsp_set_eq_band,
            dsp_set_eq_filter_type,
            dsp_set_eq_filter_mode,
            dsp_set_eq_slope,
            dsp_set_eq_solo,
            dsp_set_eq_mute,
            dsp_set_eq_mode,
            dsp_set_eq_enabled,
            dsp_set_eq_gain,
            dsp_set_limiter_enabled,
            dsp_set_limiter_threshold,
            dsp_set_limiter_knee,
            dsp_set_limiter_lookahead,
            dsp_set_limiter_mode,
            dsp_set_limiter_gain,
            dsp_set_limiter_boost,
            dsp_set_limiter_attack,
            dsp_set_limiter_release,
            dsp_set_limiter_stereo_link,
            dsp_set_limiter_sc_preamp,
            dsp_set_limiter_oversampling,
            dsp_set_limiter_dither,
            dsp_set_limiter_alr,
            dsp_set_limiter_alr_attack,
            dsp_set_limiter_alr_release,
            dsp_set_bass_amount,
            dsp_set_bass_drive,
            dsp_set_bass_blend,
            dsp_set_bass_freq,
            dsp_set_bass_floor,
            dsp_set_bass_bypass,
            dsp_set_bass_levels,
            dsp_set_bass_floor_active,
            dsp_set_bass_listen,
            dsp_set_bypass,
            norm_set_enabled,
            norm_get_state,
            bridge_set_enabled,
            bridge_get_status,
            norm_set_target,
            norm_get_target,
            get_state,
            get_system_resources,
            check_for_update,
            install_update,
            restart_app,
            list_system_fonts,
            get_media_port,
            lib_list_stations,
            lib_get_station,
            lib_create_station,
            lib_delete_station,
            lib_play_station,
            lib_station_next,
            slsk::slsk_status,
            slsk::slsk_search,
            slsk::slsk_results,
            slsk::slsk_cancel_search,
            slsk::slsk_dedup_probe,
            slsk::slsk_download,
            slsk::slsk_jobs,
            slsk::slsk_try_other_source,
            slsk::slsk_cancel,
            slsk::slsk_clear_finished,
            slsk::crate_sc_search,
            slsk::crate_sc_resolve,
            slsk::crate_sc_probe,
            slsk::crate_sc_artwork,
            slsk::crate_download,
            slsk::crate_sources_status,
            slsk::crate_tidal_jobs,
            slsk::crate_tidal_enqueue,
            slsk::crate_tidal_resend,
            slsk::crate_tidal_search,
            slsk::crate_tidal_artist,
            slsk::crate_tidal_preview,
            slsk::crate_tidal_cover,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn dirs_home() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/home"))
}

pub(crate) fn cache_dir() -> PathBuf {
    dirs_home().join(".cache/rustify-player")
}

// ──────────────────────────────────────────────────────────────────────────────
// Stations — radio stations persistentes em JSON
// ──────────────────────────────────────────────────────────────────────────────

/// Tipo da station: seed usa find_similar sobre as seed tracks;
/// mood usa lib_mood_search com a query textual.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum StationKind {
    Seed,
    Mood,
}

/// Estatisticas de uso da station (atualizadas pelo lib_play_station).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct StationStats {
    pub played: u32,
    pub last_played_at: Option<i64>, // Unix timestamp (segundos)
    pub match_avg: Option<f32>,      // media de score das recomendacoes
}

/// Serde do wire de `seed_track_ids`: track IDs sao u64 > 2^53 e corrompem
/// silenciosamente em JS number, entao saem como STRING (igual `Track.id`).
/// A deserializacao aceita tambem numbers — JSONs legados em disco foram
/// gravados assim.
mod seed_ids_wire {
    use serde::ser::SerializeSeq;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(ids: &[u64], s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(ids.len()))?;
        for id in ids {
            seq.serialize_element(&id.to_string())?;
        }
        seq.end()
    }

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum NumOrStr {
        Num(u64),
        Str(String),
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u64>, D::Error> {
        let raw = Vec::<NumOrStr>::deserialize(d)?;
        raw.into_iter()
            .map(|v| match v {
                NumOrStr::Num(n) => Ok(n),
                NumOrStr::Str(s) => s.parse::<u64>().map_err(serde::de::Error::custom),
            })
            .collect()
    }
}

/// Sorteio ponderado geometrico sobre os primeiros `prefix` elementos:
/// amostragem SEM reposicao com peso `r^i` (r = 0.7, i = posicao original no
/// rank). O rank-1 segue o mais provavel (~30% com prefix 8), mas a cauda
/// participa — variedade entre chamadas com exploracao leve. Substitui o
/// Fisher-Yates uniforme, que dava a MESMA chance ao rank-1 e ao rank-N do
/// prefixo, achatando o re-rank hibrido que custou 2 roundtrips + batch de
/// enrichments pra computar. xorshift inline — sem crate rand.
fn weighted_pick_prefix<T>(items: &mut Vec<T>, prefix: usize, seed: u64) {
    const R: f64 = 0.7;
    let n = prefix.min(items.len());
    if n < 2 {
        return;
    }
    // xorshift* — o scrambling multiplicativo e obrigatorio: sem ele, seeds
    // pequenas (timestamps proximos) produzem uma primeira saida quase-zero
    // e o sorteio degenera em "rank-1 sempre vence".
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut rand01 = move || -> f64 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 11) as f64 / (1u64 << 53) as f64
    };
    let mut pool: Vec<(usize, f64)> = (0..n).map(|i| (i, R.powi(i as i32))).collect();
    let mut order: Vec<usize> = Vec::with_capacity(n);
    while pool.len() > 1 {
        let total: f64 = pool.iter().map(|(_, w)| w).sum();
        let mut target = rand01() * total;
        let mut chosen = pool.len() - 1;
        for (k, (_, w)) in pool.iter().enumerate() {
            if target < *w {
                chosen = k;
                break;
            }
            target -= *w;
        }
        order.push(pool.remove(chosen).0);
    }
    order.push(pool[0].0);

    let mut head: Vec<Option<T>> = items.drain(..n).map(Some).collect();
    let mut out: Vec<T> = order
        .into_iter()
        .map(|i| head[i].take().expect("indice sorteado unico"))
        .collect();
    out.extend(items.drain(..));
    *items = out;
}

/// Remove duplicatas preservando a ordem de primeira ocorrencia. Desde a v3
/// `behavioral_signals` ja retorna positives distintos — isto e cinto de
/// seguranca de contrato pra seeds de station.
fn dedup_preserving_order(ids: &[u64]) -> Vec<u64> {
    let mut seen = std::collections::HashSet::new();
    ids.iter().copied().filter(|id| seen.insert(*id)).collect()
}

/// Metadados completos de uma station (persiste em disco como JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Station {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub tone: String,
    pub desc: String,
    pub kind: StationKind,
    /// IDs das tracks seed (usados quando kind = Seed).
    #[serde(default, with = "seed_ids_wire")]
    pub seed_track_ids: Vec<u64>,
    /// Query textual de mood (usada quando kind = Mood).
    #[serde(default)]
    pub query: Option<String>,
    pub stats: StationStats,
}

/// Retorna o diretorio de stations, criando-o se necessario.
fn stations_dir(data_dir: &std::path::Path) -> std::io::Result<std::path::PathBuf> {
    let dir = data_dir.join("stations");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// Le todos os JSONs do diretorio de stations.
fn read_all_stations(data_dir: &std::path::Path) -> Vec<Station> {
    let dir = match stations_dir(data_dir) {
        Ok(d) => d,
        Err(_) => return Vec::new(),
    };
    let mut stations = Vec::new();
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            if let Ok(txt) = std::fs::read_to_string(&path) {
                if let Ok(s) = serde_json::from_str::<Station>(&txt) {
                    stations.push(s);
                }
            }
        }
    }
    // Ordena por played descrescente, depois por last_played_at descrescente.
    stations.sort_by(|a, b| {
        b.stats
            .played
            .cmp(&a.stats.played)
            .then_with(|| b.stats.last_played_at.cmp(&a.stats.last_played_at))
    });
    stations
}

/// Grava uma station em disco.
fn write_station(data_dir: &std::path::Path, station: &Station) -> Result<(), String> {
    let dir = stations_dir(data_dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{}.json", station.id));
    let json = serde_json::to_string_pretty(station).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())
}

/// Retorna timestamp Unix em segundos.
fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Gera tracks para uma station conforme seu kind — sem contexto de sessão
/// (nenhum exclude/negative/seed de lote anterior). Wrapper fino de
/// [`generate_station_batch`]: usado pelo preview (`lib_get_station`) e pelo
/// primeiro lote de `lib_play_station`, onde não há sessão em andamento
/// ainda. Comportamento idêntico ao pré-Fase-2.
fn generate_station_tracks(station: &Station, lib: &Library, limit: usize) -> Vec<Track> {
    generate_station_batch(station, lib, &[], &[], &HashMap::new(), limit)
}

/// Gera um LOTE de tracks para uma station, com contexto de sessão
/// (Fase 2 do session-awareness):
/// - `exclude_ids` — hard filter (`must_not has_id`): tracks já vistas
///   nesta rodada (seenIds do `radioSession` client-side).
/// - `session_negatives` — penaliza candidatos próximos dos skips desta
///   rodada (`skippedIds`), fundidos com os negativos GLOBAIS de
///   `behavioral_signals()` numa única chamada antes do loop de seeds.
/// - `seed_counts` — contagem de artistas já presentes na fila (lote(s)
///   anterior(es)), dá continuidade ao cap por artista entre chamadas
///   (`cap_per_artist_soft_seeded`).
fn generate_station_batch(
    station: &Station,
    lib: &Library,
    exclude_ids: &[u64],
    session_negatives: &[u64],
    seed_counts: &HashMap<String, usize>,
    limit: usize,
) -> Vec<Track> {
    // Recusas do CEO (B9): "nunca no rádio" e "fora desta station" entram
    // como filtro duro, junto do exclude da rodada. Devolução perdoa pulos
    // cedo no nunca-termina (`gate` nos never_ending_ids abaixo).
    let gate = radio_gate(lib, Some(&station.id));
    let mut exclude_all: Vec<u64> = exclude_ids.to_vec();
    exclude_all.extend(gate.refused_ids());
    let exclude_ids: &[u64] = &exclude_all;
    tracing::debug!(
        station_id = %station.id,
        exclude_count = exclude_ids.len(),
        session_negatives_count = session_negatives.len(),
        "generate_station_batch: gerando lote de station"
    );
    match station.kind {
        StationKind::Seed => {
            // Para cada seed track, busca similares (rank MERT), re-rankeia
            // pela vibe DAQUELE seed e toma o topo — a station mistura as
            // vizinhancas curadas de cada seed, nao o rank MERT cru.
            // Dedup dos seeds: JSONs legados podem ter ids repetidos (bug do
            // take(5) sobre positives ponderados) — sem dedup o per_seed
            // encolhe e a mesma vizinhanca e consultada N vezes.
            let client = lib.handle.client();
            let seeds = dedup_preserving_order(&station.seed_track_ids);
            let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();
            let mut tracks = Vec::new();
            let per_seed = (limit / seeds.len().max(1)).max(5);
            // Over-fetch por seed: espaco pro re-rank hibrido reordenar
            // antes do corte em per_seed.
            let per_seed_fetch = per_seed * 3;
            // Negativos GLOBAIS dos behavioral_signals — paridade com o
            // autoplay (Fase 0/1 do session-awareness): a station nunca
            // recebia negatives, entao candidatos parecidos com skips
            // fortes do usuario entravam livremente. Falha degrada pra
            // vazio (station segue funcionando sem o sinal). UMA chamada
            // antes do loop de seeds — evita N roundtrips redundantes.
            let global_negatives = lib
                .handle
                .behavioral_signals()
                .map(|(_, neg)| neg)
                .unwrap_or_else(|e| {
                    tracing::warn!(error = %e, "station: behavioral_signals falhou — sem negatives");
                    Vec::new()
                });
            // session_negatives (skips desta rodada) UNIAO negativos globais,
            // dedup — e o que penaliza o recommend na tentativa principal.
            let combined_negatives: Vec<u64> = {
                let mut set: std::collections::HashSet<u64> =
                    session_negatives.iter().copied().collect();
                set.extend(global_negatives.iter().copied());
                set.into_iter().collect()
            };
            for &sid in &seeds {
                // Fallback em camadas por seed, mesmo espirito do pool duplo
                // de lib_autoplay_next: combined_negatives -> so globais ->
                // sem negatives (== comportamento pre-Fase-2) antes de
                // desistir daquele seed. exclude_ids (hard filter) e
                // constante nas 3 tentativas. A tentativa so vale se sobrar
                // candidata DEPOIS do filtro de nunca-termina (faixa que o
                // motor insiste em servir e nunca termina sai ANTES do
                // re-rank, pra nao gastar vaga do per_seed); se ele zerar,
                // segue pra proxima camada.
                let cands = first_nonempty_layer(
                    [
                        combined_negatives.as_slice(),
                        global_negatives.as_slice(),
                        &[],
                    ],
                    |negatives| {
                        let recs = client
                            .recommend(&[sid], negatives, exclude_ids, per_seed_fetch)
                            .unwrap_or_default();
                        // Resolve as tracks preservando a ordem (= rank MERT).
                        let mut cands: Vec<Track> = Vec::new();
                        for (track_id, _score) in recs {
                            if let Ok(Some(t)) = lib.handle.track(track_id) {
                                cands.push(t);
                            }
                        }
                        let never =
                            never_ending_ids(lib, &cands.iter().map(|t| t.id).collect::<Vec<_>>(), &gate);
                        cands.retain(|t| !never.contains(&t.id));
                        cands
                    },
                );
                // Uma chamada batch de enrichments por seed e aceitavel —
                // o Qdrant e sidecar localhost.
                let ranked = rerank_by_seed_vibe(lib, sid, cands);
                for mut t in ranked.into_iter().take(per_seed) {
                    if seen.insert(t.id) {
                        if let Some(rel) = &t.album_cover_path {
                            t.album_cover_path = Some(lib.cache_dir.join(rel));
                        }
                        tracks.push(t);
                    }
                }
            }
            // Cap por artista antes do corte final — sem isto uma station
            // podia sair dominada por um artista so. Versao SOFT com
            // continuidade de sessao (seed_counts): se o cap derrubar o
            // total abaixo do limit pedido (vizinhos MERT concentrados em
            // poucos artistas), completa com os cortados — station curta e
            // pior que station repetida.
            let mut tracks = rerank::cap_per_artist_soft_seeded(tracks, 2, limit, seed_counts);
            tracks.truncate(limit);
            tracks
        }
        StationKind::Mood => {
            let query = station.query.clone().unwrap_or_default();
            if query.is_empty() {
                return Vec::new();
            }
            let client = lib.handle.client();
            let filters = library_indexer::MoodFilters::parse(&query);
            if filters.is_empty() {
                return Vec::new();
            }
            // session_negatives NAO se aplica aqui — scroll de enrichments
            // nao e vetorial, negativos reais nao tem como penalizar. Only
            // exclude_ids (hard filter, client-side pos-scroll). Over-fetch
            // proporcional ao exclude pra manter a chance de bater `limit`
            // apos o filtro; o filtro de nunca-termina (paridade com autoplay
            // e station seed) e o de genero tambem cortam, entao se o lote
            // sair curto e o scroll ainda tinha mais, busca de novo com o
            // dobro (ate MOOD_FETCH_ROUNDS). Com exclude vazio e nada
            // filtrado e identico ao comportamento pre-Fase-2.
            const MOOD_FETCH_ROUNDS: usize = 4;
            let exclude_set: std::collections::HashSet<u64> =
                exclude_ids.iter().copied().collect();
            let mut fetch = limit + exclude_ids.len();
            let mut tracks = Vec::new();
            for _ in 0..MOOD_FETCH_ROUNDS {
                let ids = match client.mood_search_enrichments(&filters, fetch) {
                    Ok(v) => v,
                    Err(_) => return Vec::new(),
                };
                let exhausted = ids.len() < fetch;
                let never = never_ending_ids(lib, &ids, &gate);
                tracks = mood_tracks(lib, &ids, &exclude_set, &never, filters.genre.as_deref(), limit);
                if tracks.len() >= limit || exhausted {
                    break;
                }
                fetch *= 2;
            }
            tracks
        }
    }
}

/// Primeira camada (em ordem) cujas candidatas, ja filtradas por `fetch`,
/// nao saem vazias. Todas vazias = vazio.
fn first_nonempty_layer<L, T>(layers: impl IntoIterator<Item = L>, mut fetch: impl FnMut(L) -> Vec<T>) -> Vec<T> {
    for layer in layers {
        let out = fetch(layer);
        if !out.is_empty() {
            return out;
        }
    }
    Vec::new()
}

/// Lote da station de mood a partir dos ids do scroll de enrichments, na
/// ordem deles: sem exclude, sem nunca-termina, so o genero pedido (o scroll
/// nao conhece genre — payload de rustify_tracks), ate `limit`.
fn mood_tracks(
    lib: &Library,
    ids: &[u64],
    exclude: &std::collections::HashSet<u64>,
    never: &std::collections::HashSet<u64>,
    genre: Option<&str>,
    limit: usize,
) -> Vec<Track> {
    let mut tracks = Vec::new();
    for &track_id in ids {
        if exclude.contains(&track_id) || never.contains(&track_id) {
            continue;
        }
        if let Ok(Some(mut t)) = lib.handle.track(track_id) {
            if let Some(rel) = &t.album_cover_path {
                t.album_cover_path = Some(lib.cache_dir.join(rel));
            }
            // Mesmo filtro client-side do lib_mood_search: sem isto,
            // station mood com termo de genero ignorava o genero.
            if let Some(g) = genre {
                if t.genre_name.as_deref() != Some(g) {
                    continue;
                }
            }
            tracks.push(t);
            if tracks.len() >= limit {
                break;
            }
        }
    }
    tracks
}

/// Resolve a contagem de artistas já presentes na fila (por track IDs) pra
/// alimentar `cap_per_artist_soft_seeded` — sem isto o cap por artista do
/// topup não teria memória do(s) lote(s) anterior(es). Mesma normalização
/// de chave do cap real (`rerank::artist_key`), senão a contagem diverge do
/// que o cap efetivamente compara.
fn resolve_artist_counts(lib: &Library, ids: &[u64]) -> HashMap<String, usize> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for &id in ids {
        if let Ok(Some(t)) = lib.handle.track(id) {
            let key = rerank::artist_key(t.artist_name.as_deref());
            if key.is_empty() {
                continue;
            }
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    counts
}

// ── Commands de stations ─────────────────────────────────────────────────────

#[tauri::command]
fn lib_list_stations(lib: State<Library>) -> Vec<Station> {
    read_all_stations(&lib.data_dir)
}

#[tauri::command]
async fn lib_get_station(lib: State<'_, Library>, id: String, limit: Option<usize>) -> Result<Option<serde_json::Value>, String> {
    let lib = lib.inner().clone();
    off_main("lib_get_station", IPC_SCAN, move || lib_get_station_blocking(&lib, id, limit)).await
}

fn lib_get_station_blocking(
    lib: &Library,
    id: String,
    limit: Option<usize>,
) -> Result<Option<serde_json::Value>, String> {
    let stations = read_all_stations(&lib.data_dir);
    let Some(station) = stations.into_iter().find(|s| s.id == id) else {
        return Ok(None);
    };
    let lim = limit.unwrap_or(40);
    let tracks = generate_station_tracks(&station, &lib, lim);
    let mut val = serde_json::to_value(&station).map_err(|e| e.to_string())?;
    val["tracks"] = serde_json::to_value(&tracks).map_err(|e| e.to_string())?;
    Ok(Some(val))
}

#[tauri::command]
fn lib_create_station(
    lib: State<Library>,
    name: String,
    kind: String,
    seed_track_ids: Option<Vec<u64>>,
    query: Option<String>,
    icon: Option<String>,
    tone: Option<String>,
    desc: Option<String>,
) -> Result<Station, String> {
    let station_kind = match kind.as_str() {
        "mood" => StationKind::Mood,
        _ => StationKind::Seed,
    };
    // ID: slug do nome + timestamp para unicidade.
    let slug: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let ts = now_unix();
    let id = format!("{slug}-{ts}");

    let station = Station {
        id,
        name,
        icon: icon.unwrap_or_else(|| "lucide:radio".to_string()),
        tone: tone.unwrap_or_else(|| "tone-lavender".to_string()),
        desc: desc.unwrap_or_default(),
        kind: station_kind,
        seed_track_ids: seed_track_ids.unwrap_or_default(),
        query,
        stats: StationStats::default(),
    };
    write_station(&lib.data_dir, &station)?;
    Ok(station)
}

#[tauri::command]
fn lib_delete_station(lib: State<Library>, id: String) -> Result<bool, String> {
    let dir = stations_dir(&lib.data_dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{id}.json"));
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
async fn lib_play_station(lib: State<'_, Library>, id: String, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_play_station", IPC_SCAN, move || lib_play_station_blocking(&lib, id, limit)).await
}

fn lib_play_station_blocking(
    lib: &Library,
    id: String,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let mut stations = read_all_stations(&lib.data_dir);
    let Some(station) = stations.iter_mut().find(|s| s.id == id) else {
        return Err(format!("station '{id}' nao encontrada"));
    };
    station.stats.played += 1;
    station.stats.last_played_at = Some(now_unix());
    let updated = station.clone();
    write_station(&lib.data_dir, &updated)?;

    let tracks = generate_station_tracks(&updated, &lib, limit.unwrap_or(40));
    Ok(tracks)
}

/// Lote incremental de uma station EM ANDAMENTO (Fase 2 do
/// session-awareness) — usado pelo topup do frontend (imediato apos skip,
/// Fase 3, ou perto do fim da fila). `exclude_ids`/`session_negative_ids`
/// chegam como String no wire (track IDs sao u64 > 2^53); IDs que nao
/// parseiam sao silenciosamente ignorados (`filter_map`), mesmo padrao de
/// `lib_autoplay_next`/`lib_get_tracks_by_ids`. `seed_counts` e resolvido
/// server-side a partir dos proprios `exclude_ids` (== tracks ja na fila
/// desta rodada), entao o cap por artista tem continuidade sem o frontend
/// precisar mandar contagens.
#[tauri::command]
async fn lib_station_next(lib: State<'_, Library>, station_id: String, exclude_ids: Vec<String>, session_negative_ids: Vec<String>, limit: Option<usize>) -> Result<Vec<Track>, String> {
    let lib = lib.inner().clone();
    off_main("lib_station_next", IPC_SCAN, move || lib_station_next_blocking(&lib, station_id, exclude_ids, session_negative_ids, limit)).await
}

fn lib_station_next_blocking(
    lib: &Library,
    station_id: String,
    exclude_ids: Vec<String>,
    session_negative_ids: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<Track>, String> {
    let stations = read_all_stations(&lib.data_dir);
    let station = stations
        .into_iter()
        .find(|s| s.id == station_id)
        .ok_or_else(|| format!("station '{station_id}' nao encontrada"))?;
    let exclude: Vec<u64> = exclude_ids.iter().filter_map(|s| s.parse().ok()).collect();
    let negatives: Vec<u64> = session_negative_ids
        .iter()
        .filter_map(|s| s.parse().ok())
        .collect();
    let seed_counts = resolve_artist_counts(&lib, &exclude);
    Ok(generate_station_batch(
        &station,
        &lib,
        &exclude,
        &negatives,
        &seed_counts,
        limit.unwrap_or(6),
    ))
}

/// Cria a station "Your Mix" (seed baseada em behavioral_signals) se o
/// diretorio de stations estiver vazio. Chamado no setup do app.
fn maybe_seed_default_station(lib: &Library) {
    let dir = match stations_dir(&lib.data_dir) {
        Ok(d) => d,
        Err(_) => return,
    };
    // So cria se o diretorio estiver vazio.
    let is_empty = std::fs::read_dir(&dir)
        .map(|mut d| d.next().is_none())
        .unwrap_or(true);
    if !is_empty {
        return;
    }

    // Pega as tracks mais tocadas do behavioral_signals como seeds.
    // Dedup obrigatorio: os positives vem PONDERADOS (id repetido ate 5x) —
    // take(5) cru ja produziu uma Your Mix com a mesma track 5 vezes.
    let seed_ids: Vec<u64> = match lib.handle.behavioral_signals() {
        Ok((history, _)) => dedup_preserving_order(&history)
            .into_iter()
            .take(5)
            .collect(),
        Err(_) => return,
    };
    if seed_ids.is_empty() {
        return;
    }

    let station = Station {
        id: "your-mix".to_string(),
        name: "Your Mix".to_string(),
        icon: "lucide:sparkles".to_string(),
        tone: "tone-lavender".to_string(),
        desc: "gerada a partir das suas tracks favoritas".to_string(),
        kind: StationKind::Seed,
        seed_track_ids: seed_ids,
        query: None,
        stats: StationStats::default(),
    };
    let _ = write_station(&lib.data_dir, &station);
    tracing::info!("station 'Your Mix' criada com seeds de behavioral_signals");
}

// ──────────────────────────────────────────────────────────────────────────────
// Testes unitarios — bridge e calculadora de contraste
// ──────────────────────────────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use super::*;

    // ── Assinantes do espectro: o contador nunca passa de 0 para baixo ─────

    #[test]
    fn assinante_do_espectro_sai_sem_passar_de_zero() {
        let n = AtomicUsize::new(2);
        release_subscriber(&n);
        assert_eq!(n.load(Ordering::Relaxed), 1);
        release_subscriber(&n);
        assert_eq!(n.load(Ordering::Relaxed), 0);
        // Unsubscribe a mais (componente desmontado duas vezes): fica em 0.
        release_subscriber(&n);
        assert_eq!(n.load(Ordering::Relaxed), 0);
    }

    // ── A50: erro de tema em PT, com a linha e onde corrigir ───────────────

    #[test]
    fn erro_de_yaml_do_tema_diz_arquivo_linha_e_pasta() {
        let bad = "surfaces:\n  canvas: \"#000\"\n  : x: y\n";
        let e = serde_yaml::from_str::<serde_yaml::Value>(bad).unwrap_err();
        let msg = theme_yaml_error_msg("noite.yaml", e.location().map(|l| l.line()));
        assert!(msg.starts_with("O tema noite.yaml tem um erro de YAML na linha "), "{msg}");
        assert!(msg.contains("~/.local/share/rustify-player/themes/"));
        assert!(!msg.contains("Invalid"));
        let sem_linha = theme_yaml_error_msg("noite.yaml", None);
        assert!(sem_linha.starts_with("O tema noite.yaml tem um erro de YAML."));
    }

    // ── A40: comandos fora da thread da janela, com teto de espera ─────────

    #[test]
    fn prazo_devolve_o_resultado_quando_o_trabalho_cabe() {
        let r = run_with_deadline("teste", std::time::Duration::from_secs(2), || Ok(41 + 1));
        assert_eq!(r, Ok(42));
        let e: Result<u8, String> =
            run_with_deadline("teste", std::time::Duration::from_secs(2), || Err("falhou".into()));
        assert_eq!(e, Err("falhou".into()));
    }

    #[test]
    fn prazo_estourado_devolve_erro_sem_esperar_o_trabalho() {
        let t0 = std::time::Instant::now();
        let r: Result<u8, String> = run_with_deadline("lib_lento", std::time::Duration::from_millis(50), || {
            std::thread::sleep(std::time::Duration::from_secs(2));
            Ok(1)
        });
        assert!(t0.elapsed() < std::time::Duration::from_secs(1), "esperou o trabalho inteiro");
        let msg = r.unwrap_err();
        assert!(msg.contains("lib_lento") && msg.contains("não respondeu"), "{msg}");
    }

    fn snap_tocando(track_id: u64) -> PlayerSnapshot {
        PlayerSnapshot {
            current_track: Some(TrackInfo {
                handle: audio_engine::TrackHandle(1),
                path: PathBuf::from("/m/a.flac"),
                sample_rate: 44_100,
                channels: 2,
                bit_depth: Some(16),
                total_frames: None,
                duration: Some(std::time::Duration::from_secs(200)),
                track_gain_db: None,
                album_gain_db: None,
                track_peak: None,
                album_peak: None,
            }),
            current_origin: Some("autoplay".into()),
            current_track_id: Some(track_id),
            current_context_id: Some("radio:1".into()),
            started_at: Some(100),
            last_position_ms: Some(50_000),
            ..Default::default()
        }
    }

    #[test]
    fn escuta_pendente_sai_do_snapshot_inteira_e_o_slot_fica_limpo() {
        let big = u64::MAX - 3;
        let mut s = snap_tocando(big);
        let p = take_pending_play(&mut s, None).expect("escuta completa");
        assert_eq!(
            p,
            PendingPlay {
                track_id: big,
                origin: "autoplay".into(),
                started_at: 100,
                end_position_ms: 50_000,
                duration_ms: 200_000,
                context_id: Some("radio:1".into()),
            }
        );
        assert_eq!(s.current_track_id, None);
        assert_eq!(s.current_origin, None);
        assert_eq!(s.current_context_id, None);
        assert!(take_pending_play(&mut s, None).is_none(), "não grava duas vezes");
    }

    #[test]
    fn escuta_incompleta_nao_sai_e_nao_mexe_no_snapshot() {
        let mut s = snap_tocando(7);
        s.started_at = None;
        assert!(take_pending_play(&mut s, None).is_none());
        assert_eq!(s.current_track_id, Some(7));
        assert_eq!(s.current_context_id.as_deref(), Some("radio:1"));
    }

    #[test]
    fn fim_tardio_de_outra_faixa_nao_fecha_a_escuta_atual() {
        // player_play(B) já trocou o snapshot; o TrackEnded(A) chega depois.
        let mut s = snap_tocando(20);
        assert!(take_pending_play(&mut s, Some(10)).is_none());
        assert_eq!(s.current_track_id, Some(20), "a escuta de B segue aberta");
        assert!(take_pending_play(&mut s, Some(20)).is_some());
    }

    #[test]
    fn fim_de_a_depois_do_inicio_de_b_ainda_resolve_o_id_de_a() {
        use audio_engine::TrackHandle;
        let mut ids = EngineTrackIds::default();
        ids.note(TrackHandle(1), 111);
        ids.note(TrackHandle(2), 222);
        assert_eq!(ids.get(TrackHandle(1)), Some(111));
        assert_eq!(ids.get(TrackHandle(2)), Some(222));
        for h in 3..10 {
            ids.note(TrackHandle(h), h * 100);
        }
        assert_eq!(ids.get(TrackHandle(1)), None, "guarda só as últimas");
        assert_eq!(ids.get(TrackHandle(9)), Some(900));
    }

    #[test]
    fn evento_do_player_mantem_a_forma_e_ganha_o_id_em_texto() {
        use audio_engine::{PositionUpdate, TrackHandle};
        let big = u64::MAX - 1;
        let fim = player_state_payload(&StateUpdate::TrackEnded(TrackHandle(3)), Some(big));
        assert_eq!(fim["TrackEnded"], serde_json::json!(3));
        assert_eq!(fim["track_id"], serde_json::json!(big.to_string()));
        let pos = StateUpdate::Position(PositionUpdate {
            track: TrackHandle(3),
            samples_played: 44_100,
            sample_rate: 44_100,
            channels: 2,
        });
        assert_eq!(event_track_handle(&pos), Some(TrackHandle(3)));
        let pos_json = player_state_payload(&pos, None);
        assert_eq!(pos_json["Position"]["samples_played"], serde_json::json!(44_100));
        assert!(pos_json.get("track_id").is_none(), "sem id conhecido, sem o campo");
        // Variante sem objeto (string) passa intacta.
        let parado = player_state_payload(&StateUpdate::StateChanged(PlaybackState::Stopped), Some(1));
        assert_eq!(parado["StateChanged"], serde_json::json!("Stopped"));
    }

    #[test]
    fn panico_no_trabalho_vira_erro_e_nao_derruba_quem_espera() {
        let r: Result<u8, String> =
            run_with_deadline("lib_panico", std::time::Duration::from_secs(2), || panic!("bum"));
        assert!(r.unwrap_err().contains("lib_panico"));
    }
    use std::collections::HashMap;

    #[test]
    fn familiaridade_dto_expoe_so_fins_e_like_com_nomes_estaveis() {
        let f = familiarity::TrackFamiliarity { ended: 4, motor_attempts: 9, early_skips: 2 };
        let dto = familiarity_dto(f, true);
        assert_eq!(dto, TrackFamiliarityDto { full_listens: 4, liked: true });
        assert_eq!(
            serde_json::to_value(&dto).unwrap(),
            serde_json::json!({ "full_listens": 4, "liked": true })
        );
        let zero = familiarity_dto(Default::default(), false);
        assert_eq!((zero.full_listens, zero.liked), (0, false));
    }

    // ── Mover para playlist (CMR-298) ──────────────────────────────────

    #[test]
    fn destino_existente_e_usado_como_esta_e_novo_e_sanitizado() {
        let existing = vec!["Funk: BR".to_string(), "Rap".to_string()];
        assert_eq!(resolve_dest_playlist(&existing, "Funk: BR").unwrap(), "Funk: BR");
        assert_eq!(resolve_dest_playlist(&existing, "Treino: pesado").unwrap(), "Treino_ pesado");
        assert_eq!(resolve_dest_playlist(&existing, "  Nova   pasta ").unwrap(), "Nova pasta");
    }

    #[test]
    fn destino_novo_que_so_muda_a_caixa_e_recusado() {
        let existing = vec!["Funk: BR".to_string(), "Rap".to_string()];
        assert!(resolve_dest_playlist(&existing, "rap").is_err());
        assert!(resolve_dest_playlist(&existing, "FUNK: br").is_err());
        // Sanitizado que bate EXATO com uma existente é ela mesma.
        assert_eq!(resolve_dest_playlist(&["Treino_ pesado".to_string()], "Treino: pesado").unwrap(), "Treino_ pesado");
    }

    #[test]
    fn listagem_de_playlists_pula_ocultas_e_de_sistema() {
        let tmp = tempfile::tempdir().unwrap();
        for d in ["Rap", "funk", ".rustify-incoming", "_Compilations"] {
            std::fs::create_dir(tmp.path().join(d)).unwrap();
        }
        std::fs::write(tmp.path().join("solto.flac"), "x").unwrap();
        assert_eq!(list_playlist_dirs(tmp.path()).unwrap(), vec!["funk", "Rap"]);
    }

    #[test]
    fn snapshot_passa_ao_id_e_caminho_novos_da_faixa_movida() {
        let mut snap = PlayerSnapshot {
            current_track_id: Some(18_446_744_073_709_551_615),
            current_track: Some(audio_engine::TrackInfo {
                handle: audio_engine::TrackHandle(1),
                path: PathBuf::from("/m/Rap/A/B/x.flac"),
                sample_rate: 44100, channels: 2, bit_depth: Some(16), total_frames: None,
                duration: None, track_gain_db: None, album_gain_db: None, track_peak: None, album_peak: None,
            }),
            ..Default::default()
        };
        let report: library_indexer::MoveReport = serde_json::from_value(serde_json::json!({
            "dest_playlist": "Nova", "moved": 1, "already_there": 0, "failed": 0, "pending": 0,
            "items": [{
                "track_id": "18446744073709551615", "new_track_id": "42",
                "new_path": "/m/Nova/A/B/x.flac", "new_lrc_path": null, "title": "x",
                "status": "moved", "detail": null
            }]
        }))
        .unwrap();
        remap_snapshot_after_move(&mut snap, &report);
        assert_eq!(snap.current_track_id, Some(42));
        assert_eq!(snap.current_track.unwrap().path, PathBuf::from("/m/Nova/A/B/x.flac"));
    }

    #[test]
    fn snapshot_de_outra_faixa_fica_intacto() {
        let mut snap = PlayerSnapshot { current_track_id: Some(7), ..Default::default() };
        let report = library_indexer::MoveReport::new("Nova", vec![]);
        remap_snapshot_after_move(&mut snap, &report);
        assert_eq!(snap.current_track_id, Some(7));
    }

    // ── Stations: wire de seed_track_ids e dedup de seeds ──────────────────

    #[test]
    fn station_seed_ids_serializam_como_string_e_leem_number_legado() {
        // JSONs legados em disco tem seed_track_ids como numbers — precisam
        // continuar deserializando.
        let legacy = r#"{
            "id": "x", "name": "X", "icon": "i", "tone": "t", "desc": "",
            "kind": "seed",
            "seed_track_ids": [3940784406639047387, 42],
            "query": null,
            "stats": { "played": 0, "last_played_at": null, "match_avg": null }
        }"#;
        let s: Station = serde_json::from_str(legacy).expect("deserializa legado");
        assert_eq!(s.seed_track_ids, vec![3940784406639047387u64, 42]);

        // No wire (e nos JSONs novos) os IDs saem como STRING — u64 > 2^53
        // corrompe em JS number.
        let v = serde_json::to_value(&s).expect("serializa");
        assert_eq!(v["seed_track_ids"][0], serde_json::json!("3940784406639047387"));
        assert_eq!(v["seed_track_ids"][1], serde_json::json!("42"));

        // Roundtrip: strings deserializam de volta pro mesmo Vec<u64>.
        let s2: Station = serde_json::from_value(v).expect("deserializa strings");
        assert_eq!(s2.seed_track_ids, s.seed_track_ids);
    }

    #[test]
    fn dedup_preserving_order_remove_duplicatas_mantendo_ordem() {
        // Cinto de seguranca: behavioral_signals v3 ja retorna distintos,
        // mas seeds de station nao podem depender desse contrato.
        let input = vec![7u64, 7, 7, 3, 7, 3, 9];
        assert_eq!(dedup_preserving_order(&input), vec![7, 3, 9]);
        assert_eq!(dedup_preserving_order(&[]), Vec::<u64>::new());
    }

    #[test]
    fn weighted_pick_preserva_elementos_e_sufixo() {
        let original: Vec<u64> = (0..20).collect();
        let mut v = original.clone();
        weighted_pick_prefix(&mut v, 8, 12345);
        // Sufixo (alem do prefix) fica intocado — o rank do re-rank hibrido
        // so pode ser perturbado no topo.
        assert_eq!(&v[8..], &original[8..]);
        // Prefixo e uma permutacao dos mesmos elementos.
        let mut pre: Vec<u64> = v[..8].to_vec();
        pre.sort_unstable();
        assert_eq!(pre, (0..8).collect::<Vec<u64>>());
        // prefix maior que o slice nao panica e preserva os elementos.
        let mut w = vec![1u64, 2];
        weighted_pick_prefix(&mut w, 10, 7);
        let mut ws = w.clone();
        ws.sort_unstable();
        assert_eq!(ws, vec![1, 2]);
        // Slice vazio / prefix <= 1 sao no-ops.
        weighted_pick_prefix(&mut Vec::<u64>::new(), 5, 7);
        let mut unico = vec![9u64, 3];
        weighted_pick_prefix(&mut unico, 1, 7);
        assert_eq!(unico, vec![9, 3]);
    }

    #[test]
    fn weighted_pick_deterministico_por_seed_e_varia_entre_seeds() {
        let original: Vec<u64> = (0..10).collect();
        let mut a = original.clone();
        let mut b = original.clone();
        weighted_pick_prefix(&mut a, 8, 42);
        weighted_pick_prefix(&mut b, 8, 42);
        assert_eq!(a, b, "mesma seed → mesmo resultado");
        // Alguma seed em 1..64 produz primeira posicao diferente da seed 42
        // — o sorteio nao pode ser constante.
        let varia = (1..64u64).any(|s| {
            let mut c = original.clone();
            weighted_pick_prefix(&mut c, 8, s);
            c[0] != a[0]
        });
        assert!(varia, "64 seeds com o mesmo vencedor: sorteio degenerou");
    }

    #[test]
    fn weighted_pick_favorece_o_topo_do_rank() {
        // Estatistico deterministico (seeds 0..400): o rank-1 original deve
        // vencer a primeira posicao mais vezes que o ultimo do prefixo —
        // o sorteio e ponderado (r=0.7), nao uniforme.
        let original: Vec<u64> = (0..8).collect();
        let mut wins_top = 0usize;
        let mut wins_last = 0usize;
        for seed in 0..400u64 {
            let mut v = original.clone();
            weighted_pick_prefix(&mut v, 8, seed);
            if v[0] == 0 {
                wins_top += 1;
            }
            if v[0] == 7 {
                wins_last += 1;
            }
        }
        assert!(
            wins_top > wins_last * 2,
            "rank-1 deveria vencer bem mais que o rank-8: top={wins_top} last={wins_last}"
        );
        // E o rank-1 nao pode vencer sempre (senao nao ha variedade).
        assert!(wins_top < 400, "rank-1 venceu sempre: virou deterministico");
    }

    // YAML minimo representando um tema legado (vocabulario surfaces/text/accent/signal).
    // Usa r##"..."## para nao conflitar com aspas dentro de strings hex ("#aabbcc").
    const TEMA_MINIMAL: &str = r##"
name: Teste
author: CI

surfaces:
  lowest: '#111111'
  base: '#1a1a1a'
  container-low: '#222222'
  container: '#2a2a2a'
  container-high: '#333333'
  container-highest: '#3a3a3a'

dividers:
  subtle: 'rgba(255,255,255,0.08)'
  prominent: 'rgba(255,255,255,0.16)'

accent:
  primary: '#c6633d'
  primary-container: '#d87a52'
  primary-fixed-dim: '#d87a52'
  on-primary: '#111111'
  on-primary-container: '#111111'

text:
  primary: '#edeae3'
  secondary: '#a29e94'
  muted: '#85827b'
  outline: 'rgba(237,234,227,0.16)'

signal:
  ok: '#7ea977'
  warn: '#cfa560'
  error: '#c46b58'

typography:
  body: 'Inter, sans-serif'
  display: 'Fraunces, serif'
  technical: 'Inter, sans-serif'

effects:
  glow: 0.15
  surface-blur: '20px'
  surface-opacity: 0.85
"##;

    fn parse_tema(yaml: &str) -> HashMap<String, String> {
        let val: serde_yaml::Value = serde_yaml::from_str(yaml).unwrap();
        let mut vars = HashMap::new();
        yaml_to_css_vars(&val, "", &mut vars);
        bridge_legacy_to_extractor_lab(&mut vars);
        vars
    }

    // ── Bug 1: tokens basicos do design system devem estar presentes ──────────

    #[test]
    fn bridge_popula_bg_canvas_e_bg_paper() {
        let vars = parse_tema(TEMA_MINIMAL);
        assert!(vars.contains_key("--bg-canvas"), "--bg-canvas ausente apos bridge");
        assert_eq!(vars["--bg-canvas"], "#111111", "--bg-canvas deve vir de surfaces.lowest");
        assert!(vars.contains_key("--bg-paper"), "--bg-paper ausente apos bridge");
    }

    #[test]
    fn bridge_popula_escala_fg_completa() {
        let vars = parse_tema(TEMA_MINIMAL);
        for i in 1..=8 {
            let token = format!("--fg-{i}");
            assert!(vars.contains_key(token.as_str()), "{token} ausente apos bridge");
        }
        // fg-1 e fg-2 vem de text.primary
        assert_eq!(vars["--fg-1"], vars["--fg-2"], "fg-1 e fg-2 devem ser identicos");
        // fg-3 e fg-4 vem de text.secondary
        assert_eq!(vars["--fg-3"], vars["--fg-4"], "fg-3 e fg-4 devem ser identicos");
        // fg-5 e fg-6 vem de text.muted
        assert_eq!(vars["--fg-5"], vars["--fg-6"], "fg-5 e fg-6 devem ser identicos");
    }

    // ── Themes boost: schema novo (tones/glass/motion/shadows/background) ─────

    const TEMA_BOOST: &str = r##"
name: Boost
author: CI

tones:
  mint: { bg: '#1e2a24', border: '#26352d' }
  sky:
    bg: '#1d2530'
    border: '#25303e'

glass:
  tint: '23, 23, 23'
  alpha: 0.85
  blur: '20px'

shadows:
  card: '0 1px 2px rgba(0,0,0,0.18)'

radius:
  md: '10px'

motion:
  fast: '120ms'
  base: '180ms'
  med: '260ms'
  ease: 'cubic-bezier(.2,.8,.2,1)'
  ease-in: 'cubic-bezier(.5,0,1,1)'
  screen: '320ms'
  enter: '220ms'
  press: '70ms'
  stagger: '25ms'

background:
  ink: '#171717'

effects:
  halo: 0.12

typography:
  mono: 'JetBrains Mono, monospace'
"##;

    #[test]
    fn schema_boost_mapeia_secoes_novas() {
        let vars = parse_tema(TEMA_BOOST);
        assert_eq!(vars["--tone-mint-bg"], "#1e2a24");
        assert_eq!(vars["--tone-mint-border"], "#26352d");
        assert_eq!(vars["--tone-sky-bg"], "#1d2530");
        assert_eq!(vars["--glass-tint"], "23, 23, 23");
        assert_eq!(vars["--glass-alpha"], "0.85");
        assert_eq!(vars["--glass-blur"], "20px");
        assert_eq!(vars["--shadow-card"], "0 1px 2px rgba(0,0,0,0.18)");
        assert_eq!(vars["--radius-md"], "10px");
        assert_eq!(vars["--dur-fast"], "120ms");
        assert_eq!(vars["--dur-base"], "180ms");
        assert_eq!(vars["--dur-med"], "260ms");
        assert_eq!(vars["--ease-out"], "cubic-bezier(.2,.8,.2,1)");
        assert_eq!(vars["--ease-in"], "cubic-bezier(.5,0,1,1)");
        assert_eq!(vars["--dur-screen"], "320ms");
        assert_eq!(vars["--dur-enter"], "220ms");
        assert_eq!(vars["--dur-press"], "70ms");
        assert_eq!(vars["--stagger-step"], "25ms");
        assert_eq!(vars["--bg-ink"], "#171717");
        assert_eq!(vars["--halo-alpha"], "0.12");
    }

    #[test]
    fn typography_mono_e_mono_legacy_mapeiam_font_mono() {
        let vars = parse_tema(TEMA_BOOST);
        assert_eq!(vars["--font-mono"], "JetBrains Mono, monospace");
        let legado = parse_tema("typography:\n  mono-legacy: 'X Mono'\n");
        assert_eq!(legado["--font-mono"], "X Mono");
    }

    #[test]
    fn bridge_popula_line_2() {
        let vars = parse_tema(TEMA_MINIMAL);
        assert!(vars.contains_key("--line-2"), "--line-2 ausente apos bridge");
    }

    #[test]
    fn bridge_popula_signals_semanticos() {
        let vars = parse_tema(TEMA_MINIMAL);
        assert!(vars.contains_key("--green-fg"),  "--green-fg ausente");
        assert!(vars.contains_key("--green-ring"), "--green-ring ausente");
        assert!(vars.contains_key("--amber-fg"),  "--amber-fg ausente");
        assert!(vars.contains_key("--amber-ring"), "--amber-ring ausente");
        assert!(vars.contains_key("--rose-fg"),   "--rose-fg ausente");
        assert!(vars.contains_key("--rose-ring"),  "--rose-ring ausente");
    }

    #[test]
    fn bridge_green_fg_vem_de_signal_ok() {
        let vars = parse_tema(TEMA_MINIMAL);
        assert_eq!(vars.get("--green-fg"), vars.get("--sig-ok"),
            "--green-fg deve espelhar --sig-ok");
    }

    // ── Bug 2: calculadora de contraste ──────────────────────────────────────

    #[test]
    fn contraste_ratio_branco_preto_e_21() {
        // Branco sobre preto: ratio teorico 21:1
        let l_branco = relative_luminance(1.0, 1.0, 1.0);
        let l_preto  = relative_luminance(0.0, 0.0, 0.0);
        let ratio = contrast_ratio(l_branco, l_preto);
        assert!((ratio - 21.0).abs() < 0.01, "ratio branco/preto deve ser ~21, foi {ratio}");
    }

    #[test]
    fn hex_to_rgb_parseia_corretamente() {
        let (r, g, b) = hex_to_rgb("#ffffff").unwrap();
        assert!((r - 1.0).abs() < 1e-6);
        assert!((g - 1.0).abs() < 1e-6);
        assert!((b - 1.0).abs() < 1e-6);

        let (r2, g2, b2) = hex_to_rgb("#000000").unwrap();
        assert!(r2.abs() < 1e-6);
        assert!(g2.abs() < 1e-6);
        assert!(b2.abs() < 1e-6);
    }

    // ── Enforcement: ink de bg nunca invisível contra o canvas ──────────────

    fn ratio_of(a: &str, b: &str) -> f64 {
        let (r1, g1, b1) = hex_to_rgb(a).unwrap();
        let (r2, g2, b2) = hex_to_rgb(b).unwrap();
        contrast_ratio(relative_luminance(r1, g1, b1), relative_luminance(r2, g2, b2))
    }

    #[test]
    fn ink_igual_ao_canvas_e_levantado_para_3_1() {
        // Caso real: todos os temas declaram background.ink = canvas.
        let lifted = ensure_bg_ink_contrast("#111110", "#111110", 3.0)
            .expect("ink invisível deve ser corrigido");
        assert!(ratio_of(&lifted, "#111110") >= 3.0, "veio {lifted}");
    }

    #[test]
    fn ink_escuro_em_canvas_claro_desce_ou_mantem() {
        // Canvas claro: a correção anda pra BAIXO (ink mais escuro).
        let lifted = ensure_bg_ink_contrast("#eeeeee", "#fafafa", 3.0)
            .expect("ink claro sobre canvas claro deve ser corrigido");
        assert!(ratio_of(&lifted, "#fafafa") >= 3.0, "veio {lifted}");
    }

    #[test]
    fn ink_com_contraste_suficiente_passa_intocado() {
        assert!(ensure_bg_ink_contrast("#c64a10", "#111110", 3.0).is_none());
    }

    #[test]
    fn ink_corrigido_preserva_o_hue() {
        // Ink vinho escuro sobre canvas escuro: sobe luminância, mantém família.
        let lifted = ensure_bg_ink_contrast("#2a1015", "#111110", 3.0).unwrap();
        let (r, g, b) = hex_to_rgb(&lifted).unwrap();
        assert!(r > g && r > b, "família avermelhada devia sobreviver, veio {lifted}");
    }

    #[test]
    fn load_theme_nao_quebra_com_ink_nao_hex() {
        // Var não-hex passa intocada (None), sem panic.
        assert!(ensure_bg_ink_contrast("rgba(0,0,0,0.5)", "#111110", 3.0).is_none());
    }

    // ── sistema-v1: rampa fg invertida ───────────────────────────────────────
    // Os YAMLs da cmr-auto declaram fg-8 como "dividers.prominent (alias rgb,
    // sem alpha)": o hex do rgba SEM o 0.16, isto é, a cor do texto principal.
    // fg-8 == fg-1 em 4 temas (switch desligado com a cor do ligado) e fg-7
    // mais claro que fg-5 em 9. Os números abaixo são os MESMOS do
    // scripts/themes/test_validate.py (paridade com o validador).

    const TEMA_RAMPA_INVERTIDA: &str = r##"
name: Copper
author: CI
surfaces:
  lowest: "#111110"
  base: "#151513"
dividers:
  subtle: "rgba(237, 234, 227, 0.08)"
  prominent: "rgba(237, 234, 227, 0.16)"
text:
  primary: "#edeae3"
  secondary: "#a29e94"
  muted: "#85827b"
fg-2: '#e6e2db'
fg-3: '#a29e94'
fg-5: '#85827b'
fg-7: '#afaca5'
fg-8: '#edeae3'
"##;

    fn forca_vs_canvas(vars: &HashMap<String, String>, key: &str) -> f64 {
        ratio_of(&vars[key], &vars["--bg-canvas"])
    }

    #[test]
    fn fg_ramp_invertida_e_corrigida_como_no_validate_py() {
        let mut vars = parse_tema(TEMA_RAMPA_INVERTIDA);
        let fixes = enforce_fg_ramp(&mut vars);
        // fg-8 = dividers.prominent composto sobre o canvas (com o alpha).
        assert_eq!(vars["--fg-8"], "#343432");
        // fg-7 = 60% do degrau âncora (fg-6 = text.muted) + 40% do fg-8.
        assert_eq!(vars["--fg-7"], "#65635e");
        let keys: Vec<&str> = fixes.iter().map(|(k, _, _)| k.as_str()).collect();
        assert_eq!(keys, ["--fg-7", "--fg-8"]);
        let s: Vec<f64> = (5..=8).map(|i| forca_vs_canvas(&vars, &format!("--fg-{i}"))).collect();
        assert!(s.windows(2).all(|w| w[0] >= w[1]), "rampa fg-5..fg-8 deve decrescer: {s:?}");
        // O switch desligado (fg-8) deixa de ter a cor do ligado (fg-1).
        assert_ne!(vars["--fg-8"], vars["--fg-1"]);
    }

    #[test]
    fn fg_ramp_monotonica_fica_intocada() {
        let mut vars = parse_tema(
            r##"
name: Dark
surfaces:
  lowest: "#050505"
dividers:
  prominent: "rgba(255, 255, 255, 0.16)"
text:
  primary: "#F0F0F0"
  muted: "#808080"
fg-7: '#6e6e6e'
fg-8: '#404040'
"##,
        );
        assert!(enforce_fg_ramp(&mut vars).is_empty());
        assert_eq!(vars["--fg-7"], "#6e6e6e");
        assert_eq!(vars["--fg-8"], "#404040");
    }

    #[test]
    fn fg_ramp_nao_mexe_no_fg8_rgba_do_bridge() {
        // Sem fg-8 explícito o bridge põe o rgba do divider (com alpha), que já
        // é fraco: fica como está.
        let mut vars = parse_tema(TEMA_MINIMAL);
        let antes = vars["--fg-8"].clone();
        assert!(enforce_fg_ramp(&mut vars).is_empty());
        assert_eq!(vars["--fg-8"], antes);
    }

    // np-18: o card de letras consome --lyrics-bg-alpha/--lyrics-bg-brightness
    // e o knob "Lyrics glass" é regido por tema, mas nenhum YAML conseguia
    // declarar essas vars (prefixo recusado pelo parser).
    #[test]
    fn secao_lyrics_do_yaml_vira_vars_lyrics() {
        assert_eq!(yaml_key_to_css_prop("lyrics-bg-alpha").as_deref(), Some("--lyrics-bg-alpha"));
        let vars = parse_tema("name: L\nlyrics:\n  bg-alpha: 0.3\n  bg-brightness: 0.7\n");
        assert_eq!(vars.get("--lyrics-bg-alpha").map(String::as_str), Some("0.3"));
        assert_eq!(vars.get("--lyrics-bg-brightness").map(String::as_str), Some("0.7"));
    }

    #[test]
    fn contraste_pares_semanticos_sao_calculados_apos_bridge() {
        // Verifica que todos os tokens dos pares de contraste estao presentes
        // apos o bridge — garantindo que os checks nao sao silenciosamente
        // ignorados por falta de valor.
        let vars = parse_tema(TEMA_MINIMAL);
        let pares = [
            ("--fg-1",    "--bg-canvas"),
            ("--fg-1",    "--bg-paper"),
            ("--fg-3",    "--bg-canvas"),
            ("--fg-3",    "--bg-paper"),
            ("--fg-5",    "--bg-paper"),
            ("--fg-5",    "--bg-canvas"),
            ("--blue-fg", "--bg-canvas"),
            ("--blue-fg", "--bg-paper"),
            ("--fg-1",    "--blue-bg"),
            ("--green-fg","--bg-canvas"),
            ("--amber-fg","--bg-canvas"),
            ("--rose-fg", "--bg-canvas"),
        ];
        for (fg, bg) in pares {
            assert!(vars.contains_key(fg), "token {fg} ausente — par de contraste sera ignorado");
            assert!(vars.contains_key(bg), "token {bg} ausente — par de contraste sera ignorado");
        }
    }

    // A22 (31/10/2026): os sinais do Really Dark passavam contra o canvas e
    // liam abaixo do piso onde moram (card soft, faint, o próprio fundo -bg).
    // Mesmos pares e números do scripts/themes/test_validate.py.
    const TEMA_RD_SINAIS: &str = r##"
name: Really Dark
surfaces:
  lowest: "#050505"
  base: "#0c0c0c"
  container-low: "#111111"
  container: "#161616"
  container-high: "#1c1c1c"
  container-highest: "#242424"
text:
  primary: "#F0F0F0"
  secondary: "#b8b8b8"
  muted: "#808080"
green-bg: "rgba(128,144,120,0.12)"
amber-bg: "rgba(144,136,112,0.12)"
rose-bg: "rgba(139,117,117,0.12)"
signal:
  ok: "#809078"
  warn: "#908870"
  error: "#8b7575"
"##;

    fn par<'a>(checks: &'a [ContrastCheck], nome: &str) -> &'a ContrastCheck {
        checks
            .iter()
            .find(|c| c.pair == nome)
            .unwrap_or_else(|| panic!("par {nome} não calculado"))
    }

    #[test]
    fn sinais_medidos_sobre_soft_faint_e_proprio_fundo() {
        let checks = theme_contrast_checks(&parse_tema(TEMA_RD_SINAIS));
        assert!(par(&checks, "erro/canvas").pass_aa);
        assert!(!par(&checks, "erro/soft").pass_aa, "erro 4,22:1 sobre o soft");
        assert!(!par(&checks, "erro/faint").pass_aa, "erro 3,62:1 sobre o faint");
        assert!(!par(&checks, "warn/faint").pass_aa, "aviso 4,39:1 sobre o faint");
        assert!(par(&checks, "ok/faint").pass_aa, "ok 4,57:1 sobre o faint");
        // rose-bg é rgba: composto sobre o paper, 4,09:1.
        let fundo = par(&checks, "erro/fundo");
        assert!(!fundo.pass_aa);
        assert!((fundo.ratio - 4.09).abs() < 0.02, "erro/fundo = {}", fundo.ratio);
    }

    #[test]
    fn sinais_novos_do_really_dark_passam_em_todos_os_pares() {
        let yaml = TEMA_RD_SINAIS
            .replace("#809078", "#819279")
            .replace("#908870", "#958d74")
            .replace("#8b7575", "#9d8787");
        let checks = theme_contrast_checks(&parse_tema(&yaml));
        let reprovados: Vec<_> = checks.iter().filter(|c| !c.pass_aa).map(|c| c.pair.clone()).collect();
        assert!(reprovados.is_empty(), "reprovados: {reprovados:?}");
    }

    // ── Testes de stations ────────────────────────────────────────────────────

    #[test]
    fn stations_dir_vazio_retorna_lista_vazia() {
        let tmp = tempfile::tempdir().unwrap();
        let stations = read_all_stations(tmp.path());
        assert!(stations.is_empty(), "dir vazio deve retornar lista vazia");
    }

    #[test]
    fn stations_dir_com_dois_jsons_retorna_dois_registros() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("stations");
        std::fs::create_dir_all(&dir).unwrap();

        let s1 = Station {
            id: "alpha".to_string(),
            name: "Alpha".to_string(),
            icon: "lucide:radio".to_string(),
            tone: "tone-lavender".to_string(),
            desc: "teste alpha".to_string(),
            kind: StationKind::Seed,
            seed_track_ids: vec![1, 2, 3],
            query: None,
            stats: StationStats { played: 10, ..Default::default() },
        };
        let s2 = Station {
            id: "beta".to_string(),
            name: "Beta".to_string(),
            icon: "lucide:radio".to_string(),
            tone: "tone-mint".to_string(),
            desc: "teste beta".to_string(),
            kind: StationKind::Mood,
            seed_track_ids: Vec::new(),
            query: Some("ambient cold".to_string()),
            stats: StationStats { played: 5, ..Default::default() },
        };

        let json1 = serde_json::to_string_pretty(&s1).unwrap();
        let json2 = serde_json::to_string_pretty(&s2).unwrap();
        std::fs::write(dir.join("alpha.json"), &json1).unwrap();
        std::fs::write(dir.join("beta.json"), &json2).unwrap();

        let stations = read_all_stations(tmp.path());
        assert_eq!(stations.len(), 2, "devem retornar 2 stations");
    }

    #[test]
    fn stations_retornam_ordenadas_por_played_desc() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("stations");
        std::fs::create_dir_all(&dir).unwrap();

        for (id, played) in [("low", 2u32), ("high", 99u32), ("mid", 50u32)] {
            let s = Station {
                id: id.to_string(),
                name: id.to_string(),
                icon: "lucide:radio".to_string(),
                tone: "tone-lavender".to_string(),
                desc: "".to_string(),
                kind: StationKind::Seed,
                seed_track_ids: vec![],
                query: None,
                stats: StationStats { played, ..Default::default() },
            };
            let json = serde_json::to_string_pretty(&s).unwrap();
            std::fs::write(dir.join(format!("{id}.json")), &json).unwrap();
        }

        let stations = read_all_stations(tmp.path());
        assert_eq!(stations[0].id, "high");
        assert_eq!(stations[1].id, "mid");
        assert_eq!(stations[2].id, "low");
    }

    // ── Bug: teardown do watcher de tema (swap do handle) ─────────────────────
    // Cobre a mecanica que `ThemeWatchHandle::stop` usa ao trocar de tema:
    // sinalizar shutdown + fechar o canal encerra a thread de debounce. Sem
    // isso, trocar N vezes de tema deixava N threads/watchers vivos.

    #[test]
    fn theme_debounce_loop_encerra_ao_fechar_canal() {
        // Thread ociosa em `recv()`; o teardown (shutdown + drop do tx) precisa
        // encerra-la sem emitir. Determinístico, sem depender de timing.
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let shutdown = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_thread = calls.clone();
        let shutdown_thread = shutdown.clone();
        let handle = std::thread::spawn(move || {
            theme_debounce_loop(
                rx,
                &shutdown_thread,
                std::time::Duration::from_millis(500),
                || {
                    calls_thread.fetch_add(1, Ordering::Relaxed);
                },
            );
        });

        shutdown.store(true, Ordering::Relaxed);
        drop(tx);
        handle.join().unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 0, "teardown nao deve emitir");
    }

    // config-v3: voltar ao Default no Settings não tinha como derrubar o
    // watcher — só um watch_theme NOVO derrubava o anterior. stop_current é
    // o que o comando unwatch_theme chama.
    #[test]
    fn stop_current_derruba_o_watcher_ativo_e_esvazia_o_estado() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_thread = shutdown.clone();
        let thread = std::thread::spawn(move || {
            theme_debounce_loop(rx, &shutdown_thread, std::time::Duration::from_millis(5), || {});
        });
        let state = ThemeWatchState(Mutex::new(Some(ThemeWatchHandle {
            watcher: None,
            shutdown: shutdown.clone(),
            thread: Some(thread),
        })));
        // Sem watcher real, o canal fecha pelo tx do teste (no app, dropar o
        // watcher faz isso dentro do stop()).
        drop(tx);
        state.stop_current();
        assert!(state.0.lock().unwrap().is_none(), "estado deve ficar vazio");
        assert!(shutdown.load(Ordering::Relaxed), "shutdown sinalizado");
        // Sem watcher ativo é no-op, sem panic.
        state.stop_current();
    }

    #[test]
    fn theme_debounce_loop_emite_uma_vez_por_rajada() {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let shutdown = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_thread = calls.clone();
        let shutdown_thread = shutdown.clone();
        let handle = std::thread::spawn(move || {
            theme_debounce_loop(
                rx,
                &shutdown_thread,
                std::time::Duration::from_millis(15),
                || {
                    calls_thread.fetch_add(1, Ordering::Relaxed);
                },
            );
        });

        // Rajada de 3 eventos deve colapsar em UMA emissao apos a janela.
        tx.send(()).unwrap();
        tx.send(()).unwrap();
        tx.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(120));
        assert_eq!(calls.load(Ordering::Relaxed), 1, "rajada deve emitir 1x");

        // Teardown limpo: nao deve haver emissao adicional.
        shutdown.store(true, Ordering::Relaxed);
        drop(tx);
        handle.join().unwrap();
        assert_eq!(calls.load(Ordering::Relaxed), 1, "teardown nao deve reemitir");
    }

    // ── Familiaridade + mistura 2:1 no autoplay (v0.2.92) ───────────────

    fn mix_track(id: u64, artist: &str) -> Track {
        Track {
            id,
            path: PathBuf::new(),
            filename: String::new(),
            title: format!("t{id}"),
            track_number: None,
            disc_number: 1,
            duration_ms: 0,
            album_title: None,
            album_year: None,
            album_cover_path: None,
            artist_name: Some(artist.to_string()),
            genre_name: None,
            tags: Vec::new(),
            sample_rate: 44_100,
            bit_depth: 16,
            channels: 2,
            rg_track_gain: None,
            rg_album_gain: None,
            rg_track_peak: None,
            rg_album_peak: None,
            lufs_integrated: None,
            quality_class: None,
            quality_cutoff_hz: None,
            embedding_status: library_indexer::EmbeddingStatus::Done,
            play_count: 0,
            last_played: None,
            liked_at: None,
            lrc_path: None,
            indexed_at: None,
        }
    }

    /// `ended` fins + `served` pulos do autoplay por faixa.
    fn mix_fam(rows: &[(u64, u32, u32)]) -> familiarity::FamiliarityIndex {
        let mut evs = Vec::new();
        for &(id, ended, served) in rows {
            for _ in 0..ended {
                evs.push(serde_json::json!({"event_type": "track_ended", "track_id": id, "origin": "manual"}));
            }
            for _ in 0..served {
                evs.push(serde_json::json!({"event_type": "track_skipped", "track_id": id,
                    "origin": "autoplay", "end_position_ms": 1500, "duration_ms": 200_000,
                    "listen_pct": 0.0075, "device_id": "cmr-auto"}));
            }
        }
        familiarity::FamiliarityIndex::from_payloads(evs.iter())
    }

    fn ids(v: &[Track]) -> Vec<u64> {
        v.iter().map(|t| t.id).collect()
    }

    #[test]
    fn autoplay_pick_segue_a_regra_da_mistura_e_serializa_junto_da_track() {
        let f = |ended| familiarity::TrackFamiliarity { ended, ..Default::default() };
        assert_eq!(autoplay_pick(f(7), false), AutoplayPick { kind: "known", ended: 7, liked: false });
        assert_eq!(autoplay_pick(f(0), true).kind, "known");
        assert_eq!(autoplay_pick(f(1), false).kind, "discovery");

        let v = serde_json::to_value(AutoplayTrack {
            track: mix_track(42, "a"),
            autoplay_pick: Some(autoplay_pick(f(2), false)),
            autoplay_reason: None,
        })
        .unwrap();
        assert_eq!(v["id"], "42");
        assert_eq!(v["autoplay_pick"]["kind"], "discovery");
        assert_eq!(v["autoplay_pick"]["ended"], 2);
        let sem = serde_json::to_value(AutoplayTrack { track: mix_track(1, "a"), autoplay_pick: None, autoplay_reason: None }).unwrap();
        assert!(sem.get("autoplay_pick").is_none());
    }

    #[test]
    fn escuta_viva_e_qualidade_do_album_saem_do_indice_e_nao_do_fossil() {
        use library_indexer::spectral::QualityClass;
        let big = u64::MAX - 4;
        let evs = [
            serde_json::json!({"event_type": "track_ended", "track_id": big, "origin": "album_seq", "timestamp": 100}),
            serde_json::json!({"event_type": "track_ended", "track_id": big, "origin": "manual", "timestamp": 400}),
            serde_json::json!({"event_type": "track_skipped", "track_id": 2, "origin": "manual", "timestamp": 500}),
        ];
        let fam = familiarity::FamiliarityIndex::from_payloads(evs.iter());
        let mut a = mix_track(big, "x");
        a.play_count = 99; // fóssil: não pode aparecer
        a.quality_class = Some(QualityClass::SemCorte);
        let mut b = mix_track(2, "x");
        b.quality_class = Some(QualityClass::Lossy);
        b.quality_cutoff_hz = Some(16_100);
        let mut c = mix_track(3, "x");
        c.quality_class = Some(QualityClass::ProvavelLossy);
        c.quality_cutoff_hz = Some(19_800);
        let d = mix_track(4, "x");
        let st = listen_stats_of(&[a, b, c, d], Some(&fam));
        assert!(st.familiarity_ready);
        assert_eq!((st.tracks, st.listened_tracks, st.full_listens, st.plays), (4, 1, 2, 3));
        assert_eq!((st.last_played_at, st.last_ended_at), (Some(500), Some(400)));
        assert_eq!(
            st.quality,
            QualitySummary {
                sem_corte: 1,
                provavel_lossy: 1,
                lossy: 1,
                hires_de_cd: 0,
                unmeasured: 1,
                lowest_cutoff_hz: Some(16_100),
            }
        );
        assert_eq!(st.per_track[0].track_id, big.to_string());
        assert_eq!(st.per_track[0].full_listens, 2);
        assert_eq!(st.per_track[1].plays, 1);
        // Sem índice: escuta zerada e sinalizada, qualidade vale.
        let sem = listen_stats_of(&[mix_track(1, "x")], None);
        assert!(!sem.familiarity_ready);
        assert_eq!((sem.plays, sem.quality.unmeasured), (0, 1));
    }

    #[test]
    fn motivo_do_radio_diz_grupo_fins_pool_e_semente() {
        let f = |ended| familiarity::TrackFamiliarity { ended, ..Default::default() };
        let big = u64::MAX - 2;
        let r = autoplay_reason(AutoplayLayer::Mix, Some(f(9)), Some(false), Some("seed"), big);
        assert_eq!(
            r,
            AutoplayReason {
                kind: "known",
                ended: Some(9),
                liked: Some(false),
                pool: Some("seed"),
                seed_id: big.to_string(),
            }
        );
        assert_eq!(autoplay_reason(AutoplayLayer::Mix, Some(f(0)), Some(true), None, 1).kind, "known");
        assert_eq!(autoplay_reason(AutoplayLayer::Mix, Some(f(1)), None, Some("taste"), 1).kind, "discovery");
        // Sem índice de familiaridade a camada 1 só sabe que é parecida.
        let sem = autoplay_reason(AutoplayLayer::Mix, None, Some(false), Some("both"), 1);
        assert_eq!((sem.kind, sem.ended, sem.pool), ("similar", None, Some("both")));
        // Camadas 2 e 3 não têm pool e não consultaram like.
        let c2 = autoplay_reason(AutoplayLayer::Similar, Some(f(4)), None, Some("seed"), 1);
        assert_eq!((c2.kind, c2.ended, c2.liked, c2.pool), ("similar", Some(4), None, None));
        assert_eq!(autoplay_reason(AutoplayLayer::Shuffle, Some(f(4)), None, None, 1).kind, "shuffle");

        let seed: std::collections::HashSet<u64> = [1, 2].into_iter().collect();
        let taste: std::collections::HashSet<u64> = [2, 3].into_iter().collect();
        assert_eq!(pool_of(1, &seed, &taste), Some("seed"));
        assert_eq!(pool_of(2, &seed, &taste), Some("both"));
        assert_eq!(pool_of(3, &seed, &taste), Some("taste"));
        assert_eq!(pool_of(4, &seed, &taste), None);

        let v = serde_json::to_value(AutoplayTrack {
            track: mix_track(42, "a"),
            autoplay_pick: None,
            autoplay_reason: Some(autoplay_reason(AutoplayLayer::Shuffle, None, None, None, big)),
        })
        .unwrap();
        assert_eq!(v["autoplay_reason"]["kind"], "shuffle");
        assert_eq!(v["autoplay_reason"]["seed_id"], big.to_string());
        assert!(v["autoplay_reason"]["ended"].is_null());
        assert!(v.get("autoplay_pick").is_none(), "o chip segue sem pick nas camadas 2/3");
    }

    #[test]
    fn autoplay_mix_intercala_conhecida_conhecida_descoberta() {
        // Conhecidas: 1, 3, 5 (3+ fins), 6 (curtida). Descoberta: 2, 4.
        let fam = mix_fam(&[(1, 3, 0), (3, 4, 0), (5, 9, 0)]);
        let scored: Vec<(f64, Track)> = (1..=6u64)
            .map(|i| (1.0 - i as f64 / 10.0, mix_track(i, &format!("a{i}"))))
            .collect();
        let liked: std::collections::HashSet<u64> = [6].into_iter().collect();
        // lim pequeno (prefix minimo 8 cobre tudo, sorteio embaralha cada
        // grupo): o que se trava e o PADRAO de grupos por slot.
        let out = autoplay_mix(scored.clone(), Some(&liked), Some(&fam), &RadioGate::default(), 0, 6, 7);
        let grupo = |id: u64| if [1, 3, 5, 6].contains(&id) { 'K' } else { 'D' };
        let padrao: String = ids(&out).into_iter().map(grupo).collect();
        assert_eq!(padrao, "KKDKKD");
        // Slot 2 (re-fetch pós-pulo no terceiro da rodada) serve descoberta.
        let um = autoplay_mix(scored, Some(&liked), Some(&fam), &RadioGate::default(), 2, 1, 7);
        assert_eq!(grupo(um[0].id), 'D');
    }

    #[test]
    fn autoplay_mix_tira_nunca_termina_e_lixo_mas_nao_curtida() {
        // 2: servida 3x, nunca terminou -> sai. 4: idem mas curtida -> fica.
        // 7: artista-URL -> sai. 3: servida 2x so -> fica.
        let fam = mix_fam(&[(2, 0, 3), (4, 0, 5), (3, 0, 2)]);
        let mut scored: Vec<(f64, Track)> = [2u64, 3, 4]
            .into_iter()
            .map(|i| (0.5, mix_track(i, &format!("a{i}"))))
            .collect();
        scored.push((0.4, mix_track(7, "www.ftpdjemilio.com")));
        let liked: std::collections::HashSet<u64> = [4].into_iter().collect();
        let mut out = ids(&autoplay_mix(scored.clone(), Some(&liked), Some(&fam), &RadioGate::default(), 0, 10, 1));
        out.sort_unstable();
        assert_eq!(out, vec![3, 4]);
        // Sem likes conhecidos (batch de enrichments falhou): nao filtra
        // nunca-termina — nunca arriscar tirar faixa curtida.
        let mut sem_like = ids(&autoplay_mix(scored, None, Some(&fam), &RadioGate::default(), 0, 10, 1));
        sem_like.sort_unstable();
        assert_eq!(sem_like, vec![2, 3, 4]);
    }

    #[test]
    fn autoplay_mix_respeita_recusa_e_devolucao_do_ceo() {
        // 2: nunca-termina (3 pulos cedo) mas DEVOLVIDA com 3 perdoados -> fica.
        // 3: recusada "nunca no rádio" -> sai. 5: fora só da station "chuva"
        // -> fica no autoplay.
        let fam = mix_fam(&[(2, 0, 3)]);
        let scored: Vec<(f64, Track)> = [2u64, 3, 5]
            .into_iter()
            .map(|i| (0.5, mix_track(i, &format!("a{i}"))))
            .collect();
        let mut states = HashMap::new();
        states.insert(2, radio_refusal::give_back(&RadioState::default(), &radio_refusal::Return::All, 3, 10));
        states.insert(3, radio_refusal::refuse(&RadioState::default(), &radio_refusal::Refusal::Never, 10));
        states.insert(
            5,
            radio_refusal::refuse(&RadioState::default(), &radio_refusal::Refusal::Station("chuva".into()), 10),
        );
        let gate = RadioGate::new(states.clone(), None);
        let mut out = ids(&autoplay_mix(scored.clone(), Some(&Default::default()), Some(&fam), &gate, 0, 10, 1));
        out.sort_unstable();
        assert_eq!(out, vec![2, 5]);
        // Sem a devolução, a 2 sai como antes.
        let mut sem = ids(&autoplay_mix(scored, Some(&Default::default()), Some(&fam), &RadioGate::default(), 0, 10, 1));
        sem.sort_unstable();
        assert_eq!(sem, vec![3, 5]);
    }

    #[test]
    fn fora_do_radio_lista_o_motor_e_as_recusas_com_os_numeros() {
        let big = u64::MAX - 9;
        // big: 4 pulos cedo, 0 fins -> o motor tirou. 2: idem mas curtida ->
        // fica fora da lista. 3: 3 pulos, devolvida com 3 perdoados -> não
        // está fora. 4: recusada "nunca no rádio" sem pulo nenhum.
        let fam = mix_fam(&[(big, 0, 4), (2, 0, 5), (3, 0, 3)]);
        let mut states = HashMap::new();
        states.insert(3, radio_refusal::give_back(&RadioState::default(), &radio_refusal::Return::All, 3, 50));
        states.insert(4, radio_refusal::refuse(&RadioState::default(), &radio_refusal::Refusal::Never, 70));
        let gate = RadioGate::new(states, None);
        let liked: std::collections::HashSet<u64> = [2].into_iter().collect();
        let rows = radio_excluded_rows(Some(&fam), &gate, &liked);
        let got: Vec<u64> = rows.iter().map(|(id, _)| *id).collect();
        assert_eq!(got, vec![4, big], "recusa do CEO primeiro, depois o motor");
        let (_, motor) = &rows[1];
        assert!(motor.never_ends);
        assert_eq!((motor.motor_attempts, motor.early_skips, motor.early_skips_total, motor.ended), (4, 4, 4, 0));
        let (_, recusa) = &rows[0];
        assert!(!recusa.never_ends);
        assert_eq!(recusa.never_at, Some(70));
        // Sem índice: só as recusas, nunca "o motor tirou".
        let sem = radio_excluded_rows(None, &gate, &liked);
        assert_eq!(sem.iter().map(|(id, _)| *id).collect::<Vec<_>>(), vec![4]);
    }

    #[test]
    fn escopos_de_recusa_e_devolucao_do_ipc() {
        assert_eq!(parse_refusal("never", None), Ok(radio_refusal::Refusal::Never));
        assert_eq!(
            parse_refusal("station", Some("chuva".into())),
            Ok(radio_refusal::Refusal::Station("chuva".into()))
        );
        assert!(parse_refusal("station", None).is_err());
        assert!(parse_refusal("sempre", None).is_err());
        assert_eq!(parse_return(None, None), Ok(radio_refusal::Return::All));
        assert_eq!(parse_return(Some("motor"), None), Ok(radio_refusal::Return::Motor));
        assert_eq!(
            parse_return(Some("station"), Some("x".into())),
            Ok(radio_refusal::Return::Station("x".into()))
        );
        assert!(parse_return(Some("station"), Some(String::new())).is_err());
    }

    #[test]
    fn autoplay_mix_mantem_cap_por_artista_e_degrada_sem_indice() {
        let scored: Vec<(f64, Track)> = (1..=5u64)
            .map(|i| (1.0 - i as f64 / 10.0, mix_track(i, "Mesmo")))
            .collect();
        let fam = mix_fam(&[]);
        assert_eq!(autoplay_mix(scored.clone(), Some(&Default::default()), Some(&fam), &RadioGate::default(), 0, 10, 3).len(), 2);
        // Sem indice: comportamento anterior (cap + sorteio, sem mistura).
        assert_eq!(autoplay_mix(scored, None, None, &RadioGate::default(), 0, 10, 3).len(), 2);
    }

    #[test]
    fn autoplay_mix_nao_tira_faixa_pulada_perto_do_fim() {
        // 3 pulos aos 95% (servida pelo motor, nunca chegou ao track_ended):
        // nao e rejeicao, fica nas candidatas.
        let evs: Vec<serde_json::Value> = (0..3)
            .map(|_| serde_json::json!({"event_type": "track_skipped", "track_id": 8,
                "origin": "autoplay", "end_position_ms": 190_000, "duration_ms": 200_000,
                "listen_pct": 0.95, "device_id": "cmr-auto"}))
            .collect();
        let fam = familiarity::FamiliarityIndex::from_payloads(evs.iter());
        let scored = vec![(0.9, mix_track(8, "a8"))];
        let out = autoplay_mix(scored, Some(&Default::default()), Some(&fam), &RadioGate::default(), 0, 5, 1);
        assert_eq!(ids(&out), vec![8]);
    }

    #[test]
    fn camada_2_tira_lixo_e_nunca_termina_e_corta_no_limite() {
        let tracks = vec![
            mix_track(1, "www.ftpdjemilio.com"),
            mix_track(2, "a2"),
            mix_track(3, "a3"),
            mix_track(4, "a4"),
            mix_track(5, "a5"),
        ];
        let never: std::collections::HashSet<u64> = [3].into_iter().collect();
        assert_eq!(ids(&filter_fallback_candidates(tracks.clone(), &never, 2)), vec![2, 4]);
        assert_eq!(ids(&filter_fallback_candidates(tracks, &never, 10)), vec![2, 4, 5]);
    }

    #[test]
    fn camada_3_respeita_exclude_mas_nunca_fica_vazia() {
        let tracks: Vec<Track> = (1..=4u64).map(|i| mix_track(i, &format!("a{i}"))).collect();
        assert_eq!(ids(&shuffle_excluding(tracks.clone(), &[1, 3], 5)), vec![2, 4]);
        assert_eq!(ids(&shuffle_excluding(tracks.clone(), &[1, 3], 1)), vec![2]);
        // Exclude cobre tudo: shuffle cru, o radio segue tocando.
        assert_eq!(ids(&shuffle_excluding(tracks, &[1, 2, 3, 4], 2)), vec![1, 2]);
    }

    #[test]
    fn station_seed_cai_para_a_proxima_camada_quando_o_filtro_zera() {
        // Camada 1 so tem faixa que nunca termina (filtrada -> vazio),
        // camada 2 tem candidata: vale a 2.
        let mut chamadas = Vec::new();
        let out = first_nonempty_layer([1u8, 2, 3], |l| {
            chamadas.push(l);
            if l == 1 { Vec::<u64>::new() } else { vec![u64::from(l) * 10] }
        });
        assert_eq!(out, vec![20]);
        assert_eq!(chamadas, vec![1, 2], "para na primeira camada com candidata");
        assert!(first_nonempty_layer([1u8, 2], |_| Vec::<u64>::new()).is_empty());
    }
}
