/* ============================================================
   views/Stations.tsx — Smart radio stations, hi-fi.

   Destaque (a station mais tocada: lib_list_stations ordena por played
   desc) com título, CTA e o retrato da station: as capas das faixas-
   semente em leque (seed) ou as palavras do clima (mood). O destaque
   sai da grade logo abaixo, que lista as demais. A station no ar é a da
   rodada atual (radioSession) enquanto a fila do player for de station;
   ela leva o acento, e a que está abrindo diz "abrindo…".
   ============================================================ */

import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { EmptyState } from "../components/EmptyState";
import { peek, settle } from "../lib/loaded";
import { createEnterWindow } from "../lib/motion";
import { Icon, ICONS } from "../components/Icon";
import {
  libListStations,
  libPlayStation,
  libCreateStation,
  libDeleteStation,
  libMoodVocabulary,
  libGetTracksByIds,
  coverUrl,
  Station,
  Track,
} from "../tauri";
import { player, setQueue } from "../store/player";
import { playTrack } from "../components/PlayerBar";
import { startRadioSession, registerSeen, currentSession } from "../store/radioSession";
import { plural, relTime } from "../lib/format";
import { failNotice } from "../lib/failNotice";
import { activityLabel, moodLabel, queryWordLabel } from "../lib/moodLabels";
import { RadioExcluded } from "../components/RadioExcluded";

// Lote inicial reduzido (Fase 2 do session-awareness): a station vira fila
// incremental — o topup (PlayerBar.tsx topUpStation) busca mais conforme a
// audição avança, com o sinal de sessão (seenIds/skippedIds) já ativo desde
// o 2º lote. 40 tracks de uma vez congelava a recomendação no momento do
// clique; 8 é o mesmo espelho de UX que o modo radio/shuffle já tem hoje
// via prefetchRadio.
const STATION_INITIAL_BATCH = 8;

/** O "Carregando" só aparece se a lista demorar mais que isto: na volta à
    tela a leitura costuma responder antes e o texto piscava por um quadro. */
const LOADING_DELAY_MS = 250;

// ── Tipo de tone ─────────────────────────────────────────────────
type Tone =
  | "tone-lavender"
  | "tone-mint"
  | "tone-peach"
  | "tone-sky"
  | "tone-rose"
  | "tone-butter"
  | "tone-paper"
  | "tone-bone";

// ── Texto que repete o nome não aparece de novo ──────────────────
// "chill · romance" e "chill romance" são a mesma coisa para quem lê:
// compara as palavras (sem acento, caixa ou pontuação). Repete = todas as
// palavras do texto já estão no nome.
function words(s: string | null | undefined): string[] {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function repeatsName(
  text: string | null | undefined,
  ...names: (string | null | undefined)[]
): boolean {
  const t = words(text);
  if (t.length === 0) return true;
  const known = new Set(names.flatMap(words));
  return t.every((w) => known.has(w));
}

/** Palavras do clima de uma mood station, na ordem da query, sem repetir. */
export function moodWords(query: string | null | undefined): string[] {
  return Array.from(new Set((query ?? "").split(/\s+/).filter(Boolean)));
}

// ── Apagar station: 1o clique arma, 2o confirma ──────────────────
// Exclusao e destrutiva e o card inteiro dispara play: desarma sozinho em
// 4s pra nao ficar uma bomba engatilhada esperando um clique distraido.
//
// O estado guarda o ID da station, nao um booleano: o <For> do grid nao e
// keyed, entao a MESMA instancia do card recebe outra station quando a lista
// muda (o refetch pos-delete faz exatamente isso). Com booleano, o card
// ficava armado e o clique seguinte apagava a station ERRADA.
function DeleteStationButton(props: {
  station: Station;
  onDelete?: (id: string) => void;
  class?: string;
}) {
  const [armedId, setArmedId] = createSignal<string | null>(null);
  const armed = () => armedId() === props.station.id;
  let disarmTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(disarmTimer));

  function handleDeleteClick(e: MouseEvent) {
    e.stopPropagation();
    clearTimeout(disarmTimer);
    if (!armed()) {
      setArmedId(props.station.id);
      disarmTimer = setTimeout(() => setArmedId(null), 4000);
      return;
    }
    setArmedId(null);
    props.onDelete?.(props.station.id);
  }

  return (
    <button
      type="button"
      class={`st-card__delete${props.class ? ` ${props.class}` : ""}${armed() ? " is-armed" : ""}`}
      title={armed() ? "Clique de novo para apagar" : "Apagar station"}
      aria-label={armed() ? `Confirmar exclusão de ${props.station.name}` : `Apagar ${props.station.name}`}
      onClick={handleDeleteClick}
    >
      <Show
        when={armed()}
        fallback={
          /* @ts-ignore */
          <iconify-icon icon="lucide:trash-2" noobserver />
        }
      >
        Apagar?
      </Show>
    </button>
  );
}

// ── Leque das capas das faixas-semente ───────────────────────────
// Até 5 capas, a do centro maior e por cima; as de fora menores e giradas.
// Exportado para testes.
const FAN_MAX = 5;

export function SeedMosaic(props: { station: Station }) {
  const ids = () => props.station.seed_track_ids.slice(0, FAN_MAX);
  // Uma chamada por destaque. A ordem é a das sementes, não a do backend.
  const [tracks] = createResource(
    () => ids().join(","),
    async (key): Promise<Track[]> => {
      if (!key) return [];
      const want = key.split(",");
      const got = (await libGetTracksByIds(want)) ?? [];
      const byId = new Map(got.map((t) => [String(t.id), t]));
      return want.map((id) => byId.get(id)).filter((t): t is Track => !!t);
    },
  );
  // Enquanto carrega, as vagas já ocupam o lugar (sem salto de layout).
  const slots = (): (Track | null)[] =>
    tracks.loading ? ids().map(() => null) : (tracks() ?? []);
  const total = () => props.station.seed_track_ids.length;

  function slotStyle(i: number, n: number) {
    const c = (n - 1) / 2;
    const d = Math.abs(i - c);
    return {
      "--fan-size": `${Math.round(64 - d * 10)}px`,
      "--fan-rot": `${((i - c) * 5).toFixed(1)}deg`,
      "--fan-z": String(10 - Math.round(d * 2)),
    };
  }

  const caption = () => {
    const shown = slots().length;
    if (total() > shown) return `nasce de ${total()} faixas; aqui, ${shown} delas`;
    return shown === 1 ? "nasce desta faixa" : `nasce destas ${shown} faixas`;
  };

  return (
    <Show
      when={slots().length > 0}
      fallback={
        <div class={`st-fan__solo ${props.station.tone}`} aria-hidden="true">
          {/* @ts-ignore */}
          <iconify-icon icon={props.station.icon || "lucide:radio"} noobserver />
        </div>
      }
    >
      <ul class="st-fan" aria-label="Faixas-semente">
        <For each={slots()}>
          {(t, i) => {
            const label = () => (t ? [t.title, t.artist_name].filter(Boolean).join(" — ") : "");
            const src = () => (t ? coverUrl(t.album_cover_path) : null);
            return (
              <li
                class={`st-fan__item${src() ? "" : ` ${props.station.tone}`}`}
                style={slotStyle(i(), slots().length)}
                title={label() || undefined}
              >
                <Show
                  when={src()}
                  fallback={
                    <span
                      class="st-fan__ph"
                      role={label() ? "img" : undefined}
                      aria-label={label() || undefined}
                    >
                      {/* @ts-ignore */}
                      <iconify-icon icon={ICONS.tracks} noobserver />
                    </span>
                  }
                >
                  {(u) => (
                    <img
                      src={u()}
                      alt={label()}
                      loading="lazy"
                      decoding="async"
                      onLoad={(e) => e.currentTarget.setAttribute("data-loaded", "")}
                    />
                  )}
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <p class="st-feature__caption">{caption()}</p>
    </Show>
  );
}

// ── Palavras do clima (mood station) ─────────────────────────────
export function MoodWords(props: { station: Station }) {
  const list = () => moodWords(props.station.query || props.station.desc);
  return (
    <Show when={list().length > 0}>
      <ul class="st-feature__words" aria-label="Clima">
        <For each={list()}>{(w) => <li class="st-feature__word">{queryWordLabel(w)}</li>}</For>
      </ul>
      <p class="st-feature__caption">nasce destas palavras</p>
    </Show>
  );
}

// ── Feature card — primeira station (mais tocada) ────────────────
function FeatureCard(props: {
  station: Station;
  onResume: (id: string) => void;
  onDelete?: (id: string) => void;
  /** Esta station está no ar (rodada atual do player). */
  active?: boolean;
  /** O clique em tocar ainda espera o lote. */
  busy?: boolean;
}) {
  // A dica some quando só repete o nome (ou o clima, que já aparece ao lado).
  const hint = () => {
    const d = props.station.desc;
    return repeatsName(d, props.station.name, props.station.query) ? null : d;
  };
  return (
    <section class="st-feature" classList={{ "is-active": !!props.active }}>
      {/* Fora da grade, o destaque é o único lugar de apagar esta station. */}
      <DeleteStationButton
        station={props.station}
        onDelete={props.onDelete}
        class="st-feature__delete"
      />
      <div>
        <Show
          when={props.active}
          fallback={
            <Show when={props.station.stats.played > 0}>
              <div class="st-feature__eyebrow">Mais tocada</div>
            </Show>
          }
        >
          <div class="st-feature__eyebrow">
            <span class="dot" classList={{ "dot--idle": !player.isPlaying }} />
            {player.isPlaying ? "Tocando agora" : "Pausada"}
          </div>
        </Show>
        <h2 class="st-feature__title">{props.station.name}</h2>
        <Show when={hint()}>
          <p class="st-feature__hint">{hint()}</p>
        </Show>
        <button
          class="st-feature__cta"
          type="button"
          aria-busy={props.busy ? "true" : undefined}
          disabled={props.busy}
          onClick={() => props.onResume(props.station.id)}
        >
          {/* @ts-ignore */}
          <iconify-icon icon="lucide:play" noobserver />
          {props.busy ? "Abrindo…" : props.active ? "Recomeçar station" : "Tocar station"}
        </button>
      </div>
      <div class="st-feature__visual">
        <Show
          when={props.station.kind === "mood"}
          fallback={<SeedMosaic station={props.station} />}
        >
          <MoodWords station={props.station} />
        </Show>
      </div>
    </section>
  );
}

// ── Station card individual ──────────────────────────────────────
// Exportado para testes (regressao de reatividade de seedLine).
export function StationCard(props: {
  station: Station;
  onResume: (id: string) => void;
  onDelete?: (id: string) => void;
  active?: boolean;
  busy?: boolean;
}) {
  // Sem destructuring de props (quebra reatividade no Solid): station pode
  // trocar sob a mesma row.
  const seedLine = () => {
    if (props.station.kind !== "seed") return null;
    const n = props.station.seed_track_ids.length;
    return plural(n, "faixa-semente", "faixas-semente");
  };
  // A descrição só aparece quando diz algo além do nome.
  const desc = () =>
    repeatsName(props.station.desc, props.station.name) ? null : props.station.desc;

  // Tocar é um <button> próprio (o nome da station), irmão do de apagar: o
  // card como role=button deixava o apagar aninhado, e filhos de role=button
  // são apresentacionais (o Orca não anunciava o apagar). O ::after do botão
  // estende a área de clique ao card inteiro (extractor-lab.css).
  return (
    <div class="st-card" classList={{ "is-active": !!props.active, "is-busy": !!props.busy }}>
      <DeleteStationButton station={props.station} onDelete={props.onDelete} />
      <div class="st-card__top">
        <div class={`st-card__cover ${props.station.tone}`}>
          {/* @ts-ignore */}
          <iconify-icon icon={props.station.icon} noobserver />
        </div>
        <div class="st-card__head">
          <button
            type="button"
            class="st-card__name st-card__play"
            aria-label={`Tocar station ${props.station.name}`}
            aria-busy={props.busy ? "true" : undefined}
            title={props.station.name}
            onClick={() => props.onResume(props.station.id)}
          >
            <span class="st-card__name-text">{props.station.name}</span>
          </button>
          <Show
            when={props.busy || props.active}
            fallback={
              <Show when={seedLine()}>
                <span class="st-card__seed-line">{seedLine()}</span>
              </Show>
            }
          >
            <span class="st-card__now">{props.busy ? "abrindo…" : player.isPlaying ? "tocando" : "pausada"}</span>
          </Show>
        </div>
      </div>
      <Show when={desc()}>
        <p class="st-card__desc">{desc()}</p>
      </Show>
      <div class="st-card__stats">
        <span>{plural(props.station.stats.played, "reprodução", "reproduções")}</span>
        {/* match_avg é declarado mas nunca escrito pelo backend: sem slot
            vazio enquanto não houver valor. */}
        <Show when={props.station.stats.match_avg != null}>
          <span>{`${Math.round(props.station.stats.match_avg! * 100)}% de semelhança`}</span>
        </Show>
        <span>
          {props.station.stats.last_played_at
            ? `tocou ${relTime(props.station.stats.last_played_at)}`
            : "nunca tocou"}
        </span>
      </div>
    </div>
  );
}

// ── Painel de criacao de mood station ─────────────────────────────
// Chips multi-select de mood/activity (vocabulario buscado no mount via
// lib_mood_vocabulary — o MESMO vocabulario que MoodFilters::parse aceita,
// entao o round-trip nunca produz 0 resultados por divergencia PT/EN),
// select opcional de genero, nome com autoname sugerido pela selecao.
// Validacao: exige >=1 mood OU >=1 activity (senao MoodFilters::is_empty
// e a station nasce vazia).
function MoodStationCreator(props: { onCreated: () => void }) {
  const [vocab] = createResource(libMoodVocabulary);
  const [selectedMoods, setSelectedMoods] = createSignal<string[]>([]);
  const [selectedActivities, setSelectedActivities] = createSignal<string[]>([]);
  const [genre, setGenre] = createSignal("");
  const [customName, setCustomName] = createSignal("");

  function toggle(list: () => string[], setList: (v: string[]) => void, tag: string) {
    setList(list().includes(tag) ? list().filter((t) => t !== tag) : [...list(), tag]);
  }

  const autoName = () =>
    [...selectedMoods().map(moodLabel), ...selectedActivities().map(activityLabel)].join(" · ");
  const canCreate = () => selectedMoods().length > 0 || selectedActivities().length > 0;

  async function handleCreate() {
    if (!canCreate()) return;
    const tokens = [...selectedMoods(), ...selectedActivities()];
    // MoodFilters::parse (Rust) reconhece genero via bigram/token exato sobre
    // a string em minusculas — "Funk & Soul" so bate no bigram "funk soul"
    // (sem "&"); mandando o "&" cru, o bigram nao bate e os TOKENS soltos
    // "funk"/"soul" caem no ramo de single-token errado ("funk" sozinho vira
    // "Funk Brasileiro"). Remover " & " evita a tokenizacao ambigua sem
    // tocar no parser (fora de escopo — ver CLAUDE.md).
    const genreQuery = genre().replace(/\s*&\s*/g, " ");
    const query = genre() ? `${tokens.join(" ")} ${genreQuery}` : tokens.join(" ");
    const name = customName().trim() || autoName();
    try {
      await libCreateStation({
        name,
        kind: "mood",
        query,
        icon: "lucide:sparkles",
        tone: "tone-mint",
        desc: query,
      });
      setSelectedMoods([]);
      setSelectedActivities([]);
      setGenre("");
      setCustomName("");
      props.onCreated();
    } catch (err) {
      // A seleção fica: tentar de novo cria a mesma station.
      failNotice("Não consegui criar a station.", err, () => { void handleCreate(); });
    }
  }

  return (
    <div class="st-mood-create">
      <div class="st-mood-create__group">
        <span class="st-mood-create__label">Clima</span>
        <div class="st-mood-create__chips">
          <For each={vocab()?.moods ?? []}>
            {(m) => (
              <button
                type="button"
                class={`chip${selectedMoods().includes(m) ? " active" : ""}`}
                aria-pressed={selectedMoods().includes(m) ? "true" : "false"}
                onClick={() => toggle(selectedMoods, setSelectedMoods, m)}
              >
                {moodLabel(m)}
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="st-mood-create__group">
        <span class="st-mood-create__label">Atividade</span>
        <div class="st-mood-create__chips">
          <For each={vocab()?.activities ?? []}>
            {(a) => (
              <button
                type="button"
                class={`chip${selectedActivities().includes(a) ? " active" : ""}`}
                aria-pressed={selectedActivities().includes(a) ? "true" : "false"}
                onClick={() => toggle(selectedActivities, setSelectedActivities, a)}
              >
                {activityLabel(a)}
              </button>
            )}
          </For>
        </div>
      </div>
      <div class="st-mood-create__row">
        <span class="select-shell">
        <select
          class="st-mood-create__genre"
          aria-label="Gênero"
          value={genre()}
          onChange={(e) => setGenre(e.currentTarget.value)}
        >
          <option value="">Qualquer gênero</option>
          <For each={vocab()?.genres ?? []}>
            {(g) => <option value={g}>{g}</option>}
          </For>
        </select>
        <Icon class="select-shell__chev" name={ICONS.chevronDown} size={14} />
        </span>
        <input
          class="st-mood-create__name"
          type="text"
          aria-label="Nome da station"
          placeholder={autoName() || "Nome da station"}
          value={customName()}
          onInput={(e) => setCustomName(e.currentTarget.value)}
        />
        <button
          type="button"
          class="st-feature__cta"
          disabled={!canCreate()}
          onClick={handleCreate}
        >
          Criar station por clima
        </button>
      </div>
    </div>
  );
}

// ── View principal ───────────────────────────────────────────────
const NO_SEED_TIP = "Toque uma faixa para usá-la como semente";
export default function Stations() {
  // Leitura por settle + peek (regra de tela): falha do índice vira o tom de
  // erro com [Tentar de novo], nunca a tela derrubada nem "nenhuma station".
  const [res, { refetch }] = createResource(() => settle(libListStations()));
  const loaded = () => peek(res);
  /** A lista lida; null enquanto carrega ou se falhou (na recarga, a anterior). */
  const list = (): Station[] | null => { const l = loaded(); return l?.ok ? l.data : null; };
  const failed = () => { const l = loaded(); return !!l && !l.ok; };
  const [slow, setSlow] = createSignal(false);
  const slowTimer = setTimeout(() => setSlow(true), LOADING_DELAY_MS);
  onCleanup(() => clearTimeout(slowTimer));
  // Station no ar: a da rodada atual, enquanto a fila do player for de
  // station (ler o queueSource é o que torna isto reativo; a rodada em si
  // não é sinal). Tocar outra coisa troca a origem e apaga a marca.
  const activeId = () =>
    player.queueSource?.kind === "station" ? currentSession().stationId : null;
  // Station cujo lote ainda não chegou (o clique não fica mudo até tocar).
  const [startingId, setStartingId] = createSignal<string | null>(null);
  // Cards escalonam só na entrada da vista: o refetch depois de tocar recria
  // todos (For por referência) e não pode fazê-los subir de novo.
  const entering = createEnterWindow();
  const [moodPanelOpen, setMoodPanelOpen] = createSignal(false);
  // Station que tocou zero faixas: id + quantas sementes ainda estão no acervo.
  const [emptyPlay, setEmptyPlay] = createSignal<
    { id: string; found: number; total: number } | null
  >(null);

  async function handleResume(id: string) {
    if (startingId() === id) return;
    setStartingId(id);
    try {
      // Fase 2 do session-awareness: inicia a rodada (contextId novo,
      // seen/skipped zerados) ANTES de buscar o lote — startRadioSession
      // já reseta qualquer sessão anterior de outra station.
      const contextId = startRadioSession(id);
      // lib_play_station atualiza stats E retorna as tracks geradas —
      // a fila entra em scope "curated" (shuffle embaralha o contexto,
      // nao vira radio), lote inicial reduzido (fila incremental) e a
      // primeira track toca imediatamente.
      const tracks = await libPlayStation(id, STATION_INITIAL_BATCH);
      if (tracks.length > 0) {
        // source "station": continuações (auto-advance/skip) logam
        // origin="station" — régua e behavioral_signals dependem disso.
        // O nome alimenta o tooltip do chip de origem da PlayerBar.
        const name = list()?.find((s) => s.id === id)?.name;
        setQueue(tracks, 0, "curated", { kind: "station", name });
        registerSeen(tracks.map((t) => t.id));
        playTrack(tracks[0], "station", contextId);
        setEmptyPlay(null);
      } else {
        // Nada para tocar: conta as sementes que sobraram no acervo para o
        // aviso dizer o motivo provável (mood não tem sementes: total 0).
        const st = list()?.find((s) => s.id === id);
        const seeds = st?.kind === "seed" ? st.seed_track_ids : [];
        let found = 0;
        if (seeds.length > 0) {
          try { found = ((await libGetTracksByIds(seeds)) ?? []).length; } catch { found = 0; }
        }
        setEmptyPlay({ id, found, total: seeds.length });
      }
      // Refetch para atualizar estatisticas de played/last_played_at.
      refetch();
    } catch (err) {
      failNotice("Não consegui tocar a station.", err, () => { void handleResume(id); });
    } finally {
      setStartingId(null);
    }
  }

  async function handleDelete(id: string) {
    try {
      await libDeleteStation(id);
    } catch (err) {
      failNotice("Não consegui apagar a station.", err, () => { void handleDelete(id); });
    }
    // Refetch mesmo em erro: se o arquivo ja nao existia, a lista em tela
    // e que esta stale.
    refetch();
  }

  async function handleNewFromCurrent() {
    // Sem track tocando nao ha seed — nada a criar.
    const current = player.currentTrack;
    if (!current) return;
    try {
      await libCreateStation({
        name: `Rádio de ${current.title}`,
        kind: "seed",
        seedTrackIds: [current.id],
        icon: "lucide:radio",
        tone: "tone-sky",
        desc: current.artist_name
          ? `a partir de ${current.title} — ${current.artist_name}`
          : `a partir de ${current.title}`,
      });
      refetch();
    } catch (err) {
      failNotice("Não consegui criar a station a partir desta faixa.", err, () => { void handleNewFromCurrent(); });
    }
  }

  return (
    <article class="view">
      <header class="view__head">
        <div>
          <h1>Stations</h1>
          <p class="view__head-hint">
            Rádios montadas a partir do que você ouve.
          </p>
        </div>
        <div class="view__stats">
          {/* peek mantém o último valor durante o refetch (play, criar,
              apagar): o número não pisca "—" a cada ação. */}
          <Show when={list()} fallback={<span>—</span>}>
            {(l) => (
              <span>
                <b>{l().length}</b> {l().length === 1 ? "station" : "stations"}
              </span>
            )}
          </Show>
        </div>
      </header>

      <div class="coll">
        {/* ── Feature station ──────────────────────────── */}
        {/* Station que tocou zero faixas (sementes fora do acervo): diz por
            quê e oferece apagar, em vez de um clique que não faz nada (A12). */}
        <Show when={emptyPlay()}>
          {(e) => (
            <div class="st-noplay" role="alert">
              <div class="st-noplay__text">
                <p class="st-noplay__title">
                  Esta station não achou faixas no acervo. As sementes podem ter sido movidas.
                </p>
                <Show when={e().total > 0}>
                  <p class="st-noplay__legend">
                    {e().found} de {e().total} {e().total === 1 ? "semente" : "sementes"} no acervo
                  </p>
                </Show>
              </div>
              <div class="st-noplay__actions">
                <button
                  type="button"
                  class="st-empty__btn"
                  onClick={async () => {
                    const id = e().id;
                    setEmptyPlay(null);
                    await handleDelete(id);
                  }}
                >
                  Apagar
                </button>
                <button type="button" class="st-noplay__dismiss" onClick={() => setEmptyPlay(null)}>
                  Fechar
                </button>
              </div>
            </div>
          )}
        </Show>

        {/* ── Feature station ──────────────────────────── */}
        <Show
          when={(list()?.length ?? 0) > 0}
          fallback={
            <Show
              when={loaded()}
              fallback={
                <Show when={slow()}>
                  <EmptyState tone="carregando" title="Carregando stations…" />
                </Show>
              }
            >
              <Show
                when={!failed()}
                fallback={
                  <EmptyState
                    tone="erro"
                    title="Não consegui ler as stations."
                    text="O índice não respondeu a tempo. As stations continuam salvas."
                    actions={[{ label: "Tentar de novo", onClick: () => void refetch(), icon: ICONS.refresh }]}
                  />
                }
              >
                {/* Vazio de verdade (A12): diz o que é uma station e entrega as
                    duas formas de criar, sem cartões-fantasma nem chips falsos. */}
                <section class="st-empty">
                  <h2 class="st-empty__title">Nenhuma station ainda</h2>
                  <p class="st-empty__hint">
                    Uma station toca o que soa parecido com uma faixa ou com um clima, e
                    aprende com o que você pula.
                  </p>
                  <div class="st-empty__actions">
                    <button
                      type="button"
                      class="st-empty__btn st-empty__btn--primary"
                      disabled={!player.currentTrack}
                      title={player.currentTrack ? undefined : NO_SEED_TIP}
                      onClick={handleNewFromCurrent}
                    >
                      <Show when={player.currentTrack} fallback="Criar a partir da faixa atual">
                        {(t) => <>Criar a partir de “{t().title}”</>}
                      </Show>
                    </button>
                    <button
                      type="button"
                      class="st-empty__btn"
                      aria-expanded={moodPanelOpen() ? "true" : "false"}
                      onClick={() => setMoodPanelOpen((v) => !v)}
                    >
                      Nova station por clima
                    </button>
                  </div>
                </section>
              </Show>
            </Show>
          }
        >
          <FeatureCard
            station={list()![0]}
            onResume={handleResume}
            onDelete={handleDelete}
            active={activeId() === list()![0].id}
            busy={startingId() === list()![0].id}
          />
        </Show>

        {/* ── Grid de stations ────────────────────────── */}
        {/* Sem nenhuma station o cabeçalho sai: o vazio acima já traz as duas
            formas de criar, e o painel de clima abre aqui embaixo dele. Com
            só o destaque, sai o título (não há "todas" para listar). */}
        <section class="st-all">
          <Show when={(list()?.length ?? 0) > 0}>
            <div class="section__head">
              <Show when={(list()?.length ?? 0) > 1}>
                <h2 class="section__title">Todas as stations</h2>
              </Show>
              <div class="st-all__actions">
                <button
                  type="button"
                  class="section__action"
                  disabled={!player.currentTrack}
                  title={player.currentTrack ? undefined : NO_SEED_TIP}
                  onClick={handleNewFromCurrent}
                >
                  Nova a partir da faixa atual
                </button>
                <button
                  type="button"
                  class="section__action"
                  aria-expanded={moodPanelOpen() ? "true" : "false"}
                  onClick={() => setMoodPanelOpen((v) => !v)}
                >
                  {moodPanelOpen() ? "Fechar" : "Nova station por clima"}
                </button>
              </div>
            </div>
          </Show>
          <Show when={moodPanelOpen()}>
            <MoodStationCreator
              onCreated={() => {
                setMoodPanelOpen(false);
                refetch();
              }}
            />
          </Show>
          <Show when={(list()?.length ?? 0) > 1}>
            <div class="st-grid" data-enter={entering() ? "" : undefined}>
              {/* A primeira já está no destaque: a grade lista as demais. */}
              <For each={list()!.slice(1)}>
                {(s) => (
                  <StationCard
                    station={s}
                    onResume={handleResume}
                    onDelete={handleDelete}
                    active={activeId() === s.id}
                    busy={startingId() === s.id}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>

        {/* ── Fora do rádio (B9): o que o autoplay e as stations não tocam ── */}
        <RadioExcluded stationName={(id) => list()?.find((s) => s.id === id)?.name} />
      </div>
    </article>
  );
}
