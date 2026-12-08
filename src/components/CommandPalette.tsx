/* ============================================================
   components/CommandPalette.tsx — ⌘K overlay.

   Opens on:
     - 'rustify:open-palette' custom event (dispatched by Sidebar)
     - Ctrl/Cmd+K  global keydown
   Closes on Esc or scrim click.

   Search hits libSearch() from tauri.ts and shows top tracks +
   action items.
   ============================================================ */

import { For, Show, batch, createEffect, createMemo, createResource, createSignal, onCleanup, onMount, untrack } from "solid-js";
import { Icon, ICONS } from "./Icon";
import { CoverArt } from "./CoverArt";
import { navigate } from "../router";
import { albumHref } from "../lib/albumRoute";
import { playTrack } from "./PlayerBar";
import { setQueue, enqueueEnd, enqueueNext } from "../store/player";
import { openTrackMenu } from "../store/contextMenu";
import { libSearch, libShuffle, coverUrl, type Track, type Album, type Artist } from "../tauri";
import { modCombo } from "../lib/keyboard";
import { fmtDur, plural } from "../lib/format";
import { rememberFocus, type FocusReturn } from "../lib/focusReturn";

export const CMD_PALETTE_EVENT = "rustify:open-palette";

interface ActionItem {
  kind: "action";
  id: string;
  title: string;
  sub: string;
  icon: string;
  run: () => void | Promise<void>;
}
interface TrackItem {
  kind: "track";
  track: Track;
}
interface AlbumItem {
  kind: "album";
  album: Album;
}
interface ArtistItem {
  kind: "artist";
  artist: Artist;
}
type Item = ActionItem | TrackItem | AlbumItem | ArtistItem;

interface SearchBundle {
  tracks: Track[];
  albums: Album[];
  artists: Artist[];
  /** libSearch rejeitou: a lista vazia NÃO quer dizer "nada encontrado". */
  failed?: boolean;
}

/** Duração da linha de faixa: a mesma conta da lista e da barra; sem duração, traço. */
function durOrDash(ms: number): string {
  return ms ? fmtDur(ms) : "—";
}

export function CommandPalette() {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal("");
  // `query` reflete o input na hora (controlled); `debouncedQuery` alimenta a
  // busca com ~150ms de atraso, evitando um scroll da biblioteca por tecla.
  const [debouncedQuery, setDebouncedQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  // Enter que chegou antes da busca da query atual responder: fica
  // guardado (com os modificadores) e roda quando o resultado chega.
  // Sem isso o Enter executava a lista da query ANTERIOR — ou, na
  // primeira busca, o "Procurar na rede" que ocupa o topo sem resultado.
  const [pendingEnter, setPendingEnter] = createSignal<{ mod: boolean; shift: boolean } | null>(null);
  let inputEl!: HTMLInputElement;
  let listEl!: HTMLDivElement;
  let paletteEl!: HTMLDivElement;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  // Foco de quem abriu a paleta (lib/focusReturn): fechar devolve o foco
  // para lá, em vez de largá-lo no <body> (a próxima Tab recomeçava do
  // topo da janela). Ação que já levou o foco a outro lugar (gaveta,
  // menu de contexto) não tem o foco roubado de volta.
  let focusRet: FocusReturn | undefined;

  // libSearch retorna { tracks, albums, artists } no backend.
  // Caso o backend retorne array (formato legado), trata como apenas tracks.
  const [searchResults] = createResource(debouncedQuery, async (q): Promise<SearchBundle> => {
    const empty: SearchBundle = { tracks: [], albums: [], artists: [] };
    if (!q.trim()) return empty;
    try {
      const r = await libSearch(q, 6);
      if (Array.isArray(r)) return { tracks: r as Track[], albums: [], artists: [] };
      return {
        tracks: (r?.tracks as Track[]) ?? [],
        albums: (r?.albums as Album[]) ?? [],
        artists: (r?.artists as Artist[]) ?? [],
      };
    } catch (e) {
      // Sem isto a falha aparecia como "nada encontrado" (shell-8).
      console.error("[palette] busca local falhou:", e);
      return { ...empty, failed: true };
    }
  });

  const hasResults = () => {
    const r = searchResults();
    return !!r && (r.tracks.length + r.albums.length + r.artists.length) > 0;
  };

  // ActionItem do Crate: sempre presente com query digitada (busca no
  // Soulseek e no SoundCloud), promovido ao topo quando o acervo local não achou nada — é
  // o gancho de descoberta inteiro (spec §4.1): o usuário procura, não
  // tem, e a saída está exatamente ali.
  const crateAction = (): ActionItem | null => {
    const q = query().trim();
    if (!q) return null;
    return {
      kind: "action", id: "crate-search", icon: ICONS.packageOpen,
      title: `Procurar "${q}" na rede`, sub: "busca no Soulseek e no SoundCloud (Crate)",
      run: () => { navigate(`/crate/${encodeURIComponent(q)}`); close(); },
    };
  };

  const actions = (): ActionItem[] => [
    {
      kind: "action", id: "shuffle", icon: ICONS.bolt,
      title: "Tocar tudo em aleatório", sub: "faixas do acervo em ordem aleatória",
      run: async () => {
        try {
          const tracks = await libShuffle(50);
          if (tracks.length) {
            setQueue(tracks, 0);
            playTrack(tracks[0]);
          }
        } catch (e) {
          console.error("[palette] shuffle all failed:", e);
        }
        close();
      },
    },
    {
      kind: "action", id: "queue", icon: ICONS.queue,
      title: "Abrir a fila", sub: "ver o que toca em seguida",
      // detail.open: abre (ou mantém aberta). Sem ele o QueueDrawer
      // alterna, e a ação fechava a fila que já estava aberta.
      run: () => {
        window.dispatchEvent(new CustomEvent("rustify:open-queue", { detail: { open: true } }));
        close();
      },
    },
    {
      kind: "action", id: "signal", icon: ICONS.signal,
      title: "Abrir Signal", sub: "DSP, equalizador e normalização",
      run: () => { navigate("/signal"); close(); },
    },
    {
      kind: "action", id: "settings", icon: ICONS.settings,
      title: "Abrir Configurações", sub: "biblioteca, áudio, tema",
      run: () => { navigate("/settings"); close(); },
    },
  ];

  const items = createMemo<Item[]>(() => {
    const r = searchResults();
    const ca = crateAction();
    if (!r || (r.tracks.length + r.albums.length + r.artists.length) === 0) {
      // Sem resultados locais: promovido ao topo, antes das demais actions.
      return ca ? [ca, ...actions()] : actions();
    }
    const tracks = r.tracks.map<TrackItem>((t) => ({ kind: "track", track: t }));
    const albums = r.albums.map<AlbumItem>((a) => ({ kind: "album", album: a }));
    const artists = r.artists.map<ArtistItem>((a) => ({ kind: "artist", artist: a }));
    const acts = ca ? [...actions(), ca] : actions();
    return [...tracks, ...albums, ...artists, ...acts];
  });

  // Indices das fronteiras de secao (para inserir headers no render).
  const sectionBoundaries = createMemo(() => {
    const r = searchResults();
    const tracks = r?.tracks.length ?? 0;
    const albums = r?.albums.length ?? 0;
    const artists = r?.artists.length ?? 0;
    return {
      tracksStart: 0,
      albumsStart: tracks,
      artistsStart: tracks + albums,
      actionsStart: tracks + albums + artists,
      counts: { tracks, albums, artists },
    };
  });

  function close() {
    const wasOpen = open();
    setOpen(false);
    setQuery("");
    setDebouncedQuery("");
    clearTimeout(debounceTimer);
    setActive(0);
    setPendingEnter(null);
    if (wasOpen) {
      focusRet?.restore({ within: paletteEl });
      focusRet = undefined;
    }
  }

  /** A lista na tela ainda não é a da query digitada: debounce pendente
      ou busca em andamento. */
  const isStale = () => query() !== debouncedQuery() || searchResults.loading;

  function openPalette() {
    if (!open()) focusRet = rememberFocus();
    setOpen(true);
    setTimeout(() => inputEl?.focus(), 50);
  }

  function runItem(it: Item) {
    if (it.kind === "action") { it.run(); return; }
    if (it.kind === "track") {
      setQueue([it.track], 0);
      playTrack(it.track);
      close();
      return;
    }
    if (it.kind === "album") {
      navigate(albumHref(it.album.title, it.album.artist_name));
      close();
      return;
    }
    if (it.kind === "artist") {
      navigate(`/artist/${encodeURIComponent(it.artist.name)}`);
      close();
      return;
    }
  }

  // Mod+Enter = play next; Shift+Enter = queue
  function activate(mods: { mod: boolean; shift: boolean }) {
    const it = items()[active()];
    if (!it) return;
    if (it.kind === "track" && mods.mod)   { enqueueNext(it.track); close(); return; }
    if (it.kind === "track" && mods.shift) { enqueueEnd(it.track);  close(); return; }
    runItem(it);
  }

  // Roda o Enter guardado assim que a lista corresponde à query.
  createEffect(() => {
    const p = pendingEnter();
    if (!p || isStale()) return;
    setPendingEnter(null);
    untrack(() => activate(p));
  });

  /** Seleção por teclado: move o índice e rola o item para a área
      visível (a lista tem max-height e passa de 20 itens). Só no
      teclado — no mouse o item já está sob o cursor. */
  function moveActive(delta: number) {
    const n = items().length;
    if (!n) return;
    const next = (active() + delta + n) % n;
    setActive(next);
    const el = listEl?.querySelectorAll<HTMLElement>(".palette__item")[next];
    el?.scrollIntoView?.({ block: "nearest" });
  }

  function handleKey(e: KeyboardEvent) {
    if (!open()) return;
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); moveActive(1); return; }
    if (e.key === "ArrowUp")   { e.preventDefault(); moveActive(-1); return; }
    if (e.key === "Enter") {
      e.preventDefault();
      const mods = { mod: e.metaKey || e.ctrlKey, shift: e.shiftKey };
      if (isStale()) {
        // Antecipa o debounce: não faz sentido esperar 150ms com o
        // usuário já pedindo o resultado.
        clearTimeout(debounceTimer);
        setPendingEnter(mods);
        setDebouncedQuery(query());
        return;
      }
      activate(mods);
    }
  }

  onMount(() => {
    const onOpenEvt = () => openPalette();
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (open()) close(); else openPalette();
      }
    };
    window.addEventListener(CMD_PALETTE_EVENT, onOpenEvt);
    window.addEventListener("keydown", onGlobalKey);
    onCleanup(() => {
      window.removeEventListener(CMD_PALETTE_EVENT, onOpenEvt);
      window.removeEventListener("keydown", onGlobalKey);
      clearTimeout(debounceTimer);
    });
  });

  return (
    <div
      class="palette-scrim"
      data-open={open() ? "true" : "false"}
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        ref={paletteEl}
        class="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Busca e comandos"
        onKeyDown={handleKey}
      >
        <div class="palette__input-row">
          <div class="palette__icon"><Icon name={ICONS.search} size={18} /></div>
          <input
            ref={inputEl}
            class="palette__input"
            aria-label="Buscar faixas, álbuns, artistas ou comandos"
            value={query()}
            placeholder="Buscar faixas, álbuns, artistas ou comandos…"
            onInput={(e) => {
              const val = e.currentTarget.value;
              batch(() => { setQuery(val); setActive(0); setPendingEnter(null); });
              clearTimeout(debounceTimer);
              debounceTimer = setTimeout(() => setDebouncedQuery(val), 150);
            }}
          />
          <span class="palette__esc">Esc</span>
        </div>
        <div class="palette__list" ref={listEl}>
          {/* Sempre montada: leitor de tela só anuncia mudança dentro de
              uma região viva que já existia. Inserida junto com o texto,
              a falha passava em silêncio. */}
          <div class="palette__error" role="status">
            {searchResults()?.failed ? "Não consegui buscar no acervo" : ""}
          </div>
          <For each={items()}>
            {(it, i) => {
              // Accessors (nao consts): i() e sectionBoundaries() sao signals;
              // capturar o valor na criacao da row congelaria os headers se a
              // row for reconciliada em vez de remontada.
              const showTracksHeader = () => {
                const b = sectionBoundaries();
                return hasResults() && b.counts.tracks > 0 && i() === b.tracksStart;
              };
              const showAlbumsHeader = () => {
                const b = sectionBoundaries();
                return hasResults() && b.counts.albums > 0 && i() === b.albumsStart;
              };
              const showArtistsHeader = () => {
                const b = sectionBoundaries();
                return hasResults() && b.counts.artists > 0 && i() === b.artistsStart;
              };
              const showActionsHeader = () =>
                hasResults() && i() === sectionBoundaries().actionsStart;
              return (
                <>
                  <Show when={showTracksHeader()}>
                    <div class="palette__section">Faixas</div>
                  </Show>
                  <Show when={showAlbumsHeader()}>
                    <div class="palette__section">Álbuns</div>
                  </Show>
                  <Show when={showArtistsHeader()}>
                    <div class="palette__section">Artistas</div>
                  </Show>
                  <Show when={showActionsHeader()}>
                    <div class="palette__section">Ações</div>
                  </Show>
                  <div
                    class={`palette__item${active() === i() ? " active" : ""}`}
                    onMouseMove={() => setActive(i())}
                    onClick={() => runItem(it)}
                    onContextMenu={(e) => {
                      // Só tracks têm menu de contexto (play next / queue /
                      // shuffle / like). Abre o menu e fecha o palette: o menu
                      // (Portal no body, z-index 300) cobre o scrim (z-index 100)
                      // e o close evita overlay órfão se a ação navegar.
                      if (it.kind !== "track") return;
                      openTrackMenu(e, it.track, {
                        list: searchResults()?.tracks,
                        onPlay: () => runItem(it),
                      });
                      close();
                    }}
                  >
                    <Show
                      when={it.kind === "track" ? (it as TrackItem).track : null}
                      keyed
                      fallback={
                        <Show
                          when={it.kind === "album" ? (it as AlbumItem).album : null}
                          keyed
                          fallback={
                            <Show
                              when={it.kind === "artist"}
                              fallback={
                                <div class="palette__item-icon">
                                  <Icon name={(it as ActionItem).icon} size={14} />
                                </div>
                              }
                            >
                              <div class="palette__item-icon">
                                <Icon name={ICONS.artists ?? ICONS.search} size={14} />
                              </div>
                            </Show>
                          }
                        >
                          {(a) => (
                            <div class="palette__item-icon" style={{ background: "transparent", border: "0", padding: 0 }}>
                              <CoverArt
                                seed={a.title}
                                src={coverUrl(a.cover_path)}
                                size="sm"
                                style={{ width: "28px", height: "28px" }}
                              />
                            </div>
                          )}
                        </Show>
                      }
                    >
                      {(t) => (
                        <div class="palette__item-icon" style={{ background: "transparent", border: "0", padding: 0 }}>
                          <CoverArt
                            seed={t.album_title || t.id}
                            src={coverUrl(t.album_cover_path)}
                            size="sm"
                            style={{ width: "28px", height: "28px" }}
                          />
                        </div>
                      )}
                    </Show>
                    <div class="palette__item-text">
                      <div class="palette__item-title">
                        {it.kind === "action"
                          ? it.title
                          : it.kind === "track"
                            ? it.track.title
                            : it.kind === "album"
                              ? it.album.title
                              : it.artist.name}
                      </div>
                      <div class="palette__item-sub">
                        {it.kind === "action"
                          ? it.sub
                          : it.kind === "track"
                            ? `${it.track.artist_name ?? "—"} · ${it.track.album_title ?? "—"} · ${durOrDash(it.track.duration_ms)}`
                            : it.kind === "album"
                              ? `${it.album.artist_name ?? "—"} · ${plural(it.album.track_count, "faixa", "faixas")}`
                              : `${plural(it.artist.track_count, "faixa", "faixas")} · ${plural(it.artist.album_count, "álbum", "álbuns")}`}
                      </div>
                    </div>
                    <div class="palette__item-hint">
                      {it.kind === "track"
                        ? `↵ tocar · ${modCombo("↵")} a seguir · ⇧↵ fila`
                        : it.kind === "album" || it.kind === "artist"
                          ? "↵ abrir"
                          : "↵"}
                    </div>
                  </div>
                </>
              );
            }}
          </For>
        </div>
        <div class="palette__footer">
          <span><span class="kbd">↑↓</span> navegar</span>
          <span><span class="kbd">↵</span> tocar</span>
          <span><span class="kbd">{modCombo("↵")}</span> tocar a seguir</span>
          <span><span class="kbd">⇧↵</span> adicionar à fila</span>
        </div>
      </div>
    </div>
  );
}
