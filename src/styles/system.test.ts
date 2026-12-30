/* ============================================================
   system.test.ts — contratos do sistema contra o CSS REAL (polish 08/12).

   - Toda transition declara a curva (sem curva o navegador usa `ease`,
     fora do vocabulário --ease-out/--ease-in), nunca `all`, nunca uma
     custom property (animar var herdada no :root custava 60 -> 29 fps no
     WebKitGTK: as cores saltam, a suavidade é local).
   - Escala de camadas: os --z-* existem no :root e sobem na ordem em que
     o shell empilha (dica < painel < véu < gaveta < paleta < aviso <
     menu < Recursos).
   - Raio só da escala (--radius-* ou 50% para círculo).
   ============================================================ */
import { describe, it, expect, beforeAll } from "vitest";

type Rule = { sel: string; body: string };
let css = "";
let rules: Rule[] = [];

beforeAll(async () => {
  const NODE_FS = "node:fs";
  const { readFileSync } = await import(/* @vite-ignore */ NODE_FS);
  const root: string = (globalThis as any).process.cwd();
  css = readFileSync(`${root}/src/styles/extractor-lab.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sel: m[1].trim().replace(/\s+/g, " "),
    body: m[2],
  }));
});

const decls = (body: string, prop: string) =>
  [...body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, "g"))].map((m) => m[1].trim());

/** Segmentos de uma lista de transition, sem quebrar dentro de parênteses. */
const segments = (v: string) => v.split(/,(?![^()]*\))/).map((s) => s.trim()).filter(Boolean);

describe("transições", () => {
  it("toda transition declara curva (token, linear ou steps)", () => {
    const off: string[] = [];
    for (const r of rules) {
      for (const v of decls(r.body, "transition")) {
        if (v === "none") continue;
        for (const seg of segments(v)) {
          if (/^visibility\b/.test(seg)) continue;
          if (!/var\(--ease|\blinear\b|steps\(|cubic-bezier\(/.test(seg)) off.push(`${r.sel} { ${seg} }`);
        }
      }
    }
    expect(off).toEqual([]);
  });

  it("nenhuma transition em `all` nem em custom property", () => {
    const off = rules.flatMap((r) =>
      decls(r.body, "transition")
        .flatMap(segments)
        .filter((seg) => /^(all|--[\w-]+)\b/.test(seg))
        .map((seg) => `${r.sel} { ${seg} }`),
    );
    expect(off).toEqual([]);
  });
});

describe("camadas", () => {
  it("os --z-* do :root sobem na ordem do shell", () => {
    const order = ["--z-tip", "--z-popover", "--z-selbar", "--z-panel", "--z-notice", "--z-scrim",
                   "--z-drawer", "--z-palette", "--z-toast", "--z-menu", "--z-hud"];
    const vals = order.map((t) => Number(css.match(new RegExp(`${t}\\s*:\\s*(\\d+)`))?.[1]));
    expect(vals.every((v) => Number.isFinite(v))).toBe(true);
    for (let i = 1; i < vals.length; i++) expect(vals[i]).toBeGreaterThan(vals[i - 1]);
  });
});

describe("forma", () => {
  it("border-radius só da escala (--radius-*, 50% ou herdado)", () => {
    const off = rules.flatMap((r) =>
      decls(r.body, "border-radius")
        .filter((v) => !v.split(/\s+/).every((t) => /^var\(--radius-[\w]+\)$/.test(t) || ["50%", "0", "inherit"].includes(t)))
        .map((v) => `${r.sel} { border-radius: ${v} }`),
    );
    expect(off).toEqual([]);
  });
});

describe("fundo animado: desfoque do ambient no 2D", () => {
  it("o blur do .app-bg vem de --bg-blur (knob Desfoque do Tweaks), com os 8 px de sempre como reserva", () => {
    const r = rules.find((x) => x.sel === '.app-bg[data-mode="ambient"]:not([data-engine="webgl"])');
    expect(r).toBeTruthy();
    // Só o raio do desfoque é variável: saturação e opacidade do ambient ficam.
    expect(decls(r!.body, "filter")).toEqual(["blur(var(--bg-blur, 8px)) saturate(0.9)"]);
    expect(decls(r!.body, "opacity")).toEqual(["0.80"]);
  });

  it("--bg-blur nunca é declarada em regra de CSS: o App a grava no próprio .app-bg", () => {
    // No :root ela seria herdada pela árvore inteira e cada passo do slider
    // restilaria o app todo (a regra das custom properties no :root).
    expect(css).not.toMatch(/--bg-blur\s*:/);
  });
});
