import { describe, expect, it } from "vitest";
import {
  GL_WORST_AREA_Y,
  HERO_LIGHT_INK,
  HERO_MIN_RATIO,
  HERO_ON_LIGHT,
  HERO_VEIL_GL,
  grayForY,
  heroInk,
  over,
  parseCssAlpha,
  ratioOn,
  type HeroRole,
} from "./heroInk";
import { contrastRatio, relLuminance } from "./color";

/* Print do CEO (08/12/2026): título claro sobre a mancha quase branca da
   Riso, selo e valores da ficha invisíveis. O herói passa a ter véu +
   escala local; estes testes travam os pisos no pior ponto. */

const ROLES = Object.keys(HERO_LIGHT_INK) as HeroRole[];
const black = { r: 0, g: 0, b: 0 };
const worstGl = grayForY(GL_WORST_AREA_Y);
// Sem o véu: o pior ponto cru que as cenas podem pintar atrás do texto.
const unveiled = [black, worstGl];

const LIGHT_THEME = {
  canvas: { r: 250, g: 250, b: 250 },
  theme: {
    "--fg-1": { r: 23, g: 23, b: 23 },
    "--fg-2": { r: 38, g: 38, b: 38 },
    "--fg-4": { r: 82, g: 82, b: 82 },
    "--fg-5": { r: 115, g: 115, b: 115 },
    "--fg-7": { r: 176, g: 176, b: 176 },
  },
  accent: { r: 37, g: 99, b: 235 },
  tagBg: { rgb: { r: 239, g: 246, b: 255 }, alpha: 1 },
};
// Really Dark (tema do CEO): canvas #050505, acento de repouso #d6d6d6.
const DARK_THEME = {
  canvas: { r: 5, g: 5, b: 5 },
  theme: {
    "--fg-1": { r: 240, g: 240, b: 240 },
    "--fg-2": { r: 184, g: 184, b: 184 },
    "--fg-4": { r: 128, g: 128, b: 128 },
    "--fg-5": { r: 128, g: 128, b: 128 },
    "--fg-7": { r: 64, g: 64, b: 64 },
  },
  accent: { r: 214, g: 214, b: 214 },
  tagBg: { rgb: { r: 214, g: 214, b: 214 }, alpha: 0.12 },
};
const PINK = { r: 232, g: 143, b: 176 };

describe("grayForY / over / parseCssAlpha", () => {
  it("grayForY devolve a luminância pedida", () => {
    const g = grayForY(0.25);
    const hex = "#" + [g.r, g.g, g.b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
    expect(Math.abs((relLuminance(hex) ?? 0) - 0.25)).toBeLessThan(0.005);
  });
  it("over compõe em sRGB", () => {
    expect(over(black, 0.4, { r: 100, g: 200, b: 50 })).toEqual({ r: 60, g: 120, b: 30 });
  });
  it("parseCssAlpha lê rgba e hex", () => {
    expect(parseCssAlpha("rgba(10, 20, 30, 0.12)")).toEqual({ rgb: { r: 10, g: 20, b: 30 }, alpha: 0.12 });
    expect(parseCssAlpha("#eff6ff")).toEqual({ rgb: { r: 239, g: 246, b: 255 }, alpha: 1 });
    expect(parseCssAlpha("")).toBeNull();
  });
});

describe("heroInk — WebGL (canvas preto, pior área 0,25)", () => {
  for (const [name, t] of [["tema claro", LIGHT_THEME], ["tema escuro", DARK_THEME]] as const) {
    it(`${name}: todo papel passa no pior ponto já com o véu`, () => {
      const h = heroInk({ gl: true, canvas: t.canvas, theme: t.theme, accent: t.accent })!;
      for (const s of h.surfaces) {
        for (const r of ROLES) expect(ratioOn(h.vars[r]!, s)).toBeGreaterThanOrEqual(HERO_MIN_RATIO[r]);
      }
      expect(ratioOn(h.vars["--np-tag-fg"]!, h.tagSurface)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("a escala é clara mesmo com tema claro (o --fg-1 escuro do tema sumia no preto)", () => {
    const h = heroInk({ gl: true, canvas: LIGHT_THEME.canvas, theme: LIGHT_THEME.theme, accent: LIGHT_THEME.accent })!;
    expect(relLuminance(h.vars["--np-fg-1"]!)!).toBeGreaterThan(0.8);
    expect(ratioOn(h.vars["--np-fg-1"]!, black)).toBeGreaterThan(15);
  });

  it("o véu é necessário: sem ele o tom mais apagado não passaria no pior ponto", () => {
    const h = heroInk({ gl: true, canvas: null, accent: null })!;
    expect(ratioOn(h.vars["--np-fg-5"]!, worstGl)).toBeLessThan(4.5);
    expect(h.vars["--np-veil"]).toBe(`rgba(0, 0, 0, ${HERO_VEIL_GL})`);
  });

  it("hierarquia: título > artista > rótulos > álbum, todos acima do piso", () => {
    const h = heroInk({ gl: true, canvas: null, accent: null })!;
    const s = h.surfaces[1];
    const r = (v: HeroRole) => ratioOn(h.vars[v]!, s);
    expect(r("--np-fg-1")).toBeGreaterThan(r("--np-fg-2"));
    expect(r("--np-fg-2")).toBeGreaterThan(r("--np-fg-4"));
    expect(r("--np-fg-4")).toBeGreaterThan(r("--np-fg-5"));
  });

  it("selo: acento rosa clareia até 4,5:1 e guarda o matiz", () => {
    const h = heroInk({ gl: true, canvas: null, accent: PINK })!;
    const fg = h.vars["--np-tag-fg"]!;
    expect(ratioOn(fg, h.tagSurface)).toBeGreaterThanOrEqual(4.5);
    const rgb = parseCssAlpha(fg)!.rgb;
    expect(rgb.r).toBeGreaterThan(rgb.g); // segue rosado
    expect(h.vars["--np-tag-bg"]).toBe("rgba(232, 143, 176, 0.12)");
  });

  it("botão primário claro com texto escuro passa folgado", () => {
    const h = heroInk({ gl: true, canvas: null, accent: null })!;
    const y1 = relLuminance(h.vars["--np-fg-1"]!)!;
    expect(contrastRatio(y1, relLuminance(HERO_ON_LIGHT)!)).toBeGreaterThan(12);
  });
});

describe("heroInk — fundo 2D (canvas do tema)", () => {
  it("tema claro: mantém a escala escura do tema e o véu é da cor do canvas (não escurece)", () => {
    const h = heroInk({ gl: false, ...LIGHT_THEME })!;
    expect(h.vars["--np-fg-1"]).toBe("#171717");
    expect(h.vars["--np-fg-5"]).toBe("#737373");
    expect(h.vars["--np-veil"]).toBe("rgba(250, 250, 250, 0.5)");
    for (const r of ROLES) expect(ratioOn(h.vars[r]!, LIGHT_THEME.canvas)).toBeGreaterThanOrEqual(HERO_MIN_RATIO[r]);
    expect(h.vars["--np-tag-bg"]).toBeUndefined();
    expect(ratioOn(h.vars["--np-tag-fg"]!, h.tagSurface)).toBeGreaterThanOrEqual(4.5);
  });

  it("tema escuro: tons abaixo do piso sobem só até ele", () => {
    const h = heroInk({ gl: false, ...DARK_THEME })!;
    expect(h.vars["--np-fg-1"]).toBe("#f0f0f0");
    for (const r of ROLES) expect(ratioOn(h.vars[r]!, DARK_THEME.canvas)).toBeGreaterThanOrEqual(HERO_MIN_RATIO[r]);
    expect(ratioOn(h.vars["--np-tag-fg"]!, h.tagSurface)).toBeGreaterThanOrEqual(4.5);
  });

  it("sem canvas legível não mede (o CSS cai na escala do tema)", () => {
    expect(heroInk({ gl: false, canvas: null, accent: null })).toBeNull();
  });
});

/** Tabela do relatório: papel x pior fundo, com e sem a zona de leitura. */
describe("heroInk — tabela de contraste (relatório)", () => {
  it("imprime", () => {
    const rows: string[] = [];
    const fmt = (n: number) => n.toFixed(2).replace(".", ",");
    const gl = heroInk({ gl: true, canvas: null, accent: PINK })!;
    for (const r of ROLES) {
      rows.push(`WebGL ${r} ${gl.vars[r]} sem véu ${fmt(Math.min(...unveiled.map((s) => ratioOn(gl.vars[r]!, s))))} com véu ${fmt(Math.min(...gl.surfaces.map((s) => ratioOn(gl.vars[r]!, s))))}`);
    }
    for (const [name, t] of [["2D claro", LIGHT_THEME], ["2D escuro", DARK_THEME]] as const) {
      const h = heroInk({ gl: false, ...t })!;
      for (const r of ROLES) {
        const tone = t.theme[r.replace("np-", "") as keyof typeof t.theme];
        rows.push(`${name} ${r} tema ${fmt(ratioOn("#" + [tone.r, tone.g, tone.b].map((v) => v.toString(16).padStart(2, "0")).join(""), t.canvas))} -> ${h.vars[r]} ${fmt(ratioOn(h.vars[r]!, t.canvas))}`);
      }
    }
    if ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.HERO_TABLE) console.log(rows.join("\n"));
    expect(rows.length).toBe(15);
  });
});
