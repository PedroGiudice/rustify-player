/* ============================================================
   Crate.test.tsx — Testes da view Crate (busca + download Soulseek).

   Cobre a lista de testes da spec §9 (frontend): linha por
   ResultGroup; owned mostra Tocar e não Baixar; sem suggested_dest
   abre o seletor em vez de baixar; Enter dispara busca e digitar
   não dispara; banner de cooldown + force; evento slsk-jobs
   transiciona a linha pra ready; override de destino na toolbar
   propaga + persiste; poll para no onCleanup.
   ============================================================ */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, cleanup, fireEvent, waitFor, screen, within } from "@solidjs/testing-library";
import type { ResultGroup, SearchSnapshot, DownloadJob, Track, FolderPlaylist, ScResult } from "../tauri";

vi.mock("../components/PlayerBar", () => ({ playTrack: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => undefined) }));

vi.mock("../tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tauri")>();
  return {
    ...actual,
    slskStatus: vi.fn(async () => ({
      reachable: true,
      logged_in: true,
      network_connected: true,
      message: "conectado",
    })),
    slskSearch: vi.fn(async () => "srch1"),
    slskResults: vi.fn(async () => EMPTY_SNAPSHOT),
    slskCancelSearch: vi.fn(async () => undefined),
    slskDedupProbe: vi.fn(async () => [] as Track[]),
    slskDownload: vi.fn(async () => "job1"),
    slskJobs: vi.fn(async () => [] as DownloadJob[]),
    slskTryOtherSource: vi.fn(async () => "job1"),
    slskCancel: vi.fn(async () => undefined),
    slskClearFinished: vi.fn(async () => 0),
    onSlskJobs: vi.fn(async (_cb: (jobs: DownloadJob[]) => void) => () => {}),
    libListFolders: vi.fn(async () => [] as FolderPlaylist[]),
    libGetTracksByIds: vi.fn(async () => [] as Track[]),
    crateScSearch: vi.fn(async () => []),
    crateScResolve: vi.fn(async () => undefined),
    crateScProbe: vi.fn(async () => undefined),
    crateScArtwork: vi.fn(async () => "data:image/jpeg;base64,AA=="),
    crateDownload: vi.fn(async () => "job-sc"),
    crateSourcesStatus: vi.fn(async () => ({ soundcloud: "token_ok", ffmpeg: true, uv: true, bandcamp_identity: false, tidal: "token_ok" })),
    crateTidalJobs: vi.fn(async () => ({ jobs: [], pastas: [] })),
    crateTidalEnqueue: vi.fn(async () => "tidal-job-1"),
    crateTidalResend: vi.fn(async () => "tidal-job-1"),
    crateTidalSearch: vi.fn(async (q: string) => ({ q, top: null, faixas: [], albuns: [], artistas: [], playlists: [] })),
    libGetTracks: vi.fn(async () => [] as Track[]),
  };
});

import * as tauriApi from "../tauri";
import * as opener from "@tauri-apps/plugin-opener";
import { __resetForTests } from "../store/crate";
import { navigate } from "../router";
import Crate from "./Crate";
import { pushEscLayer } from "../lib/escLayers";

const EMPTY_SNAPSHOT: SearchSnapshot = {
  state: "empty",
  elapsed_ms: 100,
  responses_seen: 0,
  groups: [],
  note: null,
};

function candidate(overrides: Partial<import("../tauri").Candidate> = {}): import("../tauri").Candidate {
  return {
    id: "cand1",
    username: "peer_a",
    filename: "VARIETY\\Artist\\Album\\01 - Artist - Sicko Mode.flac",
    directory: "VARIETY\\Artist\\Album",
    size: 30_000_000,
    bit_depth: 16,
    sample_rate: 44_100,
    bit_rate: 900,
    length_secs: 312,
    free_slot: true,
    upload_speed: 800_000,
    queue_length: 0,
    score: 100,
    warn: null,
    ...overrides,
  };
}

function group(overrides: Partial<ResultGroup> = {}): ResultGroup {
  return {
    group_key: "artistsicko mode62",
    display_title: "Sicko Mode",
    display_artist: "Travis Scott",
    album_hint: "ASTROWORLD",
    duration_secs: 312,
    quality_label: "FLAC 16/44",
    owned: null,
    suggested_dest: null,
    best: candidate(),
    alternates: [candidate({ id: "cand2", username: "peer_b" })],
    ...overrides,
  };
}

function snapshot(groups: ResultGroup[], state: SearchSnapshot["state"] = "done"): SearchSnapshot {
  return { state, elapsed_ms: 500, responses_seen: groups.length, groups, note: null };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(tauriApi.slskStatus).mockResolvedValue({
    reachable: true,
    logged_in: true,
    network_connected: true,
    message: "conectado",
  });
  vi.mocked(tauriApi.slskSearch).mockResolvedValue("srch1");
  vi.mocked(tauriApi.slskResults).mockResolvedValue(EMPTY_SNAPSHOT);
  vi.mocked(tauriApi.slskDedupProbe).mockResolvedValue([]);
  vi.mocked(tauriApi.slskJobs).mockResolvedValue([]);
  vi.mocked(tauriApi.onSlskJobs).mockImplementation(async () => () => {});
  vi.mocked(tauriApi.libListFolders).mockResolvedValue([]);
  vi.mocked(opener.revealItemInDir).mockResolvedValue(undefined);
  vi.mocked(tauriApi.crateScSearch).mockResolvedValue([]);
  vi.mocked(tauriApi.crateScProbe).mockReset();
  vi.mocked(tauriApi.crateScArtwork).mockResolvedValue("data:image/jpeg;base64,AA==");
  vi.mocked(tauriApi.crateDownload).mockResolvedValue("job-sc");
  vi.mocked(tauriApi.crateTidalJobs).mockResolvedValue({ jobs: [], pastas: [] });
  vi.mocked(tauriApi.crateSourcesStatus).mockResolvedValue({
    soundcloud: "token_ok", ffmpeg: true, uv: true, bandcamp_identity: false, tidal: "token_ok",
  });
  localStorage.clear();
  __resetForTests();
});

afterEach(() => {
  cleanup();
});

function dlJob(id: string, state: DownloadJob["state"], extra: Partial<DownloadJob> = {}): DownloadJob {
  return {
    job_id: id,
    source: {
      kind: "soulseek",
      username: "peer_a",
      remote_filename: "VARIETY\\Artist\\Album\\01 - Artist - Sicko Mode.flac",
      size: 30_000_000,
    },
    meta: { artist: "", title: "", album: "", year: null, label: null },
    artwork_url: null,
    format_in: null,
    tracks: 1,
    display: "Sicko Mode",
    dest_playlist: "Rap & Hip-Hop",
    state,
    quality_label: "FLAC 16/44",
    alternates: [],
    tried_source_ids: [],
    created_at: 0,
    attempt: 1,
    ...extra,
  };
}

async function searchAndRender(groups: ResultGroup[], query = "sicko mode") {
  // Objeto NOVO a cada chamada, como o IPC real (slsk_results clona o
  // snapshot): devolver sempre o mesmo objeto mascarava o remount das
  // linhas a cada poll (crate-1).
  vi.mocked(tauriApi.slskResults).mockImplementation(async () => snapshot(structuredClone(groups)));
  const utils = render(() => <Crate />);
  const input = utils.container.querySelector(".coll-search input") as HTMLInputElement;
  fireEvent.input(input, { target: { value: query } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => {
    expect(utils.container.querySelectorAll(".crate-row").length).toBe(groups.length);
  });
  return utils;
}

describe("Crate — resultados de busca", () => {
  it("renderiza uma linha por ResultGroup, com badge de formato e chip de fontes", async () => {
    const { container } = await searchAndRender([group(), group({ group_key: "k2", display_title: "R.I.P. Screw" })]);
    const rows = container.querySelectorAll(".crate-row");
    expect(rows.length).toBe(2);
    expect(rows[0].querySelector(".crate-badge")?.textContent).toContain("FLAC 16/44");
    expect(rows[0].querySelector(".crate-row__sources")?.textContent).toContain("2 fontes");
  });

  it("linha owned mostra 'no acervo' + Tocar, e não mostra Baixar", async () => {
    const owned = group({
      owned: { track_id: "77", title: "Sicko Mode", artist: "Travis Scott" },
    });
    const { container } = await searchAndRender([owned]);
    const row = container.querySelector(".crate-row")!;
    expect(row.textContent).toContain("no acervo");
    const buttons = Array.from(row.querySelectorAll("button")).map((b) => b.textContent ?? "");
    expect(buttons.some((t) => t.includes("Tocar"))).toBe(true);
    expect(buttons.some((t) => t.includes("Baixar"))).toBe(false);
  });

  it("linha sem suggested_dest mostra 'escolher' e clicar em Baixar abre o seletor em vez de chamar slskDownload", async () => {
    const g = group({ suggested_dest: null });
    const { container } = await searchAndRender([g]);
    const row = container.querySelector(".crate-row")!;
    expect(row.textContent).toContain("escolher");
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    expect(tauriApi.slskDownload).not.toHaveBeenCalled();
    // o seletor abriu — as opções de pasta (mesmo vazias aqui) ficam visíveis
    expect(row.querySelector(".crate-dest__menu")).toBeTruthy();
  });

  it("linha com suggested_dest chama slskDownload ao clicar Baixar", async () => {
    const g = group({ suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g]);
    const row = container.querySelector(".crate-row")!;
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    await waitFor(() => {
      expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", g.group_key, g.best.id, "Rap & Hip-Hop");
    });
  });
});

describe("Crate — busca nunca dispara on-input", () => {
  it("Enter dispara slskSearch; digitar não dispara", async () => {
    const { container } = render(() => <Crate />);
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    expect(tauriApi.slskSearch).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(tauriApi.slskSearch).toHaveBeenCalledWith("sicko mode", false);
    });
  });
});

describe("Crate — busca em voo (crate-8)", () => {
  function runningSnapshot(over: Partial<SearchSnapshot> = {}): SearchSnapshot {
    return { ...snapshot([group()], "running"), responses_seen: 7, elapsed_ms: 12_500, ...over };
  }

  async function startSearch() {
    const utils = render(() => <Crate />);
    const input = utils.container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(utils.container.querySelectorAll(".crate-row").length).toBeGreaterThan(0));
    return { ...utils, input };
  }

  it("Enter no campo durante a busca não cancela nem reinicia a busca em voo; o campo fica somente leitura", async () => {
    vi.mocked(tauriApi.slskResults).mockImplementation(async () => runningSnapshot());
    const { input } = await startSearch();
    expect(input.readOnly).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    await new Promise((r) => setTimeout(r, 0));
    expect(tauriApi.slskSearch).toHaveBeenCalledTimes(1);
    expect(tauriApi.slskCancelSearch).not.toHaveBeenCalled();
  });

  it("nova busca recusada pelo pacer não cancela a anterior; aceita, cancela a anterior", async () => {
    vi.mocked(tauriApi.slskResults).mockImplementation(async () => snapshot([group()], "done"));
    vi.mocked(tauriApi.slskSearch).mockResolvedValueOnce("srch1");
    const { input } = await startSearch();
    expect(input.readOnly).toBe(false);

    vi.mocked(tauriApi.slskSearch).mockRejectedValueOnce("cooldown:3");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(tauriApi.slskSearch).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(tauriApi.slskCancelSearch).not.toHaveBeenCalled();

    vi.mocked(tauriApi.slskSearch).mockResolvedValueOnce("srch2");
    // espera o countdown do botão não importa: Enter no campo chama o backend,
    // e é o backend (pacer) quem decide.
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(tauriApi.slskCancelSearch).toHaveBeenCalledWith("srch1"));
  });

  it("durante a busca o cabeçalho mostra respostas e a barra contra a janela de 25 s, não 'Resultados · 0 faixas'", async () => {
    vi.mocked(tauriApi.slskResults).mockImplementation(async () => runningSnapshot({ groups: [] }));
    const { container } = render(() => <Crate />);
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(container.querySelector(".crate-list-head")).toBeTruthy());
    await waitFor(() => expect(container.querySelector(".crate-list-head h2")!.textContent).toContain("7"));
    const head = container.querySelector(".crate-list-head")!;
    const text = (head.textContent ?? "").replace(/ /g, " ");
    expect(text).toContain("Buscando");
    expect(text).toContain("7 respostas");
    expect(text).not.toContain("faixas");
    const bar = head.querySelector(".crate-prog i") as HTMLElement;
    expect(bar.style.transform).toBe("scaleX(0.5)");
  });
});

describe("Crate — cooldown", () => {
  // v1.1: os dois canais são visualmente distintos — min-interval
  // (Err "cooldown:N") vira countdown NO BOTÃO, sem banner; rede fria
  // (Err "cold:N") é a única que abre o banner âmbar.
  it("Err('cooldown:4') vira countdown no botão, sem banner", async () => {
    vi.mocked(tauriApi.slskSearch).mockRejectedValueOnce("cooldown:4");
    const { container } = render(() => <Crate />);
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const btn = container.querySelector(".crate-btn-search") as HTMLButtonElement;
    await waitFor(() => {
      expect(btn.getAttribute("data-cooldown")).toBe("true");
    });
    expect(btn.textContent).toContain("4 s");
    expect(container.querySelector(".crate-banner")).toBeFalsy();
  });

  it("Err('cold:540') mostra banner e '[Buscar mesmo assim]' força reenvio", async () => {
    vi.mocked(tauriApi.slskSearch).mockRejectedValueOnce("cold:540");
    const { container, getByText } = render(() => <Crate />);
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(container.querySelector(".crate-banner")).toBeTruthy();
    });
    expect(container.querySelector(".crate-banner")!.textContent).toContain("rede Soulseek");
    fireEvent.click(getByText(/Buscar mesmo assim/));
    await waitFor(() => {
      expect(tauriApi.slskSearch).toHaveBeenCalledWith("sicko mode", true);
    });
  });
});

describe("Crate — erros aparecem na tela (crate-6)", () => {
  const alertText = (c: HTMLElement) => c.querySelector('[role="alert"]')?.textContent ?? "";

  async function searchWithRejection(err: string) {
    vi.mocked(tauriApi.slskSearch).mockRejectedValueOnce(err);
    const utils = render(() => <Crate />);
    const input = utils.container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(utils.container.querySelector('[role="alert"]')).toBeTruthy());
    return utils;
  }

  it("busca recusada pelo limite horário (busy) explica o limite", async () => {
    const { container } = await searchWithRejection("busy");
    expect(alertText(container)).toContain("40 buscas por hora");
  });

  it("busca que falha por timeout do coordinator mostra o motivo em português", async () => {
    const { container } = await searchWithRejection("coordinator não respondeu a tempo");
    expect(alertText(container)).toContain("não respondeu a tempo");
  });

  it("falha ao baixar aparece na tela, e Fechar some com o aviso", async () => {
    vi.mocked(tauriApi.slskDownload).mockRejectedValueOnce("destino de playlist inválido");
    const { container, getByText } = await searchAndRender([group({ suggested_dest: "Rap & Hip-Hop" })]);
    const baixar = Array.from(container.querySelectorAll(".crate-row button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => expect(alertText(container)).toContain("Não consegui baixar"));
    expect(alertText(container)).toContain("nome de playlist inválido");
    fireEvent.click(getByText("Fechar"));
    expect(container.querySelector('[role="alert"]')).toBeFalsy();
  });

  async function searchWithFailedJob(extra: Partial<DownloadJob>) {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const utils = await searchAndRender([group({ suggested_dest: "Rap & Hip-Hop" })]);
    const baixar = Array.from(utils.container.querySelectorAll(".crate-row button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => expect(emit).not.toBeNull());
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalled());
    emit!([dlJob("job1", { kind: "failed", reason: "peer recusou", retryable: true }, extra)]);
    await waitFor(() => {
      expect(utils.container.querySelector(".crate-row")!.getAttribute("data-state")).toBe("failed");
    });
    return utils;
  }

  const trocarFonte = (scope: Element) =>
    Array.from(scope.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes("Trocar fonte"));

  it("'Trocar fonte' some quando não há fonte não tentada (na busca e na Fila)", async () => {
    const { container, getByText } = await searchWithFailedJob({
      alternates: [candidate({ id: "cand2", username: "peer_b" })],
      tried_source_ids: ["cand2"],
    });
    expect(trocarFonte(container.querySelector(".crate-row")!)).toBeUndefined();
    fireEvent.click(getByText(/^Fila/));
    await waitFor(() => expect(container.querySelector(".crate-job")).toBeTruthy());
    expect(trocarFonte(container.querySelector(".crate-job")!)).toBeUndefined();
  });

  it("'Trocar fonte' com fonte disponível chama o backend e mostra o erro se ele recusar", async () => {
    vi.mocked(tauriApi.slskTryOtherSource).mockRejectedValueOnce(
      "job em estado que não aceita troca de fonte agora",
    );
    const { container } = await searchWithFailedJob({
      alternates: [candidate({ id: "cand2", username: "peer_b" })],
      tried_source_ids: [],
    });
    const btn = trocarFonte(container.querySelector(".crate-row")!)!;
    expect(btn).toBeTruthy();
    fireEvent.click(btn);
    await waitFor(() => expect(alertText(container)).toContain("Não consegui trocar a fonte"));
    expect(tauriApi.slskTryOtherSource).toHaveBeenCalledWith("job1");
  });
});

describe("Crate — fontes com download já existente (crate-16)", () => {
  const cand1 = () => candidate({ id: "cand1", username: "peer_a", filename: "A\\01 - Sicko Mode.flac" });
  const cand2 = () => candidate({ id: "cand2", username: "peer_b", filename: "B\\01 - Sicko Mode.flac" });
  const cand3 = () => candidate({ id: "cand3", username: "peer_c", filename: "C\\01 - Sicko Mode.flac" });

  async function withJob(state: DownloadJob["state"], extra: Partial<DownloadJob>) {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const utils = await searchAndRender([
      group({ suggested_dest: "Rap & Hip-Hop", best: cand1(), alternates: [cand2(), cand3()] }),
    ]);
    const baixar = Array.from(utils.container.querySelectorAll(".crate-row button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(emit).not.toBeNull());
    emit!([dlJob("job1", state, extra)]);
    await waitFor(() => {
      expect(utils.container.querySelector(".crate-row")!.getAttribute("data-state")).toBe(state.kind);
    });
    fireEvent.click(utils.container.querySelector(".crate-row__sources")!);
    const srcRow = (peer: string) =>
      Array.from(utils.container.querySelectorAll(".crate-src")).find(
        (r) => r.querySelector(".nm")?.textContent === peer,
      )!;
    return { ...utils, srcRow };
  }

  it("com download em andamento, 'Usar' fica desabilitado e as fontes em uso e já tentadas aparecem marcadas", async () => {
    // Trocou de fonte duas vezes: peer_b já tentado, peer_c servindo agora.
    const { container, srcRow } = await withJob(
      { kind: "downloading", pct: 30, bps: 1_000_000, eta_s: 20 },
      {
        source: { kind: "soulseek", username: "peer_c", remote_filename: "C\\01 - Sicko Mode.flac", size: 30_000_000 },
        alternates: [cand2(), cand3()],
        tried_source_ids: ["cand2", "cand3"],
      },
    );
    const uses = Array.from(container.querySelectorAll(".crate-src .crate-btn")) as HTMLButtonElement[];
    expect(uses.length).toBe(3);
    expect(uses.every((b) => b.disabled)).toBe(true);
    uses.forEach((b) => fireEvent.click(b));
    expect(tauriApi.slskDownload).toHaveBeenCalledTimes(1);

    expect(srcRow("peer_c").textContent).toContain("em uso");
    expect(srcRow("peer_b").textContent).toContain("tentada");
    expect(srcRow("peer_b").textContent).not.toContain("em uso");
  });

  it("com o download terminado em falha, 'Usar' volta a funcionar e a fonte que falhou fica marcada", async () => {
    const { srcRow } = await withJob(
      { kind: "failed", reason: "peer recusou", retryable: true },
      {
        source: { kind: "soulseek", username: "peer_a", remote_filename: "A\\01 - Sicko Mode.flac", size: 30_000_000 },
        alternates: [cand2(), cand3()],
      },
    );
    expect(srcRow("peer_a").textContent).toContain("tentada");
    const use = srcRow("peer_b").querySelector(".crate-btn") as HTMLButtonElement;
    expect(use.disabled).toBe(false);
    fireEvent.click(use);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalledTimes(2));
    expect(tauriApi.slskDownload).toHaveBeenLastCalledWith("srch1", group().group_key, "cand2", "Rap & Hip-Hop");
  });
});

describe("Crate — banner 'Já tem no acervo' (crate-v4)", () => {
  function track(title: string, artist = "Travis Scott", album = "ASTROWORLD"): Track {
    return {
      id: `t-${title}`,
      title,
      artist_name: artist,
      album_title: album,
      album_cover_path: null,
      album_year: 2018,
      duration_ms: 300_000,
      path: `/music/${title}.flac`,
      lrc_path: null,
    };
  }

  async function searchWithProbe(query: string, probe: Track[]) {
    vi.mocked(tauriApi.slskDedupProbe).mockResolvedValue(probe);
    const utils = await searchAndRender([group()], query);
    await waitFor(() => expect(tauriApi.slskDedupProbe).toHaveBeenCalledWith(query));
    await new Promise((r) => setTimeout(r, 0));
    return utils;
  }

  const mintBanner = (c: HTMLElement) => c.querySelector('.crate-banner[data-tone="mint"]');

  it("busca por artista/álbum não afirma posse de outra faixa do mesmo artista", async () => {
    const { container } = await searchWithProbe("travis scott astroworld", [track("Stargazing")]);
    expect(mintBanner(container)).toBeFalsy();
  });

  it("aponta a faixa cujo título está na busca, mesmo que não seja o primeiro resultado do acervo", async () => {
    const { container } = await searchWithProbe("travis scott sicko mode", [
      track("Stargazing"),
      track("SICKO MODE (feat. Drake)"),
    ]);
    await waitFor(() => expect(mintBanner(container)).toBeTruthy());
    expect(mintBanner(container)!.textContent).toContain("SICKO MODE");
  });

  it("compara sem acento e sem caixa", async () => {
    const { container } = await searchWithProbe("tim maia nao quero dinheiro", [
      track("Não Quero Dinheiro (Só Quero Amar)", "Tim Maia", "Tim Maia 1971"),
    ]);
    await waitFor(() => expect(mintBanner(container)).toBeTruthy());
  });
});

describe("Crate — evento slsk-jobs", () => {
  it("transiciona a linha para ready e habilita ▸ Tocar", async () => {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const g = group({ suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g]);
    const row = container.querySelector(".crate-row")!;
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalled());
    await waitFor(() => expect(emit).not.toBeNull());

    emit!([
      {
        job_id: "job1",
        source: { kind: "soulseek", username: "peer_a", remote_filename: g.best.filename, size: g.best.size },
        meta: { artist: "", title: "", album: "", year: null, label: null },
        artwork_url: null,
        format_in: null,
        tracks: 1,
        display: "Sicko Mode",
        dest_playlist: "Rap & Hip-Hop",
        state: { kind: "ready", track_id: "999" },
        quality_label: "FLAC 16/44",
        alternates: [],
        tried_source_ids: [],
        created_at: 0,
        attempt: 1,
      },
    ]);

    await waitFor(() => {
      expect(container.querySelector(".crate-row")!.getAttribute("data-state")).toBe("ready");
    });
    const buttons = Array.from(row.querySelectorAll("button")).map((b) => b.textContent ?? "");
    expect(buttons.some((t) => t.includes("Tocar"))).toBe(true);
  });

  it("linha pronta (B8): diz que está no acervo, o veredito do portão espectral e a pasta; Tocar é a ação da linha", async () => {
    vi.mocked(tauriApi.libGetTracksByIds).mockResolvedValue([
      { id: "777", title: "Sicko Mode", artist_name: "Travis Scott", album_title: null, album_cover_path: null, album_year: null, duration_ms: 0, path: "", lrc_path: null, quality_class: "sem_corte" } as Track,
    ]);
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => { emit = cb; return () => {}; });
    const g = group({ suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g]);
    const baixar = Array.from(container.querySelector(".crate-row")!.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalled());
    await waitFor(() => expect(emit).not.toBeNull());
    emit!([{
      job_id: "job1",
      source: { kind: "soulseek", username: "peer_a", remote_filename: g.best.filename, size: g.best.size },
      meta: { artist: "", title: "", album: "", year: null, label: null },
      artwork_url: null, format_in: null, tracks: 1, display: "Sicko Mode",
      dest_playlist: "Rap & Hip-Hop",
      state: { kind: "ready", track_id: "777" },
      quality_label: "FLAC 16/44", alternates: [], tried_source_ids: [], created_at: 0, attempt: 1,
    }]);
    const row = await waitFor(() => {
      const r = container.querySelector<HTMLElement>(".crate-row[data-state=ready]");
      expect(r).toBeTruthy();
      return r!;
    });
    await waitFor(() => expect(row.textContent).toContain("conferida, sem corte"));
    expect(row.textContent).toContain("no acervo");
    expect(row.textContent).toContain("em Rap & Hip-Hop");
    // A11: a ação da linha é secundária e vira primária só na linha
    // selecionada (crate-btn--lead + data-focus, regra do CSS).
    const tocar = within(row).getByRole("button", { name: /Tocar/ });
    expect(tocar.classList.contains("crate-btn--lead")).toBe(true);
    expect(tocar.classList.contains("crate-btn--primary")).toBe(false);
  });
});

describe("Crate — Abrir pasta (estado manual, plugin-opener)", () => {
  async function downloadIntoManual() {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const g = group({ suggested_dest: "Rap & Hip-Hop" });
    const utils = await searchAndRender([g]);
    const row = utils.container.querySelector(".crate-row")!;
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalled());
    await waitFor(() => expect(emit).not.toBeNull());

    emit!([
      {
        job_id: "job1",
        source: { kind: "soulseek", username: "peer_a", remote_filename: g.best.filename, size: g.best.size },
        meta: { artist: "", title: "", album: "", year: null, label: null },
        artwork_url: null,
        format_in: null,
        tracks: 1,
        display: "Sicko Mode",
        dest_playlist: "Rap & Hip-Hop",
        state: { kind: "manual", path: "/home/cmr-auto/slskd_dados/downloads", why: "basename não bateu" },
        quality_label: "FLAC 16/44",
        alternates: [],
        tried_source_ids: [],
        created_at: 0,
        attempt: 1,
      },
    ]);
    await waitFor(() => {
      expect(utils.container.querySelector(".crate-row")!.getAttribute("data-state")).toBe("manual");
    });
    return utils;
  }

  it("clicar em '[Abrir pasta]' chama revealItemInDir com o path do job", async () => {
    const { container } = await downloadIntoManual();
    const row = container.querySelector(".crate-row")!;
    const openBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Abrir pasta"),
    )!;
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(opener.revealItemInDir).toHaveBeenCalledWith("/home/cmr-auto/slskd_dados/downloads");
    });
  });

  it("se revealItemInDir falhar, cai no fallback de copiar o caminho pro clipboard", async () => {
    vi.mocked(opener.revealItemInDir).mockRejectedValueOnce(new Error("unsupported"));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const { container } = await downloadIntoManual();
    const row = container.querySelector(".crate-row")!;
    const openBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Abrir pasta"),
    )!;
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("/home/cmr-auto/slskd_dados/downloads");
    });
  });
});

describe("Crate — destino: override da toolbar", () => {
  it("propaga para todas as linhas e persiste em kv-crate-dest", async () => {
    vi.mocked(tauriApi.libListFolders).mockResolvedValue([
      { name: "Rap & Hip-Hop", track_count: 10, cover_path: null, cover_paths: [] },
      { name: "Rock", track_count: 5, cover_path: null, cover_paths: [] },
    ]);
    const groups = [group({ group_key: "k1" }), group({ group_key: "k2", display_title: "R.I.P. Screw" })];
    const { container } = await searchAndRender(groups);

    const toolbar = container.querySelector(".crate-toolbar")!;
    const toolbarDestBtn = toolbar.querySelector(".crate-dest__btn") as HTMLButtonElement;
    fireEvent.click(toolbarDestBtn);
    await waitFor(() => {
      expect(toolbar.querySelector(".crate-dest__menu")).toBeTruthy();
    });
    const opt = Array.from(toolbar.querySelectorAll(".crate-dest__opt")).find(
      (b) => (b.textContent ?? "").includes("Rap & Hip-Hop"),
    ) as HTMLButtonElement;
    fireEvent.click(opt);

    await waitFor(() => {
      expect(localStorage.getItem("kv-crate-dest")).toBe("Rap & Hip-Hop");
    });
    const rows = container.querySelectorAll(".crate-row");
    rows.forEach((row) => {
      expect(row.textContent).toContain("Rap & Hip-Hop");
    });
  });
});

describe("Crate — destino escolhido na linha", () => {
  it("vence o destino da toolbar: o chip mostra a escolha e o download vai para ela", async () => {
    // Handoff v1.1: o chip da linha "herda o destino global até ser trocado
    // na própria linha". Antes a toolbar vencia em silêncio, com o chip
    // pintado de override mas mostrando a pasta da toolbar (crate-3).
    vi.mocked(tauriApi.libListFolders).mockResolvedValue([
      { name: "Rap & Hip-Hop", track_count: 10, cover_path: null, cover_paths: [] },
      { name: "Rock", track_count: 5, cover_path: null, cover_paths: [] },
    ]);
    const g = group({ group_key: "k1" });
    const { container } = await searchAndRender([g]);
    const pick = (scope: Element, name: string) => {
      fireEvent.click(scope.querySelector(".crate-dest__btn")!);
      const opt = Array.from(scope.querySelectorAll(".crate-dest__opt")).find((b) =>
        (b.textContent ?? "").includes(name),
      ) as HTMLButtonElement;
      fireEvent.click(opt);
    };
    await waitFor(() => expect(tauriApi.libListFolders).toHaveBeenCalled());
    pick(container.querySelector(".crate-toolbar")!, "Rap & Hip-Hop");
    const row = container.querySelector(".crate-row")!;
    pick(row, "Rock");

    const chip = row.querySelector(".crate-dest__btn")!;
    expect(chip.textContent).toContain("Rock");
    expect(chip.getAttribute("data-override")).toBe("true");
    const baixar = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => {
      expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", "k1", g.best.id, "Rock");
    });
  });
});

describe("Crate — seletor de destino se comporta como popover", () => {
  const FOLDERS = [
    { name: "Rap & Hip-Hop", track_count: 10, cover_path: null, cover_paths: [] },
    { name: "Rock", track_count: 5, cover_path: null, cover_paths: [] },
  ];

  async function openRowMenu() {
    vi.mocked(tauriApi.libListFolders).mockResolvedValue(FOLDERS);
    const utils = await searchAndRender([group({ suggested_dest: "Rock" })]);
    const chip = utils.container.querySelector(".crate-row .crate-dest__btn") as HTMLButtonElement;
    expect(chip.getAttribute("aria-haspopup")).toBe("true");
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chip);
    expect(utils.container.querySelector(".crate-row .crate-dest__menu")).toBeTruthy();
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    return { ...utils, chip };
  }

  it("clique fora fecha; clique dentro do menu não fecha", async () => {
    const { container } = await openRowMenu();
    fireEvent.mouseDown(container.querySelector(".crate-dest__menu")!);
    expect(container.querySelector(".crate-dest__menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(container.querySelector(".crate-dest__menu")).toBeFalsy();
  });

  it("Esc fecha", async () => {
    const { container } = await openRowMenu();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(container.querySelector(".crate-dest__menu")).toBeFalsy();
  });

  it("Esc no campo de busca com o Tweaks aberto só tira o foco do campo", async () => {
    let tweaksClosed = 0;
    const pop = pushEscLayer(() => { tweaksClosed++; pop(); });
    try {
      const { container } = await searchAndRender([group()]);
      const input = container.querySelector(".coll-search input") as HTMLInputElement;
      input.focus();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(document.activeElement).not.toBe(input);
      expect(tweaksClosed).toBe(0);
    } finally {
      pop();
    }
  });

  it("Esc com o Tweaks aberto por baixo fecha o seletor e o painel espera o próximo", async () => {
    // O Tweaks abre antes: na pilha de lib/escLayers ele fica embaixo.
    let tweaksClosed = 0;
    const pop = pushEscLayer(() => { tweaksClosed++; pop(); });
    try {
      const { container } = await openRowMenu();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(container.querySelector(".crate-dest__menu")).toBeFalsy();
      expect(tweaksClosed).toBe(0);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(tweaksClosed).toBe(1);
    } finally {
      pop();
    }
  });

  it("um aberto por vez: abrir o da toolbar fecha o da linha", async () => {
    const { container } = await openRowMenu();
    const toolbarChip = container.querySelector(".crate-toolbar .crate-dest__btn") as HTMLButtonElement;
    fireEvent.mouseDown(toolbarChip);
    fireEvent.click(toolbarChip);
    const menus = container.querySelectorAll(".crate-dest__menu");
    expect(menus.length).toBe(1);
    expect(container.querySelector(".crate-toolbar .crate-dest__menu")).toBeTruthy();
  });
});

describe("Crate — destino: precedência (regressão IM-D1)", () => {
  // Bug: destOverride() era semeado com loadLastDest() no mount, promovendo
  // o nível 3 (último destino usado) a nível 1 (override da toolbar) —
  // suggested_dest (nível 2, artista já no acervo) nunca vencia. Nenhum
  // teste anterior combinava kv-crate-dest preenchido com suggested_dest
  // divergente (o teste de override da toolbar acima SETA o override de
  // propósito, o que mascarava o bug).
  it("kv-crate-dest preenchido não vira override — suggested_dest ainda vence sem toque na toolbar", async () => {
    localStorage.setItem("kv-crate-dest", "Trance");
    const g = group({ group_key: "k1", suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g]);

    // Toolbar não deve mostrar o kv-crate-dest como se fosse override ativo.
    const toolbarBtn = container.querySelector(".crate-toolbar .crate-dest__btn")!;
    expect(toolbarBtn.textContent).not.toContain("Trance");
    expect(container.querySelector(".crate-toolbar .crate-dest__clear")).toBeFalsy();

    const row = container.querySelector(".crate-row")!;
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    await waitFor(() => {
      expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", g.group_key, g.best.id, "Rap & Hip-Hop");
    });
  });

  it("kv-crate-dest preenchido resolve como fallback quando não há suggested_dest", async () => {
    localStorage.setItem("kv-crate-dest", "Trance");
    const g = group({ group_key: "k2", suggested_dest: null });
    const { container } = await searchAndRender([g]);

    const row = container.querySelector(".crate-row")!;
    expect(row.textContent).toContain("Trance");
    const baixarBtn = Array.from(row.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixarBtn);
    await waitFor(() => {
      expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", g.group_key, g.best.id, "Trance");
    });
  });
});

describe("Crate — poll de resultados", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clearInterval é chamado no onCleanup", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const { unmount } = render(() => <Crate />);
    unmount();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  async function searchWithFakeTimers(results: () => SearchSnapshot) {
    vi.useFakeTimers();
    vi.mocked(tauriApi.slskResults).mockImplementation(async () => results());
    const utils = render(() => <Crate />);
    const input = utils.container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "sicko mode" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.advanceTimersByTimeAsync(0);
    return utils;
  }

  it("para de pollar slskResults quando a busca sai de running", async () => {
    const { container } = await searchWithFakeTimers(() => snapshot([group()], "done"));
    expect(container.querySelectorAll(".crate-row").length).toBe(1);
    const calls = vi.mocked(tauriApi.slskResults).mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.mocked(tauriApi.slskResults).mock.calls.length).toBe(calls);
  });

  it("enquanto running, snapshot novo a cada poll não recria a linha nem fecha o seletor de destino", async () => {
    const { container } = await searchWithFakeTimers(() =>
      snapshot([group({ suggested_dest: null })], "running"),
    );
    const wrap = container.querySelector(".crate-row-wrap")!;
    fireEvent.click(wrap.querySelector(".crate-row .crate-dest__btn")!);
    expect(wrap.querySelector(".crate-dest__menu")).toBeTruthy();

    const calls = vi.mocked(tauriApi.slskResults).mock.calls.length;
    await vi.advanceTimersByTimeAsync(2500);
    expect(vi.mocked(tauriApi.slskResults).mock.calls.length).toBeGreaterThan(calls);
    expect(container.querySelector(".crate-row-wrap")).toBe(wrap);
    expect(wrap.querySelector(".crate-dest__menu")).toBeTruthy();
  });

  it("painel de fontes mantém a ordem de chegada dos peers enquanto o ranking muda: o 'Usar' sob o cursor não troca de peer", async () => {
    let tick = 0;
    const a = () => candidate({ id: "cand_a", username: "peer_a" });
    const b = () => candidate({ id: "cand_b", username: "peer_b" });
    const c = () => candidate({ id: "cand_c", username: "peer_c" });
    const { container } = await searchWithFakeTimers(() => {
      // 1º poll: a > b. Depois: c entra no topo e b passa à frente de a.
      const g = tick++ === 0
        ? group({ suggested_dest: "Rap & Hip-Hop", best: a(), alternates: [b()] })
        : group({ suggested_dest: "Rap & Hip-Hop", best: c(), alternates: [b(), a()] });
      return snapshot([g], "running");
    });
    fireEvent.click(container.querySelector(".crate-row__sources")!);
    const peers = () => Array.from(container.querySelectorAll(".crate-src .nm")).map((n) => n.textContent);
    expect(peers()).toEqual(["peer_a", "peer_b"]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(peers()).toEqual(["peer_a", "peer_b", "peer_c"]);

    const firstUse = container.querySelector(".crate-src .crate-btn") as HTMLButtonElement;
    fireEvent.click(firstUse);
    await vi.advanceTimersByTimeAsync(0);
    expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", group().group_key, "cand_a", "Rap & Hip-Hop");
  });

  it("slskStatus é consultado a cada 5 s, não a cada ciclo de poll", async () => {
    vi.useFakeTimers();
    render(() => <Crate />);
    await vi.advanceTimersByTimeAsync(0);
    expect(tauriApi.slskStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4500);
    expect(tauriApi.slskStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(700);
    expect(tauriApi.slskStatus).toHaveBeenCalledTimes(2);
  });
});

describe("Crate — aba Fila", () => {
  it("evento slsk-jobs com objetos novos atualiza a linha sem recriá-la", async () => {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const { container, getByText } = render(() => <Crate />);
    await waitFor(() => expect(emit).not.toBeNull());
    emit!([dlJob("j1", { kind: "downloading", pct: 10, bps: 1_000_000, eta_s: null })]);
    fireEvent.click(getByText(/^Fila/));
    const row = await waitFor(() => {
      const el = container.querySelector(".crate-job");
      expect(el).toBeTruthy();
      return el!;
    });

    emit!([dlJob("j1", { kind: "downloading", pct: 60, bps: 1_000_000, eta_s: null })]);
    expect(container.querySelector(".crate-job")).toBe(row);
    expect(row.textContent).toContain("60%");
  });
});

describe("Crate — teclado escopado à lista (crate-2, crate-4)", () => {
  let external: HTMLElement | null = null;

  afterEach(() => {
    external?.remove();
    external = null;
    vi.useRealTimers();
  });

  const list = (c: HTMLElement) => c.querySelector(".crate-list") as HTMLElement;

  async function searchWithJob(state: DownloadJob["state"]) {
    let emit: ((jobs: DownloadJob[]) => void) | null = null;
    vi.mocked(tauriApi.onSlskJobs).mockImplementation(async (cb) => {
      emit = cb;
      return () => {};
    });
    const utils = await searchAndRender([group({ suggested_dest: "Rap & Hip-Hop" })]);
    const baixar = Array.from(utils.container.querySelectorAll(".crate-row button")).find((b) =>
      (b.textContent ?? "").includes("Baixar"),
    )!;
    fireEvent.click(baixar);
    await waitFor(() => expect(tauriApi.slskDownload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(emit).not.toBeNull());
    emit!([dlJob("job1", state)]);
    await waitFor(() => {
      expect(utils.container.querySelector(".crate-row")!.getAttribute("data-state")).toBe(state.kind);
    });
    return utils;
  }

  it("Backspace e Enter com foco fora da lista (ex.: input da ⌘K) não cancelam nem baixam", async () => {
    await searchWithJob({ kind: "downloading", pct: 10, bps: 1_000_000, eta_s: null });
    external = document.createElement("input");
    document.body.appendChild(external);
    external.focus();
    fireEvent.keyDown(external, { key: "Backspace" });
    fireEvent.keyDown(external, { key: "Enter" });
    fireEvent.keyDown(document.body, { key: "Backspace" });
    expect(tauriApi.slskCancel).not.toHaveBeenCalled();
    expect(tauriApi.slskDownload).toHaveBeenCalledTimes(1);
  });

  it("tecla vinda de um botão dentro da lista não aciona a linha selecionada", async () => {
    const { container } = await searchAndRender([group({ suggested_dest: "Rap & Hip-Hop" })]);
    const sourcesBtn = container.querySelector(".crate-row__sources") as HTMLElement;
    fireEvent.keyDown(sourcesBtn, { key: "Enter" });
    expect(tauriApi.slskDownload).not.toHaveBeenCalled();
  });

  it("com foco na lista: ↓ seleciona a próxima linha e Enter baixa a selecionada", async () => {
    const g1 = group({ group_key: "k1", suggested_dest: "Rap & Hip-Hop" });
    const g2 = group({ group_key: "k2", display_title: "R.I.P. Screw", suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g1, g2]);
    const l = list(container);
    l.focus();
    expect(document.activeElement).toBe(l);
    fireEvent.keyDown(l, { key: "ArrowDown" });
    const wraps = container.querySelectorAll(".crate-row-wrap");
    expect(wraps[1].getAttribute("data-focus")).toBe("true");
    fireEvent.keyDown(l, { key: "Enter" });
    await waitFor(() => {
      expect(tauriApi.slskDownload).toHaveBeenCalledWith("srch1", "k2", g2.best.id, "Rap & Hip-Hop");
    });
  });

  it("a lista anuncia a linha selecionada: aria-activedescendant aponta para ela e ela tem nome", async () => {
    // Revisão da fase 0 (25/09): a seleção vivia só no data-focus. Com
    // leitor de tela, as setas não anunciavam nada e o Enter baixava uma
    // linha que o usuário não sabia qual era.
    const g1 = group({ group_key: "k1", suggested_dest: "Rap & Hip-Hop" });
    const g2 = group({ group_key: "k2", display_title: "R.I.P. Screw", suggested_dest: "Rap & Hip-Hop" });
    const { container } = await searchAndRender([g1, g2]);
    const l = list(container);
    const active = () => document.getElementById(l.getAttribute("aria-activedescendant") ?? "");
    const nameOf = (el: Element) =>
      (el.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");

    expect(active()).toBeTruthy();
    expect(l.contains(active())).toBe(true);
    expect(nameOf(active()!)).toContain(g1.display_title);

    l.focus();
    fireEvent.keyDown(l, { key: "ArrowDown" });
    expect(nameOf(active()!)).toContain("R.I.P. Screw");
    expect(active()!.closest(".crate-row-wrap")!.getAttribute("data-focus")).toBe("true");
  });

  it("job travado (stalled) oferece Cancelar, e o Backspace cancela o mesmo (A25)", async () => {
    const { container } = await searchWithJob({ kind: "stalled", since_secs: 130 });
    expect(within(container.querySelector(".crate-row") as HTMLElement).getByRole("button", { name: /Cancelar/ })).toBeTruthy();
    fireEvent.keyDown(list(container), { key: "Backspace" });
    await waitFor(() => expect(tauriApi.slskCancel).toHaveBeenCalledWith("job1"));
  });

  it("job em processing não oferece Cancelar e o Backspace não cancela", async () => {
    const { container } = await searchWithJob({ kind: "processing" });
    fireEvent.keyDown(list(container), { key: "Backspace" });
    expect(tauriApi.slskCancel).not.toHaveBeenCalled();
  });

  it("Backspace com foco na lista cancela o download em andamento da linha selecionada", async () => {
    const { container } = await searchWithJob({ kind: "downloading", pct: 10, bps: 1_000_000, eta_s: null });
    fireEvent.keyDown(list(container), { key: "Backspace" });
    await waitFor(() => expect(tauriApi.slskCancel).toHaveBeenCalledWith("job1"));
  });

  it("↓ no campo de busca leva o foco para a lista, e a seleção rola para a vista", async () => {
    const scroll = vi.fn();
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const { container } = await searchAndRender([group({ group_key: "k1" }), group({ group_key: "k2" })]);
      const input = container.querySelector(".coll-search input") as HTMLInputElement;
      input.focus();
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(document.activeElement).toBe(list(container));
      fireEvent.keyDown(list(container), { key: "ArrowDown" });
      const wraps = container.querySelectorAll(".crate-row-wrap");
      expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
      expect(scroll.mock.contexts.at(-1)).toBe(wraps[1]);
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
  });

  it("Enter numa linha sem destino abre o seletor, igual ao clique em Baixar", async () => {
    const { container } = await searchAndRender([group({ suggested_dest: null })]);
    fireEvent.keyDown(list(container), { key: "Enter" });
    expect(container.querySelector(".crate-row .crate-dest__menu")).toBeTruthy();
    expect(tauriApi.slskDownload).not.toHaveBeenCalled();
  });

  it("a seleção segue a faixa (não a posição) quando a ordem muda durante a busca", async () => {
    vi.useFakeTimers();
    let tick = 0;
    const g1 = () => group({ group_key: "k1", display_title: "Sicko Mode" });
    const g2 = () => group({ group_key: "k2", display_title: "R.I.P. Screw" });
    const g3 = () => group({ group_key: "k3", display_title: "Butterfly Effect" });
    vi.mocked(tauriApi.slskResults).mockImplementation(async () =>
      snapshot(tick++ === 0 ? [g1(), g2()] : [g3(), g1(), g2()], "running"),
    );
    const { container } = render(() => <Crate />);
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "travis" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.advanceTimersByTimeAsync(0);
    fireEvent.keyDown(list(container), { key: "ArrowDown" });
    const selectedTitle = () =>
      container.querySelector('.crate-row-wrap[data-focus="true"] .crate-r-title')?.textContent;
    expect(selectedTitle()).toBe("R.I.P. Screw");
    await vi.advanceTimersByTimeAsync(1000);
    expect(container.querySelectorAll(".crate-row").length).toBe(3);
    expect(selectedTitle()).toBe("R.I.P. Screw");
  });
});

describe("Crate — rota /crate/<busca> reativa (crate-v1)", () => {
  afterEach(async () => {
    window.location.hash = "";
    await new Promise((r) => setTimeout(r, 0));
  });

  it("⌘K 'Procurar na rede' com o Crate aberto refaz a busca com o termo novo, e re-navegar para o mesmo termo também", async () => {
    window.location.hash = "#/crate/sicko%20mode";
    await new Promise((r) => setTimeout(r, 0));
    const { container } = render(() => <Crate param="sicko%20mode" />);
    await waitFor(() => expect(tauriApi.slskSearch).toHaveBeenCalledWith("sicko mode", false));

    navigate("/crate/travis%20scott");
    await waitFor(() => expect(tauriApi.slskSearch).toHaveBeenCalledWith("travis scott", false));
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    expect(input.value).toBe("travis scott");

    vi.mocked(tauriApi.slskSearch).mockClear();
    navigate("/crate/travis%20scott");
    await waitFor(() => expect(tauriApi.slskSearch).toHaveBeenCalledWith("travis scott", false));
  });
});

// shell-13: a dica do estado vazio dizia ⌘K em qualquer máquina.
describe("Crate — dica de atalho no estado vazio (shell-13)", () => {
  it("fora do Mac mostra Ctrl+K", async () => {
    const { container } = render(() => <Crate />);
    await waitFor(() => expect(container.querySelector(".crate-empty__hintline")).toBeTruthy());
    const line = container.querySelector(".crate-empty__hintline")!.textContent ?? "";
    expect(line).toContain("Ctrl+K");
    expect(line).not.toContain("⌘");
  });
});

// ── SoundCloud (fase 1, Task 9) ──────────────────────────────────
// Sem @testing-library/user-event no projeto: o `userEvent` abaixo é um
// atalho sobre fireEvent com a mesma forma de uso (click, clear, type com
// "{enter}").
const mocks = vi.mocked(tauriApi);

const userEvent = {
  async click(el: Element) {
    fireEvent.click(el);
  },
  async clear(el: Element) {
    fireEvent.input(el, { target: { value: "" } });
  },
  async type(el: Element, text: string) {
    const input = el as HTMLInputElement;
    const enter = text.endsWith("{enter}");
    const chars = enter ? text.slice(0, -"{enter}".length) : text;
    if (chars) fireEvent.input(input, { target: { value: input.value + chars } });
    if (enter) fireEvent.keyDown(input, { key: "Enter" });
  },
};

function scResult(overrides: Partial<ScResult> = {}): ScResult {
  return {
    id: 1,
    title: "Faixa",
    permalink_url: "https://soundcloud.com/perfil/faixa",
    user_name: "Perfil",
    user_permalink: "perfil",
    duration_ms: 180_000,
    playback_count: 12_345,
    created_at: "2024-12-26T10:00:00Z",
    release_date: null,
    genre: null,
    artwork_url: "https://i1.sndcdn.com/artworks-x-large.jpg",
    availability: { kind: "native" },
    suggested_dest: null,
    ...overrides,
  };
}

function job(overrides: Partial<DownloadJob> = {}): DownloadJob {
  return dlJob(overrides.job_id ?? "j", overrides.state ?? { kind: "queued" }, overrides);
}

async function typeAndEnter(text: string) {
  const input = document.querySelector(".coll-search input") as HTMLInputElement;
  fireEvent.input(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter" });
}

describe("Crate: SoundCloud", () => {
  it("Enter dispara as duas buscas e renderiza a seção SoundCloud com chip de disponibilidade", async () => {
    mocks.crateScSearch.mockResolvedValue([
      scResult({ id: 1, title: "FESTA DO PENTE RALA - DJ ARANA", user_name: "DJ ARANA OFICIAL", availability: { kind: "native" } }),
      scResult({ id: 2, title: "Faixa sem download", user_name: "X", availability: { kind: "none" } }),
      scResult({ id: 3, title: "No gate", user_name: "Y", availability: { kind: "external_gate", url: "https://hypeddit.com/x" } }),
    ]);
    render(() => <Crate />);
    await typeAndEnter("mandelão");
    expect(mocks.slskSearch).toHaveBeenCalledWith("mandelão", false);
    expect(mocks.crateScSearch).toHaveBeenCalledWith("mandelão");
    const sec = await screen.findByRole("group", { name: /SoundCloud/ });
    await waitFor(() => expect(within(sec).getAllByRole("button", { name: /Baixar/ })).toHaveLength(1));
    expect(within(sec).getByText("Sem download")).toBeInTheDocument();
    // Link externo nunca vira <a target=_blank>: o opener negaria o open_url
    // e o clique morreria. O botão copia o link.
    expect(sec.querySelector("a[target=_blank]")).toBeNull();
    expect(within(sec).getByRole("button", { name: /Copiar link/ })).toHaveAttribute("title", expect.stringContaining("https://hypeddit.com/x"));
  });

  it("Baixar abre o card pré-preenchido, sonda o formato e envia crate_download com o metadado confirmado", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "FESTA DO PENTE RALA - DJ ARANA", user_name: "DJ ARANA OFICIAL", duration_ms: 183000, availability: { kind: "native" }, suggested_dest: "Funk Brasileiro" })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "wav", size: 7441408, kbps_est: 1411, format_label: "WAV", allowed: true, reason: null });
    mocks.crateDownload.mockResolvedValue("job-1");
    render(() => <Crate />);
    await typeAndEnter("festa");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    const card = await screen.findByRole("form", { name: /Confirmar faixa/ });
    expect(within(card).getByLabelText("Artista")).toHaveValue("DJ Arana");
    expect(within(card).getByLabelText("Título")).toHaveValue("Festa do Pente Rala");
    expect(within(card).getByLabelText("Ano")).toHaveValue(2024);
    expect(await within(card).findByText(/WAV · 7,4 MB/)).toBeInTheDocument();
    expect(mocks.crateScProbe).toHaveBeenCalledWith(1, 183000);
    await userEvent.clear(within(card).getByLabelText("Artista"));
    await userEvent.type(within(card).getByLabelText("Artista"), "DJ Arana{enter}");
    await waitFor(() => expect(mocks.crateDownload).toHaveBeenCalledWith(
      { kind: "sound_cloud", track_id: 1, permalink_url: expect.any(String) },
      { artist: "DJ Arana", title: "Festa do Pente Rala", album: "Festa do Pente Rala", year: 2024, label: null },
      "Funk Brasileiro",
      expect.anything(),
    ));
  });

  it("MP3 (até 320) mostra 'não entra' e desabilita Baixar; sem token explica", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "A", user_name: "B", availability: { kind: "native" }, suggested_dest: "Funk Brasileiro" })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "mp3", size: 7441408, kbps_est: 320, format_label: "MP3 320", allowed: false, reason: "só lossless" });
    render(() => <Crate />);
    await typeAndEnter("a");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    const card = await screen.findByRole("form", { name: /Confirmar faixa/ });
    expect(await within(card).findByText(/MP3 320 · não entra/)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /^Baixar$/ })).toBeDisabled();
    mocks.crateScProbe.mockRejectedValue("no_token");
    await userEvent.click(within(card).getByRole("button", { name: /Cancelar/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    expect(await screen.findByText(/sem chave de acesso do SoundCloud/)).toBeInTheDocument();
  });

  it("status das fontes aparece no cabeçalho e a fila mostra a origem", async () => {
    mocks.crateSourcesStatus.mockResolvedValue({ soundcloud: "no_token", ffmpeg: true, uv: false, bandcamp_identity: false, tidal: "token_ok" });
    mocks.slskJobs.mockResolvedValue([job({ job_id: "j", source: { kind: "sound_cloud", track_id: 1, permalink_url: "https://soundcloud.com/a/b" }, display: "DJ Arana - Festa", state: { kind: "downloading", pct: 40, bps: 1000, eta_s: 3 } })]);
    render(() => <Crate />);
    expect(await screen.findByText(/SoundCloud sem chave de acesso/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText("SoundCloud", { selector: ".crate-origin" })).toBeInTheDocument();
    expect(screen.getByText("soundcloud.com/a/b")).toBeInTheDocument();
  });

  it("estado waiting e rejeições novas têm linha própria", async () => {
    mocks.slskJobs.mockResolvedValue([
      job({ job_id: "w", source: { kind: "bandcamp", item_type: "album", item_id: 1, url: "https://x.bandcamp.com/album/y" }, state: { kind: "waiting", reason: "purchase", url: "https://x.bandcamp.com/album/y", since_secs: 10 } }),
      job({ job_id: "r", state: { kind: "rejected", reason: { lossy_format: { format: "MP3" } } } }),
      job({ job_id: "l", state: { kind: "rejected", reason: { lossy_inside: { cutoff_hz: 16075 } } } }),
      job({ job_id: "c", state: { kind: "rejected", reason: { below_cd: { sample_rate: 22050, bit_depth: 16 } } } }),
      job({ job_id: "8", state: { kind: "rejected", reason: { below_cd: { sample_rate: 0, bit_depth: 8 } } } }),
      job({ job_id: "n", state: { kind: "rejected", reason: "no_download" } }),
    ]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText(/Aguardando compra no Bandcamp/)).toBeInTheDocument();
    expect(screen.getByText("MP3 não entra: só lossless")).toBeInTheDocument();
    expect(screen.getByText("lossy por dentro (corte em 16,1 kHz)")).toBeInTheDocument();
    expect(screen.getByText("abaixo de CD (22,05 kHz)")).toBeInTheDocument();
    expect(screen.getByText("abaixo de CD (8 bit)")).toBeInTheDocument();
    expect(screen.getByText(/sem download nativo/)).toBeInTheDocument();
  });
});

// ── Correções da revisão da Task 9 ───────────────────────────────
describe("Crate: SoundCloud, correções da revisão", () => {
  const scSource = { kind: "sound_cloud" as const, track_id: 7, permalink_url: "https://soundcloud.com/dj/festa" };
  const scMeta = { artist: "DJ Arana", title: "Festa", album: "Festa", year: 2024, label: null };

  function scJob(state: DownloadJob["state"], extra: Partial<DownloadJob> = {}): DownloadJob {
    return job({
      job_id: "sc-7",
      source: scSource,
      meta: scMeta,
      artwork_url: "https://i1.sndcdn.com/artworks-y-large.jpg",
      display: "DJ Arana - Festa",
      dest_playlist: "Funk Brasileiro",
      quality_label: "",
      format_in: null,
      state,
      ...extra,
    });
  }

  it("job do SoundCloud em falha oferece 'Tentar de novo' na busca e na Fila, que recria o job com o mesmo metadado", async () => {
    mocks.slskJobs.mockResolvedValue([
      scJob({ kind: "failed", reason: "o SoundCloud recusou o link do original (expirado ou bloqueado); tente de novo", retryable: true }),
    ]);
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 7, title: "Festa", availability: { kind: "native" } })]);
    render(() => <Crate />);
    await typeAndEnter("festa");
    const sec = await screen.findByRole("group", { name: /SoundCloud/ });
    await userEvent.click(await within(sec).findByRole("button", { name: /Tentar de novo/ }));
    await waitFor(() => expect(mocks.crateDownload).toHaveBeenCalledWith(
      scSource, scMeta, "Funk Brasileiro", "https://i1.sndcdn.com/artworks-y-large.jpg",
    ));
    mocks.crateDownload.mockClear();
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await userEvent.click(await screen.findByRole("button", { name: /Tentar de novo/ }));
    await waitFor(() => expect(mocks.crateDownload).toHaveBeenCalledWith(
      scSource, scMeta, "Funk Brasileiro", "https://i1.sndcdn.com/artworks-y-large.jpg",
    ));
  });

  it("rejeição por lossy, formato sem download ou posse não oferece 'Tentar de novo'; rejeição por arquivo inválido oferece", async () => {
    mocks.slskJobs.mockResolvedValue([
      scJob({ kind: "rejected", reason: { lossy_format: { format: "MP3" } } }, { job_id: "a" }),
      scJob({ kind: "rejected", reason: { lossy_inside: { cutoff_hz: 16075 } } }, { job_id: "e", source: { ...scSource, track_id: 11 } }),
      scJob({ kind: "rejected", reason: { below_cd: { sample_rate: 22050, bit_depth: 16 } } }, { job_id: "f", source: { ...scSource, track_id: 12 } }),
      scJob({ kind: "rejected", reason: "no_download" }, { job_id: "d", source: { ...scSource, track_id: 10 } }),
      scJob({ kind: "rejected", reason: { already_owned: { track_id: "9" } } }, { job_id: "b", source: { ...scSource, track_id: 8 } }),
      scJob({ kind: "rejected", reason: "corrupt" }, { job_id: "c", source: { ...scSource, track_id: 9 } }),
    ]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await screen.findByText("MP3 não entra: só lossless");
    expect(screen.getAllByRole("button", { name: /Tentar de novo/ })).toHaveLength(1);
  });

  it("job Soulseek em falha sem outra fonte ganha 'Tentar de novo', que refaz a mesma fonte (A25)", async () => {
    mocks.slskJobs.mockResolvedValue([job({ job_id: "s", state: { kind: "failed", reason: "Completed, Errored", retryable: false } })]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await screen.findByText("falhou");
    // A26: o estado cru do slskd vira frase; o cru fica no title.
    const motivo = screen.getByText("a origem interrompeu a transferência");
    expect(motivo.getAttribute("title")).toContain("Completed, Errored");
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/ }));
    expect(mocks.slskTryOtherSource).toHaveBeenCalledWith("s");
    expect(mocks.crateDownload).not.toHaveBeenCalled();
  });

  it("job Soulseek em falha COM outra fonte oferece só [Trocar fonte]", async () => {
    mocks.slskJobs.mockResolvedValue([job({
      job_id: "s",
      alternates: [candidate({ id: "alt1", username: "peer_b" })],
      state: { kind: "failed", reason: "x", retryable: true },
    })]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await screen.findByText("falhou");
    expect(screen.getByRole("button", { name: /Trocar fonte/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Tentar de novo/ })).toBeNull();
  });

  it("na Fila, o formato do job do SoundCloud vem do format_in, nunca '0.0 MB'", async () => {
    mocks.slskJobs.mockResolvedValue([
      scJob({ kind: "downloading", pct: 40, bps: 1000, eta_s: 3 }),
      scJob({ kind: "ready", track_id: "1" }, { job_id: "sc-8", source: { ...scSource, track_id: 8 }, format_in: "wav24" }),
    ]);
    const { container } = render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText("WAV 24 bit")).toBeInTheDocument();
    expect(container.textContent).not.toContain("0.0 MB");
  });

  it("formato que não entra mostra o motivo uma vez só, com a string real do backend", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "A", user_name: "B", availability: { kind: "native" }, suggested_dest: "Funk Brasileiro" })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "mp3", size: 3672064, kbps_est: 128, format_label: "MP3 128", allowed: false, reason: "só lossless" });
    const { container } = render(() => <Crate />);
    await typeAndEnter("a");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    await screen.findByText(/não entra/);
    expect(container.querySelector(".crate-fmt")!.textContent).toBe("MP3 128 · não entra (só lossless)");
  });

  it("o que o CEO edita no card (artista, título, ano) é o que vai para o crate_download; Esc fecha o card", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "FESTA DO PENTE RALA - DJ ARANA", user_name: "DJ ARANA OFICIAL", availability: { kind: "native" }, suggested_dest: "Funk Brasileiro" })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "wav", size: 30_000_000, kbps_est: 1411, format_label: "WAV", allowed: true, reason: null });
    render(() => <Crate />);
    await typeAndEnter("festa");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    let card = await screen.findByRole("form", { name: /Confirmar faixa/ });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("form", { name: /Confirmar faixa/ })).toBeNull());

    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    card = await screen.findByRole("form", { name: /Confirmar faixa/ });
    await within(card).findByText(/WAV/);
    await userEvent.clear(within(card).getByLabelText("Artista"));
    await userEvent.type(within(card).getByLabelText("Artista"), "DJ Arana Oficial");
    await userEvent.clear(within(card).getByLabelText("Título"));
    await userEvent.type(within(card).getByLabelText("Título"), "Festa do Pente");
    await userEvent.clear(within(card).getByLabelText("Ano"));
    await userEvent.type(within(card).getByLabelText("Ano"), "2023{enter}");
    await waitFor(() => expect(mocks.crateDownload).toHaveBeenCalledWith(
      { kind: "sound_cloud", track_id: 1, permalink_url: expect.any(String) },
      { artist: "DJ Arana Oficial", title: "Festa do Pente", album: "Festa do Pente", year: 2023, label: null },
      "Funk Brasileiro",
      expect.anything(),
    ));
  });

  it("o aviso de duplicata do card é reconsultado com os campos corrigidos", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "FESTA DO PENTE RALA - DJ ARANA", user_name: "DJ ARANA OFICIAL", availability: { kind: "native" } })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "flac", size: 1, kbps_est: 900, format_label: "FLAC", allowed: true, reason: null });
    render(() => <Crate />);
    await typeAndEnter("festa");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    const card = await screen.findByRole("form", { name: /Confirmar faixa/ });
    await waitFor(() => expect(mocks.slskDedupProbe).toHaveBeenCalledWith("DJ Arana Festa do Pente Rala"));
    await userEvent.clear(within(card).getByLabelText("Título"));
    await userEvent.type(within(card).getByLabelText("Título"), "Baile");
    await waitFor(() => expect(mocks.slskDedupProbe).toHaveBeenCalledWith("DJ Arana Baile"), { timeout: 2000 });
  });

  it("a linha do SoundCloud mostra reproduções em português", async () => {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, playback_count: 12_345 })]);
    const { container } = render(() => <Crate />);
    await typeAndEnter("x");
    await screen.findByRole("group", { name: /SoundCloud/ });
    await waitFor(() => expect(container.textContent).toContain("12.345 reproduções"));
    expect(container.textContent).not.toMatch(/\bplays\b/);
  });

  it("Enter durante o cooldown do Soulseek só troca o SoundCloud se o pacer aceitar a busca", async () => {
    mocks.slskSearch.mockRejectedValueOnce("cooldown:4").mockRejectedValueOnce("cooldown:3");
    const { container } = render(() => <Crate />);
    await typeAndEnter("primeira");
    expect(mocks.crateScSearch).toHaveBeenCalledWith("primeira");
    const btn = container.querySelector(".crate-btn-search") as HTMLButtonElement;
    await waitFor(() => expect(btn.getAttribute("data-cooldown")).toBe("true"));
    // Recusada pelo pacer: as duas seções seguem na busca anterior.
    await typeAndEnter("segunda");
    await waitFor(() => expect(mocks.slskSearch).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.crateScSearch).toHaveBeenCalledTimes(1);
    // Aceita (o backend é quem decide): o SoundCloud acompanha.
    await typeAndEnter("terceira");
    await waitFor(() => expect(mocks.crateScSearch).toHaveBeenCalledWith("terceira"));
    expect(mocks.crateScSearch).toHaveBeenCalledTimes(2);
  });

  it("'Buscar mesmo assim' com a busca editada refaz também o SoundCloud", async () => {
    mocks.slskSearch.mockRejectedValueOnce("cold:540");
    const { container } = render(() => <Crate />);
    await typeAndEnter("primeira");
    await waitFor(() => expect(container.querySelector(".crate-banner")).toBeTruthy());
    const input = container.querySelector(".coll-search input") as HTMLInputElement;
    fireEvent.input(input, { target: { value: "segunda" } });
    fireEvent.click(screen.getByText(/Buscar mesmo assim/));
    await waitFor(() => expect(mocks.slskSearch).toHaveBeenCalledWith("segunda", true));
    expect(mocks.crateScSearch).toHaveBeenCalledWith("segunda");
  });

  it("link curto on.soundcloud.com vai para o resolve", async () => {
    mocks.crateScResolve.mockResolvedValue(scResult({ id: 3 }));
    render(() => <Crate />);
    await typeAndEnter("https://on.soundcloud.com/AbC123");
    await waitFor(() => expect(mocks.crateScResolve).toHaveBeenCalledWith("https://on.soundcloud.com/AbC123"));
    expect(mocks.slskSearch).not.toHaveBeenCalled();
  });

  it("linha do Soulseek na busca não repete a origem (A11); só a fonte com problema vira chip (B13)", async () => {
    mocks.crateSourcesStatus.mockResolvedValue({ soundcloud: "token_ok", ffmpeg: false, uv: true, bandcamp_identity: false, tidal: "token_ok" });
    const { container } = await searchAndRender([group()]);
    expect(container.querySelector(".crate-row .crate-origin")).toBeNull();
    await waitFor(() => expect(container.querySelectorAll(".crate-src-status")).toHaveLength(1));
    const ff = container.querySelector(".crate-src-status")!;
    expect(ff.getAttribute("data-tone")).toBe("amber");
    expect(ff.textContent).toContain("conversor ausente");
    expect(container.querySelector("#crate-sources")!.getAttribute("title")).toContain("SoundCloud conectado");
  });

  it("com todas as fontes em ordem, um ponto só: 'fontes ok', detalhe no title (B13)", async () => {
    const { container } = render(() => <Crate />);
    await waitFor(() => expect(container.querySelector("#crate-sources")!.textContent).toContain("fontes ok"));
    expect(container.querySelectorAll(".crate-src-status")).toHaveLength(0);
    const title = container.querySelector("#crate-sources")!.getAttribute("title") ?? "";
    expect(title).toContain("Soulseek conectado");
    expect(title).toContain("Conversor pronto");
  });
});

// ── Segunda revisão da Task 9 ────────────────────────────────────
describe("Crate: SoundCloud, segunda revisão", () => {
  function track(title: string, artist = "DJ Arana"): Track {
    return {
      id: `t-${title}`,
      title,
      artist_name: artist,
      album_title: title,
      album_cover_path: null,
      album_year: 2024,
      duration_ms: 180_000,
      path: `/music/${title}.flac`,
      lrc_path: null,
    };
  }

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  async function openFestaCard() {
    mocks.crateScSearch.mockResolvedValue([scResult({ id: 1, title: "FESTA DO PENTE RALA - DJ ARANA", user_name: "DJ ARANA OFICIAL", availability: { kind: "native" }, suggested_dest: "Funk Brasileiro" })]);
    mocks.crateScProbe.mockResolvedValue({ ext: "flac", size: 1, kbps_est: 900, format_label: "FLAC", allowed: true, reason: null });
    await typeAndEnter("festa");
    await userEvent.click(await screen.findByRole("button", { name: /Baixar/ }));
    return screen.findByRole("form", { name: /Confirmar faixa/ });
  }

  it("links externos copiam a URL em vez de virar âncora morta (gate, sem download, cota e Waiting)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    mocks.crateScSearch.mockResolvedValue([
      scResult({ id: 1, title: "Gate", availability: { kind: "external_gate", url: "https://hypeddit.com/x" } }),
      scResult({ id: 2, title: "Sem", permalink_url: "https://soundcloud.com/p/sem", availability: { kind: "none" } }),
      scResult({ id: 3, title: "Cota", permalink_url: "https://soundcloud.com/p/cota", availability: { kind: "quota_exhausted" } }),
    ]);
    mocks.slskJobs.mockResolvedValue([
      job({ job_id: "w", source: { kind: "bandcamp", item_type: "album", item_id: 1, url: "https://x.bandcamp.com/album/y" }, state: { kind: "waiting", reason: "purchase", url: "https://x.bandcamp.com/album/y", since_secs: 10 } }),
    ]);
    const { container } = render(() => <Crate />);
    await typeAndEnter("x");
    const sec = await screen.findByRole("group", { name: /SoundCloud/ });
    await waitFor(() => expect(within(sec).getAllByRole("button", { name: /Copiar/ })).toHaveLength(3));
    expect(container.querySelector("a[target=_blank]")).toBeNull();

    fireEvent.click(within(sec).getByRole("button", { name: /Copiar link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://hypeddit.com/x"));
    expect(await within(sec).findByText("Link copiado")).toBeInTheDocument();

    const [semBtn, cotaBtn] = within(sec).getAllByRole("button", { name: /Copiar página/ });
    fireEvent.click(semBtn);
    fireEvent.click(cotaBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://soundcloud.com/p/sem"));
    expect(writeText).toHaveBeenCalledWith("https://soundcloud.com/p/cota");

    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await screen.findByText(/Aguardando compra no Bandcamp/);
    expect(container.querySelector("a[target=_blank]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Copiar link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://x.bandcamp.com/album/y"));
  });

  it("sem clipboard, o botão de link mostra a URL para copiar à mão", async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("negado")) } });
    mocks.crateScSearch.mockResolvedValue([
      scResult({ id: 1, title: "Gate", availability: { kind: "external_gate", url: "https://hypeddit.com/x" } }),
    ]);
    render(() => <Crate />);
    await typeAndEnter("x");
    const sec = await screen.findByRole("group", { name: /SoundCloud/ });
    fireEvent.click(await within(sec).findByRole("button", { name: /Copiar link/ }));
    expect(await within(sec).findByText("https://hypeddit.com/x")).toBeInTheDocument();
  });

  it("o card mostra 'Já no acervo' quando a sondagem de duplicata acha a faixa, e Baixar segue habilitado", async () => {
    mocks.slskDedupProbe.mockImplementation(async (q: string) =>
      q === "DJ Arana Festa do Pente Rala" ? [track("Outra"), track("Festa do Pente Rala")] : [],
    );
    render(() => <Crate />);
    const card = await openFestaCard();
    await within(card).findByText(/FLAC/);
    expect(await within(card).findByText("Já no acervo: DJ Arana — Festa do Pente Rala")).toBeInTheDocument();
    expect(card.querySelector(".crate-card__dedup")).toBeTruthy();
    expect(within(card).getByRole("button", { name: /Tocar/ })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /^Baixar$/ })).toBeEnabled();
  });

  it("resposta atrasada da sondagem de duplicata antiga não sobrescreve o aviso da atual", async () => {
    const antiga = deferred<Track[]>();
    const nova = deferred<Track[]>();
    mocks.slskDedupProbe.mockImplementation((q: string) => {
      if (q === "DJ Arana Festa do Pente Rala") return antiga.promise;
      if (q === "DJ Arana Baile") return nova.promise;
      return Promise.resolve([]);
    });
    render(() => <Crate />);
    const card = await openFestaCard();
    await waitFor(() => expect(mocks.slskDedupProbe).toHaveBeenCalledWith("DJ Arana Festa do Pente Rala"));
    await userEvent.clear(within(card).getByLabelText("Título"));
    await userEvent.type(within(card).getByLabelText("Título"), "Baile");
    await waitFor(() => expect(mocks.slskDedupProbe).toHaveBeenCalledWith("DJ Arana Baile"), { timeout: 2000 });
    nova.resolve([track("Baile")]);
    expect(await within(card).findByText("Já no acervo: DJ Arana — Baile")).toBeInTheDocument();
    antiga.resolve([track("Festa do Pente Rala")]);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(within(card).queryByText(/Festa do Pente Rala/)).toBeNull();
    expect(within(card).getByText("Já no acervo: DJ Arana — Baile")).toBeInTheDocument();
  });

  it("job do SoundCloud na fila (enqueued) diz 'aguardando início', sem falar de peer", async () => {
    mocks.slskJobs.mockResolvedValue([
      job({ job_id: "sc", source: { kind: "sound_cloud", track_id: 1, permalink_url: "https://soundcloud.com/a/b" }, state: { kind: "enqueued", queue_position: null } }),
    ]);
    const { container } = render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText("aguardando início")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/peer/);
  });

  it("abrir o card leva o foco ao campo Artista; Esc devolve o foco ao Baixar da linha", async () => {
    render(() => <Crate />);
    const card = await openFestaCard();
    await waitFor(() => expect(document.activeElement).toBe(within(card).getByLabelText("Artista")));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("form", { name: /Confirmar faixa/ })).toBeNull());
    const sec = screen.getByRole("group", { name: /SoundCloud/ });
    await waitFor(() => expect(document.activeElement).toBe(within(sec).getByRole("button", { name: /Baixar/ })));
  });

  it("com o card aberto e a aba Fila ativa, o Esc não é consumido pelo card escondido", async () => {
    render(() => <Crate />);
    await openFestaCard();
    let lower = 0;
    // Camada aberta DEPOIS do card (fica por cima): fecha primeiro e sai.
    const pop = pushEscLayer(() => { lower++; pop(); });
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(lower).toBe(1);
    // Segundo Esc na Fila: sem camada do card, não é consumido.
    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    // De volta à busca, o card continua lá e o Esc o fecha.
    await userEvent.click(screen.getByRole("tab", { name: /Buscar/ }));
    expect(await screen.findByRole("form", { name: /Confirmar faixa/ })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("form", { name: /Confirmar faixa/ })).toBeNull());
  });

  it("a aba Tidal fica montada ao trocar de aba: o texto do campo sobrevive", async () => {
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Tidal/ }));
    const campo = () => screen.getByLabelText("Buscar na Tidal ou colar link") as HTMLInputElement;
    fireEvent.input(campo(), { target: { value: "o" } }); // curto demais para buscar
    await userEvent.click(screen.getByRole("tab", { name: /Buscar/ }));
    expect(campo().closest("div[style]")?.getAttribute("style")).toContain("none"); // oculta, não desmontada
    await userEvent.click(screen.getByRole("tab", { name: /Tidal/ }));
    expect(campo().value).toBe("o");
  });
});

// ── Varredura Impeccable de 31/10/2026 (A10, A11, A17, A25, A26, B6, B28, B29) ──

function tidalJob(over: Partial<import("../tauri").TidalJob>): import("../tauri").TidalJob {
  return {
    id: "t1", url: "https://tidal.com/browse/album/1", playlist: "Jazz", status: "fila", added: "31/10 10:00",
    resumo: "", inicio: null, fim: null, ...over,
  };
}

describe("Crate — fila única com a Tidal (B6, A17)", () => {
  it("jobs da Tidal entram na aba Fila; a contagem da aba é o que está em andamento", async () => {
    mocks.slskJobs.mockResolvedValue([job({ job_id: "r", state: { kind: "ready", track_id: "1" } })]);
    mocks.crateTidalJobs.mockResolvedValue({
      jobs: [
        tidalJob({ id: "velho", status: "parcial", titulo: "Rádio Orochi", n_faixas: 18, url: "" }),
        tidalJob({ id: "novo", status: "baixando" }),
      ],
      pastas: ["Jazz"],
    });
    render(() => <Crate />);
    const fila = screen.getByRole("tab", { name: /Fila/ });
    await waitFor(() => expect(fila.querySelector(".tab__count")?.textContent).toBe("1"));
    expect(screen.getByRole("tab", { name: /Tidal/ }).querySelector(".tab__count")).toBeNull();
    await userEvent.click(fila);
    expect(await screen.findByText("Em andamento · 1")).toBeInTheDocument();
    expect(screen.getByText("Tidal, terminadas · 1")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Reenviar" }));
    expect(mocks.crateTidalResend).toHaveBeenCalledWith("velho");
  });

  it("Fila vazia leva às abas Buscar e Tidal (A25)", async () => {
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText("Fila vazia")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Ir para Tidal/ }));
    expect(screen.getByRole("tab", { name: /Tidal/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("leitura da fila que falha mostra o erro com saída, nunca 'Fila vazia'", async () => {
    mocks.slskJobs.mockRejectedValueOnce("coordinator indisponível").mockResolvedValueOnce([
      job({ job_id: "r", state: { kind: "ready", track_id: "1" } }),
    ]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText("Não consegui ler a fila de downloads.")).toBeInTheDocument();
    expect(screen.queryByText("Fila vazia")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/ }));
    await waitFor(() => expect(screen.queryByText("Não consegui ler a fila de downloads.")).toBeNull());
    expect(screen.getByText(/Terminadas/)).toBeInTheDocument();
  });

  it("Limpar terminadas chama o backend (A25)", async () => {
    mocks.slskJobs.mockResolvedValue([job({ job_id: "r", state: { kind: "ready", track_id: "1" } })]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Limpar terminadas" }));
    expect(mocks.slskClearFinished).toHaveBeenCalledTimes(1);
  });
});

describe("Crate — estados da linha (A10, A26, B29)", () => {
  it("espera normal é neutra; âmbar fica para travou", async () => {
    mocks.slskJobs.mockResolvedValue([
      job({ job_id: "q", state: { kind: "queued" } }),
      job({ job_id: "e", state: { kind: "enqueued", queue_position: 4 } }),
      job({ job_id: "s", state: { kind: "stalled", since_secs: 200 } }),
    ]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect((await screen.findByText("aguardando vaga")).className).toContain("crate-pill--sub");
    expect(screen.getByText("na fila").className).toContain("crate-pill--sub");
    expect(screen.getByText("travou").className).toContain("crate-pill--warn");
  });

  it("recusa por já ter a faixa fala em PT-BR do Brasil (A26)", async () => {
    mocks.slskJobs.mockResolvedValue([job({ job_id: "o", state: { kind: "rejected", reason: { already_owned: { track_id: "9" } } } })]);
    render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    expect(await screen.findByText(/você já tem esta faixa no acervo/)).toBeInTheDocument();
  });

  it("a chegada tem quatro trechos e marca a etapa atual (B29)", async () => {
    mocks.slskJobs.mockResolvedValue([
      job({ job_id: "d", state: { kind: "downloading", pct: 40, bps: 1000, eta_s: 3 } }),
      job({ job_id: "p", state: { kind: "processing" } }),
    ]);
    const { container } = render(() => <Crate />);
    await userEvent.click(screen.getByRole("tab", { name: /Fila/ }));
    await waitFor(() => expect(container.querySelectorAll(".crate-arrival")).toHaveLength(2));
    const [down, proc] = Array.from(container.querySelectorAll(".crate-arrival"));
    expect(down.querySelectorAll(".crate-arrival__seg")).toHaveLength(4);
    expect(down.querySelector('.crate-arrival__seg[data-on="true"] i')?.getAttribute("style")).toContain("scaleX(0.4)");
    const on = proc.querySelectorAll(".crate-arrival__seg");
    expect(on[0].getAttribute("data-done")).toBe("true");
    expect(on[1].getAttribute("data-on")).toBe("true");
    expect(on[1].querySelector(".crate-arrival__run")).toBeTruthy();
  });
});

describe("Crate — busca (A11, A25, B28)", () => {
  it("as teclas do campo só aparecem antes da primeira busca (A11)", async () => {
    const { container } = render(() => <Crate />);
    expect(container.querySelector(".crate-search__kbd")).toBeTruthy();
    await typeAndEnter("sicko mode");
    await waitFor(() => expect(container.querySelector(".crate-search__kbd")).toBeNull());
  });

  it("busca que falhou oferece Tentar de novo; nada encontrado oferece buscar na Tidal", async () => {
    mocks.slskResults.mockResolvedValue({ ...EMPTY_SNAPSHOT, state: "failed", note: "o slskd não respondeu" });
    render(() => <Crate />);
    await typeAndEnter("smino anita");
    expect(await screen.findByText("A busca no Soulseek falhou")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Tentar de novo/ }));
    await waitFor(() => expect(mocks.slskSearch).toHaveBeenCalledTimes(2));
    await userEvent.click(await screen.findByRole("button", { name: /Buscar “smino anita” na Tidal/ }));
    expect(screen.getByRole("tab", { name: /Tidal/ }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(mocks.crateTidalSearch).toHaveBeenCalledWith("smino anita"));
  });

  it("sair e voltar ao Crate em menos de 10 min traz a busca de volta sem gastar outra (B28)", async () => {
    const first = await searchAndRender([group()]);
    expect(mocks.slskSearch).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(mocks.slskCancelSearch).not.toHaveBeenCalled();
    const again = render(() => <Crate />);
    await waitFor(() => expect(again.container.querySelectorAll(".crate-row")).toHaveLength(1));
    expect(mocks.slskSearch).toHaveBeenCalledTimes(1);
    expect((again.container.querySelector(".coll-search input") as HTMLInputElement).value).toBe("sicko mode");
    expect(again.container.textContent).toMatch(/resultado de/);
  });
});

// A36: abas no padrão do WAI-ARIA, com o painel ligado à aba ativa.
describe("Crate — teclado das abas (A36)", () => {
  it("setas trocam de aba e levam o foco; o painel diz qual aba o rotula", async () => {
    render(() => <Crate />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(tabs[2]).toHaveAttribute("aria-selected", "true");
    expect(document.activeElement).toBe(tabs[2]);
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", tabs[2].id);
  });
});
