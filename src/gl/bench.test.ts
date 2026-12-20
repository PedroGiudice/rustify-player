/* ============================================================
   bench.test.ts — o fluxo de "Medir cenas" com relógio falso.

   Um host falso faz o papel do GlBackground: quando o override da
   medição aponta uma cena, ele a "monta" (glActiveScene) — ou falha,
   como um shader que não compila. O rAF falso anda a 16 ms.
   ============================================================ */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createEffect, createRoot } from "solid-js";
import { cancelGlBench, glBenchProgress, glBenchResult, runGlBench } from "./bench";
import { BENCH_STORAGE_KEY } from "./benchStats";
import {
  RELIEF_DEFAULT,
  glReliefOverride,
  glReliefStyle,
  glSceneOverride,
  glStatus,
  setGlReliefStyle,
  resetGlStatus,
  setGlActiveScene,
  setGlStatus,
  type SceneKey,
} from "./meta";

const TIMING = { mountTimeoutMs: 500, warmupMs: 100, sampleMs: 1000 };

let disposeHost: (() => void) | undefined;

/** Host falso: monta a cena pedida, ou derruba o motor para as de `broken`. */
function fakeHost(broken: SceneKey[] = []) {
  createRoot((dispose) => {
    disposeHost = dispose;
    createEffect(() => {
      const k = glSceneOverride();
      if (k && broken.includes(k)) {
        setGlActiveScene(null);
        setGlStatus({ ok: false, renderer: "", error: `cena ${k}: shader não compilou`, fps: 0 });
      } else {
        setGlActiveScene(k);
        if (k) setGlStatus({ ok: true, renderer: "Fake GPU", error: "", fps: 60 });
      }
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance", "Date"],
  });
  localStorage.removeItem(BENCH_STORAGE_KEY);
  resetGlStatus();
});

afterEach(() => {
  cancelGlBench();
  disposeHost?.();
  disposeHost = undefined;
  setGlActiveScene(null);
  setGlReliefStyle(RELIEF_DEFAULT);
  vi.useRealTimers();
});

describe("runGlBench", () => {
  it("mede cada cena, restaura o motor e persiste o resultado", async () => {
    fakeHost();
    const onStart = vi.fn();
    const onFinish = vi.fn();
    const p = runGlBench({ keys: ["dust", "relief"], reliefVariants: [], timing: TIMING, onStart, onFinish });
    expect(onStart).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(glBenchProgress()?.key).toBe("dust");
    expect(glSceneOverride()).toBe("dust");
    await vi.advanceTimersByTimeAsync(5000);
    const r = await p;

    expect(r).not.toBeNull();
    expect(r!.scenes.map((s) => s.key)).toEqual(["dust", "relief"]);
    for (const s of r!.scenes) {
      expect(s.fpsAvg).toBeCloseTo(62.5, 1); // rAF falso a 16 ms
      expect(s.ok).toBe(true);
      expect(s.frames).toBeGreaterThan(50);
    }
    expect(r!.renderer).toBe("Fake GPU");
    expect(glSceneOverride()).toBeNull();
    expect(glBenchProgress()).toBeNull();
    expect(onFinish).toHaveBeenCalledWith(r);
    expect(JSON.parse(localStorage.getItem(BENCH_STORAGE_KEY)!).scenes).toHaveLength(2);
    expect(glBenchResult()).toEqual(r);
    expect((window as any).__rustifyGlBench.status).toBe("done");
  });

  it("cena que derruba o motor vira erro na tabela, a seguinte ainda mede", async () => {
    fakeHost(["dust"]);
    const p = runGlBench({ keys: ["dust", "orbits"], reliefVariants: [], timing: TIMING });
    await vi.advanceTimersByTimeAsync(5000);
    const r = await p;
    expect(r!.scenes[0]).toMatchObject({ key: "dust", ok: false, error: "cena dust: shader não compilou" });
    expect(r!.scenes[1]).toMatchObject({ key: "orbits", ok: true });
    // Nada de castigo depois: o motor do usuário volta a poder montar.
    expect(glStatus().ok).not.toBe(false);
  });

  it("motor que não monta a tempo também vira erro", async () => {
    // Sem host: ninguém responde ao override.
    const p = runGlBench({ keys: ["nebula"], reliefVariants: [], timing: TIMING });
    await vi.advanceTimersByTimeAsync(2000);
    const r = await p;
    expect(r!.scenes[0].error).toMatch(/não montou/);
  });

  it("Esc cancela, restaura e não salva", async () => {
    fakeHost();
    const onFinish = vi.fn();
    const p = runGlBench({ keys: ["dust", "relief"], reliefVariants: [], timing: TIMING, onFinish });
    await vi.advanceTimersByTimeAsync(400);
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(await p).toBeNull();
    expect(glSceneOverride()).toBeNull();
    expect(onFinish).toHaveBeenCalledWith(null);
    expect(localStorage.getItem(BENCH_STORAGE_KEY)).toBeNull();
    expect((window as any).__rustifyGlBench).toMatchObject({ status: "cancelled", reason: "Esc" });
  });

  it("uma medição por vez", async () => {
    fakeHost();
    const a = runGlBench({ keys: ["dust"], reliefVariants: [], timing: TIMING });
    expect(await runGlBench({ keys: ["dust"], reliefVariants: [], timing: TIMING })).toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await a).not.toBeNull();
  });

  it("mede as 9 cenas e depois o Relevo em cada variante, sem tocar na preferência", async () => {
    fakeHost();
    const pref = { lines: "contours", shape: "smooth", surface: "solid" } as const;
    setGlReliefStyle(pref);
    const seen: Array<ReturnType<typeof glReliefOverride>> = [];
    const p = runGlBench({ timing: TIMING });
    for (let i = 0; i < 100; i++) {
      const pr = glBenchProgress();
      if (pr?.phase === "medindo" && seen.length < pr.index) seen.push(glReliefOverride());
      await vi.advanceTimersByTimeAsync(250);
    }
    const r = await p;
    expect(r!.scenes.map((s) => s.key)).toEqual([
      "dust", "relief", "orbits", "nebula", "paint", "riso", "lorem", "mandala", "lava",
      "relief", "relief", "relief", "relief", "relief",
    ]);
    expect(r!.scenes.slice(9).map((s) => s.variant)).toEqual(["original", "mesh", "ridges", "contours", "weave"]);
    expect(r!.scenes[9].label).toBe("Relevo · Original");
    expect(r!.scenes[11].label).toBe("Relevo · Cristas");
    expect(r!.scenes.slice(0, 9).every((s) => s.variant === undefined)).toBe(true);
    // Override com a forma/superfície da preferência; nulo nas cenas.
    expect(seen.slice(0, 9)).toEqual([null, null, null, null, null, null, null, null, null]);
    const forced = seen.slice(9);
    expect(forced.map((o) => o!.lines)).toEqual(["original", "mesh", "ridges", "contours", "weave"]);
    for (const o of forced) expect(o).toMatchObject({ shape: "smooth", surface: "solid" });
    expect(glReliefOverride()).toBeNull();
    expect(glReliefStyle()).toEqual(pref);
    expect((window as any).__rustifyGlBench.scenes[13].variant).toBe("weave");
    setGlReliefStyle(RELIEF_DEFAULT);
  });

  it("cancelar no meio das variantes limpa o override do Relevo", async () => {
    fakeHost();
    const p = runGlBench({ keys: [], reliefVariants: ["ridges", "weave"], timing: TIMING });
    await vi.advanceTimersByTimeAsync(400);
    expect(glReliefOverride()?.lines).toBe("ridges");
    cancelGlBench("janela escondida");
    await vi.advanceTimersByTimeAsync(50);
    expect(await p).toBeNull();
    expect(glReliefOverride()).toBeNull();
    expect(glSceneOverride()).toBeNull();
    expect(glReliefStyle()).toEqual(RELIEF_DEFAULT);
  });
});
