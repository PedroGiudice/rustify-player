/* ============================================================
   Stations.test.tsx — Testes da view de stations.
   Cobre: feature card (.st-feature) com eyebrow, titulo grande, CTA
   preto e o retrato da station (leque de capas das sementes ou palavras
   do clima); grade sem o destaque e sem nenhum selo "Live" (a tela não
   sabe o que está no ar); textos que repetem o nome não aparecem.

   Utiliza mock do window.__TAURI__ para simular o backend Rust
   sem precisar do runtime Tauri.
   ============================================================ */

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { render, cleanup } from "@solidjs/testing-library";
import type { Station } from "../tauri";

// Mocks module-level: tauri.ts captura window.__TAURI__.core.invoke no LOAD
// (test-setup stub, sempre undefined) — substituir invoke em runtime NAO
// funciona. Mockamos os wrappers usados pela view; o resto segue real.
vi.mock("../components/PlayerBar", () => ({ playTrack: vi.fn() }));
vi.mock("../tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tauri")>();
  return {
    ...actual,
    libListStations: vi.fn(async () => []),
    libPlayStation: vi.fn(async () => []),
    libCreateStation: vi.fn(async () => null),
    libDeleteStation: vi.fn(async () => true),
    libGetTracksByIds: vi.fn(async () => []),
    libRadioExcluded: vi.fn(async () => ({ familiarity_ready: true, tracks: [] })),
    libMoodVocabulary: vi.fn(async () => ({
      moods: ["dark", "uplifting", "chill"],
      activities: ["workout", "study"],
      genres: ["Rap & Hip-Hop", "Rock", "Funk & Soul"],
    })),
  };
});
import * as tauriApi from "../tauri";
import { playTrack } from "../components/PlayerBar";

// ── 6 stations de exemplo (simula resposta do backend) ──────────
const MOCK_STATIONS: Station[] = [
  {
    id: "midnight-1",
    name: "Midnight station",
    icon: "lucide:target",
    tone: "tone-lavender",
    desc: "ambient · drone · sleepless",
    kind: "seed",
    seed_track_ids: ["1", "2", "3"],
    query: null,
    stats: { played: 312, last_played_at: null, match_avg: 0.97 },
  },
  {
    id: "sunday-slow-2",
    name: "Sunday slow",
    icon: "lucide:rainbow",
    tone: "tone-bone",
    desc: "modern classical · acoustic · low tempo",
    kind: "seed",
    seed_track_ids: ["4", "5", "6", "7"],
    query: null,
    stats: { played: 184, last_played_at: null, match_avg: 0.91 },
  },
  {
    id: "bridge-cable-3",
    name: "Bridge cable",
    icon: "ph:dots-nine",
    tone: "tone-paper",
    desc: "field recording · industrial · long form",
    kind: "seed",
    seed_track_ids: ["8", "9"],
    query: null,
    stats: { played: 54, last_played_at: null, match_avg: 0.88 },
  },
  {
    id: "solstice-4",
    name: "Solstice",
    icon: "lucide:mountain",
    tone: "tone-sky",
    desc: "winter strings · cold piano · church reverb",
    kind: "seed",
    seed_track_ids: ["10", "11", "12", "13", "14"],
    query: null,
    stats: { played: 96, last_played_at: null, match_avg: 0.93 },
  },
  {
    id: "pylon-5",
    name: "Pylon",
    icon: "lucide:audio-lines",
    tone: "tone-peach",
    desc: "minimal electronic · krautrock-adjacent",
    kind: "mood",
    seed_track_ids: [],
    query: "minimal electronic",
    stats: { played: 28, last_played_at: null, match_avg: 0.85 },
  },
  {
    id: "halocline-6",
    name: "Halocline",
    icon: "lucide:atom",
    tone: "tone-rose",
    desc: "deep ambient · brackish · slow drone",
    kind: "seed",
    seed_track_ids: ["15", "16", "17"],
    query: null,
    stats: { played: 72, last_played_at: null, match_avg: 0.90 },
  },
];

// ── Setup do ambiente JSDOM ──────────────────────────────────────
beforeEach(() => {
  // Mock do runtime Tauri (invoke via window.__TAURI__.core)
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.__TAURI__ = {
    core: {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "lib_list_stations") return MOCK_STATIONS;
        if (cmd === "lib_play_station") return [];
        if (cmd === "lib_create_station") return MOCK_STATIONS[0];
        return null;
      }),
      convertFileSrc: (p: string) => p,
    },
    event: {
      listen: vi.fn(async () => () => {}),
    },
  };

  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(),
    moveTo: vi.fn(), lineTo: vi.fn(), bezierCurveTo: vi.fn(),
    closePath: vi.fn(), stroke: vi.fn(), fill: vi.fn(), arc: vi.fn(),
    fillRect: vi.fn(),
    strokeStyle: "", fillStyle: "", lineWidth: 0, lineJoin: "", lineCap: "",
  })) as any;
  HTMLCanvasElement.prototype.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  };
  (globalThis as any).ResizeObserver = class { observe() {} disconnect() {} };
  (globalThis as any).IntersectionObserver = class {
    constructor(_cb: any) {}
    observe() {}
    disconnect() {}
    unobserve() {}
  };
  (globalThis as any).requestAnimationFrame = vi.fn(() => 1);
  (globalThis as any).cancelAnimationFrame = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

import Stations, { SeedMosaic, StationCard, repeatsName, moodWords } from "./Stations";
import { createSignal } from "solid-js";
import { fireEvent, waitFor } from "@solidjs/testing-library";
import { player, setQueue } from "../store/player";
import { toast, dismissToast, runToastAction } from "../store/toast";

describe("Stations view", () => {
  it("apagar station chama o backend e recarrega a lista", async () => {
    // Restaura o default da factory mesmo se o teste falhar no meio:
    // clearAllMocks limpa histórico, não implementação, e um mock vazado faz
    // o teste de empty-state deste mesmo describe quebrar.
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelectorAll(".st-card__delete").length).toBeGreaterThan(0);
    });
    const chamadasAntes = vi.mocked(tauriApi.libListStations).mock.calls.length;
    const btn = container.querySelector(".st-card__delete") as HTMLButtonElement;
    fireEvent.click(btn); // arma
    fireEvent.click(btn); // confirma
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libDeleteStation)).toHaveBeenCalledWith("midnight-1");
    });
    // refetch apos apagar (a lista nao pode ficar com a station morta)
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libListStations).mock.calls.length).toBeGreaterThan(chamadasAntes);
    });
  });

  it("renderiza heading + stats", async () => {
    const { getByText, container } = render(() => <Stations />);
    expect(getByText("Stations")).toBeTruthy();
    expect(container.querySelector(".view__stats")).toBeTruthy();
  });

  // A12: o vazio era a tela mais fraca (ponto pulsante, chips que pareciam
  // sementes, seis cartões-fantasma "0 played"). Agora diz o que é e entrega
  // as duas formas de criar.
  it("vazio: título, as duas ações de criar e nenhum cartão-fantasma (A12)", async () => {
    const { container, getByText } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-empty")).toBeTruthy());
    expect(container.querySelector(".st-empty__title")!.textContent).toBe("Nenhuma station ainda");
    const byClimate = Array.from(container.querySelectorAll(".st-empty button")).find((el) => el.textContent === "Nova station por clima");
    expect(byClimate?.tagName).toBe("BUTTON");
    // Sem faixa tocando, criar a partir da atual fica desligado e diz por quê.
    const fromCurrent = getByText(/Criar a partir/).closest("button")!;
    expect(fromCurrent.disabled).toBe(true);
    expect(container.querySelectorAll(".st-card").length).toBe(0);
    expect(container.querySelector(".st-seed-chip")).toBeNull();
    expect(container.querySelector(".dot")).toBeNull();
  });

  it("vazio com faixa tocando: o botão leva o nome dela e cria a station", async () => {
    setQueue([STATION_TRACKS[0]], 0);
    onTestFinished(() => setQueue([], 0));
    const { container } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-empty")).toBeTruthy());
    const btn = container.querySelector<HTMLButtonElement>(".st-empty__btn--primary")!;
    expect(btn.textContent).toBe("Criar a partir de “Alpha”");
    fireEvent.click(btn);
    await waitFor(() => expect(vi.mocked(tauriApi.libCreateStation)).toHaveBeenCalled());
  });

  it("destaque seed mostra as capas das sementes em leque, na ordem das sementes (B1)", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    // O backend devolve fora de ordem; a 2 sem capa.
    vi.mocked(tauriApi.libGetTracksByIds).mockImplementation(async () => [
      { ...STATION_TRACKS[0], id: "3", title: "T3", artist_name: "A3", album_cover_path: "/c/3.jpg" },
      { ...STATION_TRACKS[0], id: "1", title: "T1", artist_name: "A1", album_cover_path: "/c/1.jpg" },
      { ...STATION_TRACKS[0], id: "2", title: "T2", artist_name: null, album_cover_path: null },
    ]);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
      vi.mocked(tauriApi.libGetTracksByIds).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelectorAll(".st-feature .st-fan__item img").length).toBe(2);
    });
    expect(vi.mocked(tauriApi.libGetTracksByIds)).toHaveBeenCalledWith(["1", "2", "3"]);
    const items = container.querySelectorAll(".st-feature .st-fan__item");
    expect(items.length).toBe(3);
    expect(items[0].querySelector("img")!.getAttribute("alt")).toBe("T1 — A1");
    expect(items[1].querySelector("img")).toBeNull();
    expect(items[1].getAttribute("title")).toBe("T2");
    expect(items[2].querySelector("img")!.getAttribute("src")).toBe("/c/3.jpg");
    expect(container.querySelector(".st-feature__caption")!.textContent).toBe("nasce destas 3 faixas");
    // Sem o canvas antigo de pontos sorteados.
    expect(container.querySelector(".st-feature canvas")).toBeNull();
  });

  // Passava só por causa dos 6 cartões-fantasma do vazio (o mock devolvia
  // []). Com 6 stations de verdade, a 1ª vai ao destaque e a grade tem 5.
  it("6 stations: a primeira no destaque e as outras 5 na grade", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelectorAll(".st-grid .st-card").length).toBe(MOCK_STATIONS.length - 1);
    });
    expect(container.querySelector(".st-feature__title")!.textContent).toBe("Midnight station");
  });

  it("nenhum card nem o destaque afirmam reprodução ao vivo (estsig-1)", async () => {
    // O destaque é só a station mais tocada (sort por played desc no
    // backend); "Live · streaming now" e o selo "Live" eram resíduo do mock.
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    // A primeira station está no destaque e sai da grade (B1).
    await waitFor(() => {
      expect(container.querySelectorAll(".st-card").length).toBe(5);
    });
    expect(container.querySelector(".st-grid")!.textContent).not.toContain(MOCK_STATIONS[0].name);
    expect(container.querySelector(".st-feature__title")!.textContent).toBe(MOCK_STATIONS[0].name);
    expect(container.querySelector(".st-card__live")).toBeNull();
    expect(container.textContent).not.toMatch(/Live|streaming now/);
    expect(container.querySelector(".st-feature__eyebrow")?.textContent).toBe("Mais tocada");
  });

  it("CTA do destaque usa ícone do bundle offline e diz o que faz (estsig-20, estsig-13)", async () => {
    await import("../icons-offline");
    const { iconLoaded } = await import("iconify-icon");
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelector(".st-feature__cta")).toBeTruthy();
    });
    const cta = container.querySelector(".st-feature__cta")!;
    // Tocar uma station inicia sessão nova: não é "Resume".
    expect(cta.textContent).toContain("Tocar station");
    const icon = cta.querySelector("iconify-icon")!.getAttribute("icon")!;
    expect(iconLoaded(icon)).toBe(true);
  });

  it("cabeçalho conta stations (seed e mood) e não pisca '—' no refetch (estsig-13, motor-v6)", async () => {
    let resolveSecond: ((v: Station[]) => void) | null = null;
    let calls = 0;
    vi.mocked(tauriApi.libListStations).mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(MOCK_STATIONS);
      return new Promise<Station[]>((res) => { resolveSecond = res; });
    });
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    const stats = () => container.querySelector(".view__stats")!.textContent;
    await waitFor(() => expect(stats()).toBe("6 stations"));
    // Apagar dispara refetch; enquanto ele não volta, o número fica.
    const btn = container.querySelector(".st-card__delete") as HTMLButtonElement;
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(calls).toBe(2));
    expect(stats()).toBe("6 stations");
    resolveSecond!(MOCK_STATIONS.slice(1));
    await waitFor(() => expect(stats()).toBe("5 stations"));
  });

  it("card é operável por teclado e ações de criar são botões (estsig-2)", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => []);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container, getByText } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelectorAll(".st-card").length).toBe(5));
    const card = container.querySelectorAll<HTMLElement>(".st-card")[0];
    // Tocar é um <button> de verdade (Enter/Espaço nativos), irmão do de
    // apagar — o card em si não é mais role=button (revisão da fase 0).
    const play = card.querySelector<HTMLButtonElement>(".st-card__play")!;
    expect(play.tagName).toBe("BUTTON");
    fireEvent.click(play);
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libPlayStation)).toHaveBeenCalledWith("sunday-slow-2", expect.any(Number));
    });
    expect(getByText(/Nova a partir da faixa atual/).tagName).toBe("BUTTON");
    expect(getByText(/Nova station por clima/).tagName).toBe("BUTTON");
  });

  it("estado loading diz que carrega (depois de 250 ms), sem cartões-fantasma", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(
      () => new Promise((res) => setTimeout(() => res([]), 700)),
    );
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    // Leitura rápida não pisca o texto: nada antes do atraso.
    expect(container.querySelector('.coll > .empty-block[data-tone="carregando"]')).toBeNull();
    await waitFor(() => {
      expect(container.querySelector('.coll > .empty-block[data-tone="carregando"]')!.textContent).toContain("Carregando stations…");
    });
    expect(container.querySelectorAll(".st-card").length).toBe(0);
    expect(container.querySelector(".st-empty")).toBeNull();
  });

  it("falha ao ler as stations vira o tom de erro com Tentar de novo, não o vazio", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementationOnce(async () => { throw new Error("qdrant fora"); });
    const { container, getByText } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector('.coll > .empty-block[data-tone="erro"]')).toBeTruthy());
    expect(container.querySelector(".st-empty")).toBeNull();
    fireEvent.click(getByText("Tentar de novo"));
    await waitFor(() => expect(container.querySelector(".st-empty")).toBeTruthy());
  });

  it("sem faixa tocando, 'Nova a partir da faixa atual' fica desabilitado e diz por quê", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    setQueue([], 0);
    const { findByText } = render(() => <Stations />);
    const btn = (await findByText("Nova a partir da faixa atual")) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain("semente");
  });

  it("0.5 empty-state nao tem o botao de tocar station", async () => {
    const { container } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-empty")).toBeTruthy());
    expect(container.querySelector(".st-feature__cta")).toBeNull();
  });

  it("destaque mood mostra as palavras do clima, sem buscar capas (B1)", async () => {
    const mood = MOCK_STATIONS[4];
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => [mood, ...MOCK_STATIONS.slice(0, 4)]);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelectorAll(".st-feature__word").length).toBe(2);
    });
    const ws = Array.from(container.querySelectorAll(".st-feature__word")).map((w) => w.textContent);
    expect(ws).toEqual(["minimal", "electronic"]);
    expect(container.querySelector(".st-feature__caption")!.textContent).toBe("nasce destas palavras");
    expect(container.querySelector(".st-fan")).toBeNull();
    expect(vi.mocked(tauriApi.libGetTracksByIds)).not.toHaveBeenCalled();
  });

  it("o destaque também se apaga (fora da grade, é o único lugar)", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    onTestFinished(() => {
      vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    });
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelector(".st-feature .st-feature__delete")).toBeTruthy();
    });
    const btn = container.querySelector(".st-feature .st-feature__delete") as HTMLButtonElement;
    fireEvent.click(btn);
    expect(vi.mocked(tauriApi.libPlayStation)).not.toHaveBeenCalled();
    fireEvent.click(btn);
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libDeleteStation)).toHaveBeenCalledWith("midnight-1");
    });
  });
});

// ── Tracks retornadas pelo lib_play_station (mock) ───────────────
// IDs como STRING: track IDs sao u64 > 2^53 e viajam como string no wire.
const STATION_TRACKS = [
  { id: "3940784406639047387", title: "Alpha", path: "/m/a.flac", duration_ms: 180000, artist_name: null, album_title: null, album_cover_path: null, album_year: null },
  { id: "1655525807613953999", title: "Beta", path: "/m/b.flac", duration_ms: 200000, artist_name: null, album_title: null, album_cover_path: null, album_year: null },
] as any[];

describe("Resume station inicia playback (fix: tracks eram descartadas)", () => {
  afterEach(() => {
    // restaura defaults da factory (clearAllMocks nao remove mockResolvedValue)
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => []);
  });

  it("a station que tocou fica marcada no ar (destaque e card); tocar outra coisa apaga a marca", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => STATION_TRACKS as any);
    setQueue([], 0);
    const { container } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelectorAll(".st-card").length).toBe(5));
    expect(container.querySelector(".is-active")).toBeNull();
    const card = container.querySelectorAll<HTMLElement>(".st-card")[0];
    fireEvent.click(card.querySelector(".st-card__play")!);
    await waitFor(() => expect(card.classList.contains("is-active")).toBe(true));
    expect(card.querySelector(".st-card__now")).toBeTruthy();
    expect(container.querySelector(".st-feature")!.classList.contains("is-active")).toBe(false);
    // Fila de outra origem (álbum): a station sai do ar.
    setQueue(STATION_TRACKS as any, 0, "curated", { kind: "album", name: "X" });
    await waitFor(() => expect(card.classList.contains("is-active")).toBe(false));
  });

  it("coloca as tracks retornadas na fila com scope curated e toca a primeira", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => STATION_TRACKS as any);
    setQueue([], 0); // reset do singleton entre testes
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelector(".st-feature__cta")).toBeTruthy();
    });
    fireEvent.click(container.querySelector(".st-feature__cta")!);
    await waitFor(() => {
      expect(player.queue.length).toBe(2);
    });
    expect(player.queueScope).toBe("curated");
    // Fase 0 do session-awareness: a fila de station carrega o contexto —
    // continuações logam origin="station" (régua + behavioral_signals).
    expect(player.queueSource?.kind).toBe("station");
    expect(player.currentTrack?.id).toBe("3940784406639047387");
    // Fase 2 do session-awareness: playTrack recebe o contextId da rodada
    // (startRadioSession, formato "station:<id>:<timestamp>") como 3º arg.
    expect(vi.mocked(playTrack)).toHaveBeenCalledWith(
      expect.objectContaining({ id: "3940784406639047387" }),
      "station",
      expect.stringMatching(/^station:midnight-1:\d+$/),
    );
  });

  it("station vazia (0 tracks) nao mexe na fila nem toca", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => []);
    setQueue([], 0);
    const { container } = render(() => <Stations />);
    await waitFor(() => {
      expect(container.querySelector(".st-feature__cta")).toBeTruthy();
    });
    fireEvent.click(container.querySelector(".st-feature__cta")!);
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libPlayStation)).toHaveBeenCalled();
    });
    expect(player.queue.length).toBe(0);
    expect(player.currentTrack).toBeNull();
    expect(vi.mocked(playTrack)).not.toHaveBeenCalled();
  });

  // A12: "Play station" sem sementes no acervo não fazia nada e não avisava.
  it("station sem faixas avisa o motivo, conta as sementes e oferece apagar", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => []);
    vi.mocked(tauriApi.libGetTracksByIds).mockImplementation(async () => []);
    setQueue([], 0);
    const { container, findByRole } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-feature__cta")).toBeTruthy());
    fireEvent.click(container.querySelector(".st-feature__cta")!);
    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("Esta station não achou faixas no acervo.");
    expect(alert.querySelector(".st-noplay__legend")!.textContent).toBe("0 de 3 sementes no acervo");
    const apagar = Array.from(alert.querySelectorAll("button")).find((b) => b.textContent === "Apagar")!;
    fireEvent.click(apagar);
    await waitFor(() => expect(vi.mocked(tauriApi.libDeleteStation)).toHaveBeenCalledWith("midnight-1"));
    await waitFor(() => expect(container.querySelector(".st-noplay")).toBeNull());
  });
});

describe("New from current track usa a track atual como seed (fix: stub)", () => {
  afterEach(() => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
  });

  it("cria station kind seed com seedTrackIds = [id da track atual] como string", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    setQueue([STATION_TRACKS[0]], 0); // currentTrack = Alpha
    const { getByText } = render(() => <Stations />);
    await waitFor(() => {
      expect(getByText(/Nova a partir da faixa atual/)).toBeTruthy();
    });
    fireEvent.click(getByText(/Nova a partir da faixa atual/));
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libCreateStation)).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "seed",
          seedTrackIds: ["3940784406639047387"],
        }),
      );
    });
  });

  it("sem track atual, nao cria station", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    setQueue([], 0); // currentTrack = null
    const { getByText } = render(() => <Stations />);
    await waitFor(() => {
      expect(getByText(/Nova a partir da faixa atual/)).toBeTruthy();
    });
    fireEvent.click(getByText(/Nova a partir da faixa atual/));
    // da tempo do handler async rodar
    await new Promise((r) => setTimeout(r, 20));
    expect(vi.mocked(tauriApi.libCreateStation)).not.toHaveBeenCalled();
  });
});

// B5: tocar, apagar e criar station que falham avisam pelo store/toast.
describe("aviso de falha nas stations (B5)", () => {
  afterEach(() => {
    dismissToast();
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    vi.mocked(tauriApi.libPlayStation).mockImplementation(async () => []);
    vi.mocked(tauriApi.libDeleteStation).mockImplementation(async () => true);
    vi.mocked(tauriApi.libCreateStation).mockImplementation(async () => null as any);
  });

  it("tocar station que falha avisa e tenta de novo pelo aviso", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libPlayStation).mockRejectedValueOnce(new Error("motor fora"));
    setQueue([], 0);
    const { container } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-feature__cta")).toBeTruthy());
    fireEvent.click(container.querySelector(".st-feature__cta")!);
    await waitFor(() => expect(toast()?.message).toMatch(/^Não consegui tocar a station/));
    expect(toast()?.action?.label).toBe("Tentar de novo");
    runToastAction();
    await waitFor(() => expect(vi.mocked(tauriApi.libPlayStation)).toHaveBeenCalledTimes(2));
  });

  it("apagar station que falha avisa", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libDeleteStation).mockRejectedValueOnce(new Error("negado"));
    const { container } = render(() => <Stations />);
    await waitFor(() => expect(container.querySelector(".st-card__delete")).toBeTruthy());
    const btn = container.querySelector(".st-card__delete") as HTMLButtonElement;
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(toast()?.message).toMatch(/^Não consegui apagar a station/));
  });

  it("criar a partir da faixa atual que falha avisa", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => MOCK_STATIONS);
    vi.mocked(tauriApi.libCreateStation).mockRejectedValueOnce(new Error("disco cheio"));
    setQueue([STATION_TRACKS[0]], 0);
    const { getByText } = render(() => <Stations />);
    await waitFor(() => expect(getByText(/Nova a partir da faixa atual/)).toBeTruthy());
    fireEvent.click(getByText(/Nova a partir da faixa atual/));
    await waitFor(() => expect(toast()?.message).toMatch(/^Não consegui criar a station/));
  });
});

describe("Texto que repete o nome (A10)", () => {
  it("compara palavras sem acento, caixa ou pontuação", () => {
    expect(repeatsName("chill romance", "chill · romance")).toBe(true);
    expect(repeatsName("Calmo · ROMÂNTICO", "calmo romantico")).toBe(true);
    expect(repeatsName("", "x")).toBe(true);
    expect(repeatsName("chill romance funk soul", "chill · romance")).toBe(false);
    expect(repeatsName("gerada a partir das suas tracks favoritas", "Your Mix")).toBe(false);
  });

  it("palavras do clima saem da query na ordem, sem repetir", () => {
    expect(moodWords("dark  workout dark")).toEqual(["dark", "workout"]);
    expect(moodWords(null)).toEqual([]);
  });
});

describe("SeedMosaic", () => {
  afterEach(() => {
    vi.mocked(tauriApi.libGetTracksByIds).mockImplementation(async () => []);
  });

  it("mais de 5 sementes: mostra 5 e diz quantas são no total", async () => {
    const st = { ...MOCK_STATIONS[0], seed_track_ids: ["1", "2", "3", "4", "5", "6", "7"] };
    vi.mocked(tauriApi.libGetTracksByIds).mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ ...STATION_TRACKS[0], id, title: `T${id}`, album_cover_path: `/c/${id}.jpg` })),
    );
    const { container } = render(() => <SeedMosaic station={st} />);
    await waitFor(() => {
      expect(container.querySelectorAll(".st-fan__item img").length).toBe(5);
    });
    expect(vi.mocked(tauriApi.libGetTracksByIds)).toHaveBeenCalledWith(["1", "2", "3", "4", "5"]);
    expect(container.querySelector(".st-feature__caption")!.textContent).toBe("nasce de 7 faixas; aqui, 5 delas");
    // A do centro é a maior e fica por cima.
    const center = container.querySelectorAll<HTMLElement>(".st-fan__item")[2];
    expect(center.style.getPropertyValue("--fan-size")).toBe("64px");
    expect(center.style.getPropertyValue("--fan-z")).toBe("10");
  });

  it("sementes fora do acervo: cai no ícone da station, sem legenda", async () => {
    const { container } = render(() => <SeedMosaic station={MOCK_STATIONS[0]} />);
    await waitFor(() => {
      expect(container.querySelector(".st-fan__solo")).toBeTruthy();
    });
    expect(container.querySelector(".st-feature__caption")).toBeNull();
  });
});

describe("Criacao de mood station", () => {
  afterEach(() => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    vi.mocked(tauriApi.libCreateStation).mockImplementation(async () => null as any);
  });

  it("abre o painel e lista chips de mood/activity do vocabulario mockado", async () => {
    const { getByText, findByText, container } = render(() => <Stations />);
    fireEvent.click(await findByText(/Nova station por clima/));
    await waitFor(() => {
      expect(container.querySelector(".st-mood-create")).toBeTruthy();
    });
    expect(getByText("sombrio")).toBeTruthy();
    expect(getByText("inspirador")).toBeTruthy();
    expect(getByText("tranquilo")).toBeTruthy();
    expect(getByText("treino")).toBeTruthy();
    expect(getByText("estudar")).toBeTruthy();
  });

  it("chips expõem seleção e os campos têm rótulo (estsig-2)", async () => {
    const { getByText, findByText, container } = render(() => <Stations />);
    fireEvent.click(await findByText(/Nova station por clima/));
    await waitFor(() => {
      expect(container.querySelector(".st-mood-create")).toBeTruthy();
    });
    const chip = getByText("sombrio");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".st-mood-create__genre")!.getAttribute("aria-label")).toBeTruthy();
    expect(container.querySelector(".st-mood-create__name")!.getAttribute("aria-label")).toBeTruthy();
  });

  it("botao de criar fica desabilitado sem nenhum chip selecionado", async () => {
    const { getByText, findByText, container } = render(() => <Stations />);
    fireEvent.click(await findByText(/Nova station por clima/));
    await waitFor(() => {
      expect(container.querySelector(".st-mood-create")).toBeTruthy();
    });
    const createBtn = getByText("Criar station por clima") as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
  });

  it("selecionar 2 chips habilita o botao e chama libCreateStation com kind mood e query com os tokens", async () => {
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    const { getByText, findByText, container } = render(() => <Stations />);
    fireEvent.click(await findByText(/Nova station por clima/));
    await waitFor(() => {
      expect(container.querySelector(".st-mood-create")).toBeTruthy();
    });
    fireEvent.click(getByText("sombrio"));
    fireEvent.click(getByText("treino"));
    const createBtn = getByText("Criar station por clima") as HTMLButtonElement;
    expect(createBtn.disabled).toBe(false);
    fireEvent.click(createBtn);
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libCreateStation)).toHaveBeenCalled();
    });
    const call = vi.mocked(tauriApi.libCreateStation).mock.calls[0][0];
    expect(call.kind).toBe("mood");
    expect(call.query).toContain("dark");
    expect(call.query).toContain("workout");
  });

  it("genero com '&' (ex: Funk & Soul) e sanitizado pra nao quebrar o bigram do parser Rust", async () => {
    // MoodFilters::parse (Rust) reconhece o genero "Funk & Soul" via bigram
    // "funk soul" (substring sem &). Se a query mandar o "&" cru, o bigram
    // nao bate e os tokens soltos "funk"/"soul" caem no ramo errado
    // (single-token "funk" seta genero pra "Funk Brasileiro" por engano).
    vi.mocked(tauriApi.libListStations).mockImplementation(async () => []);
    const { getByText, findByText, container } = render(() => <Stations />);
    fireEvent.click(await findByText(/Nova station por clima/));
    await waitFor(() => {
      expect(container.querySelector(".st-mood-create")).toBeTruthy();
    });
    fireEvent.click(getByText("sombrio"));
    const genreSelect = container.querySelector(".st-mood-create__genre") as HTMLSelectElement;
    fireEvent.change(genreSelect, { target: { value: "Funk & Soul" } });
    fireEvent.click(getByText("Criar station por clima"));
    await waitFor(() => {
      expect(vi.mocked(tauriApi.libCreateStation)).toHaveBeenCalled();
    });
    const call = vi.mocked(tauriApi.libCreateStation).mock.calls[0][0];
    expect(call.query).not.toContain("&");
    // MoodFilters::parse faz to_lowercase() na query inteira antes de tokenizar
    // — case na origem nao importa pro bigram bater.
    expect(call.query.toLowerCase()).toContain("funk soul");
  });
});

describe("StationCard (reatividade de seedLine e estado armado)", () => {
  it("apagar não dispara o play do card; o botão de tocar dispara (estsig-2)", () => {
    const onResume = vi.fn();
    const { container } = render(() => (
      <StationCard station={MOCK_STATIONS[0]} onResume={onResume} onDelete={() => {}} />
    ));
    const del = container.querySelector(".st-card__delete") as HTMLButtonElement;
    fireEvent.click(del);
    expect(onResume).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector(".st-card__play")!);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledWith("midnight-1");
  });

  it("nenhum controle fica aninhado em outro: tocar e apagar são botões irmãos", () => {
    // Filhos de role=button são apresentacionais: o WebKitGTK não expunha
    // o botão de apagar ao Orca, e o aria-label do card engolia descrição,
    // seeds e contadores (revisão da fase 0, 25/09).
    const { container, getByRole } = render(() => (
      <StationCard station={MOCK_STATIONS[0]} onResume={() => {}} onDelete={() => {}} />
    ));
    const card = container.querySelector(".st-card")!;
    expect(card.getAttribute("role")).toBeNull();
    expect(card.hasAttribute("tabindex")).toBe(false);
    expect(card.hasAttribute("aria-label")).toBe(false);
    const play = getByRole("button", { name: `Tocar station ${MOCK_STATIONS[0].name}` });
    const del = getByRole("button", { name: `Apagar ${MOCK_STATIONS[0].name}` });
    expect(play.contains(del)).toBe(false);
    expect(del.contains(play)).toBe(false);
    // A descrição fica fora do nome do controle e segue legível.
    expect(play.textContent).not.toContain(MOCK_STATIONS[0].desc);
  });

  it("não mostra slot de match vazio quando o backend não preenche match_avg (estsig-13)", () => {
    const st = { ...MOCK_STATIONS[0], stats: { ...MOCK_STATIONS[0].stats, match_avg: null } };
    const { container } = render(() => <StationCard station={st} onResume={() => {}} />);
    const stats = Array.from(container.querySelectorAll(".st-card__stats > span")).map((s) => s.textContent);
    expect(stats).not.toContain("—");
    expect(stats.length).toBe(2);
  });

  it("seed de uma faixa usa singular (motor-v7)", () => {
    const st = { ...MOCK_STATIONS[0], seed_track_ids: ["1"] };
    const { container } = render(() => <StationCard station={st} onResume={() => {}} />);
    expect(container.querySelector(".st-card__seed-line")!.textContent).toBe("1 faixa-semente");
  });

  it("descrição que só repete o nome some; a que acrescenta fica (A10)", () => {
    const repete = { ...MOCK_STATIONS[4], name: "chill · romance", desc: "chill romance", query: "chill romance" };
    const { container, unmount } = render(() => <StationCard station={repete} onResume={() => {}} />);
    expect(container.querySelector(".st-card__desc")).toBeNull();
    expect(container.textContent!.match(/chill/g)!.length).toBe(1);
    unmount();
    const { container: c2 } = render(() => <StationCard station={MOCK_STATIONS[0]} onResume={() => {}} />);
    expect(c2.querySelector(".st-card__desc")!.textContent).toBe(MOCK_STATIONS[0].desc);
  });

  it("nome longo leva o nome inteiro no title do botão (clamp de 2 linhas no CSS)", () => {
    const st = { ...MOCK_STATIONS[0], name: "dark · uplifting · chill · workout · study" };
    const { container } = render(() => <StationCard station={st} onResume={() => {}} />);
    const play = container.querySelector(".st-card__play")!;
    expect(play.getAttribute("title")).toBe(st.name);
    expect(play.querySelector(".st-card__name-text")!.textContent).toBe(st.name);
  });

  it("botao de apagar exige confirmacao e nao dispara o play do card", () => {
    // O card inteiro e clicavel (onResume). O delete e destrutivo, entao
    // pede 2 cliques (arma -> confirma) e nunca pode vazar o clique pro card.
    const onDelete = vi.fn();
    const onResume = vi.fn();
    const { container } = render(() => (
      <StationCard
        station={MOCK_STATIONS[0]}
        onResume={onResume}
        onDelete={onDelete}
      />
    ));
    const btn = container.querySelector(".st-card__delete") as HTMLButtonElement;
    expect(btn).toBeTruthy();

    fireEvent.click(btn);
    expect(onDelete).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
    expect(btn.classList.contains("is-armed")).toBe(true);

    fireEvent.click(btn);
    expect(onDelete).toHaveBeenCalledWith("midnight-1");
    expect(onResume).not.toHaveBeenCalled();
  });

  it("armar o delete e depois trocar a station sob a mesma instancia nao apaga a errada", () => {
    // O <For> do grid nao e keyed: a mesma instancia recebe outra station
    // quando a lista muda (o refetch pos-delete faz isso). Se o estado armado
    // fosse um booleano, o clique seguinte apagaria a station nova.
    const onDelete = vi.fn();
    const [st, setSt] = createSignal<Station>(MOCK_STATIONS[0]);
    const { container } = render(() => (
      <StationCard station={st()} onResume={() => {}} onDelete={onDelete} />
    ));
    const btn = container.querySelector(".st-card__delete") as HTMLButtonElement;
    fireEvent.click(btn); // arma a station 0
    expect(btn.classList.contains("is-armed")).toBe(true);

    setSt(MOCK_STATIONS[1]); // outra station sob a MESMA instancia
    expect(btn.classList.contains("is-armed")).toBe(false);

    fireEvent.click(btn); // primeiro clique na nova: so arma, nao apaga
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(btn);
    expect(onDelete).toHaveBeenCalledWith(MOCK_STATIONS[1].id);
  });

  it("seedLine re-deriva quando a station muda de kind", () => {
    const [st, setSt] = createSignal<Station>(MOCK_STATIONS[0]); // seed, 3 tracks
    const { container } = render(() => (
      <StationCard station={st()} onResume={() => {}} />
    ));
    expect(container.querySelector(".st-card__seed-line")!.textContent).toBe("3 faixas-semente");
    setSt(MOCK_STATIONS[4]); // mood: a linha de semente não existe
    expect(container.querySelector(".st-card__seed-line")).toBeNull();
  });
});
