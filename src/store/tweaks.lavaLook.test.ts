/* ============================================================
   tweaks.lavaLook.test.ts — o visual da Lava no store (variantes em
   avaliação, gl/meta.ts LAVA_LOOKS): padrão, saneamento do estado salvo
   e espelho no signal que a cena lê.
   ============================================================ */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../tauri", () => ({
  themeVar: () => null,
  clearThemeVars: vi.fn(),
  normSetEnabled: vi.fn().mockResolvedValue(undefined),
  normSetTarget: vi.fn().mockResolvedValue(undefined),
  bridgeSetEnabled: vi.fn().mockResolvedValue({ enabled: false, clients: 0 }),
}));

// O store lê window.__TAURI__ no top-level (invoke de list_system_fonts).
(window as any).__TAURI__ = { core: { invoke: vi.fn().mockResolvedValue([]) } };

import { DEFAULTS, flushTweaks, loadTweaks, resetTweaks, tweaks, updateTweak } from "./tweaks";
import { LAVA_LOOK_DEFAULT, LAVA_LOOK_KEYS, glLavaLook } from "../gl/meta";

beforeEach(() => {
  localStorage.clear();
  resetTweaks();
});

describe("visual da Lava", () => {
  it("o padrão é a Original, e o signal da cena segue", () => {
    expect(LAVA_LOOK_DEFAULT).toBe("original");
    expect(DEFAULTS.lavaLook).toBe("original");
    loadTweaks();
    expect(tweaks().lavaLook).toBe("original");
    expect(glLavaLook()).toBe("original");
  });

  it("as quatro chaves, na ordem do painel", () => {
    expect(LAVA_LOOK_KEYS).toEqual(["original", "glass", "contour", "matte"]);
  });

  it("escolher no Tweaks chega à cena e é salvo", () => {
    loadTweaks();
    updateTweak("lavaLook", "contour");
    expect(glLavaLook()).toBe("contour");
    flushTweaks();
    expect(JSON.parse(localStorage.getItem("kv-tweaks")!).lavaLook).toBe("contour");
  });

  it("valor salvo válido volta no boot", () => {
    localStorage.setItem("kv-tweaks", JSON.stringify({ lavaLook: "matte" }));
    loadTweaks();
    expect(tweaks().lavaLook).toBe("matte");
    expect(glLavaLook()).toBe("matte");
  });

  it.each([["neon"], [42], [null], [""]])("valor salvo desconhecido (%j) cai na Original", (v) => {
    localStorage.setItem("kv-tweaks", JSON.stringify({ lavaLook: v }));
    loadTweaks();
    expect(tweaks().lavaLook).toBe("original");
    expect(glLavaLook()).toBe("original");
  });

  it("redefinir tudo volta à Original", () => {
    loadTweaks();
    updateTweak("lavaLook", "glass");
    resetTweaks();
    expect(tweaks().lavaLook).toBe("original");
    expect(glLavaLook()).toBe("original");
  });
});
