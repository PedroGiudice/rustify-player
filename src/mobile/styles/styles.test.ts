/* ============================================================
   styles.test.ts — regras de CSS do S24 que o jsdom não aplica.

   Lê tokens.css e app.css como texto e confere o que importa no
   aparelho: contraste do texto (A54), piso de 11 px (A63), alvos de
   toque (A59). Cada regra é procurada pelo seletor EXATO, no começo
   de linha; mudar o seletor sem atualizar aqui faz o teste acusar.
   ============================================================ */

import { beforeAll, describe, expect, it } from "vitest";
import { contrastRatio, hexToRgb, relLuminance } from "../../lib/color";

let tokens: Record<string, string> = {};
let css = "";

beforeAll(async () => {
  const NODE_FS = "node:fs";
  const { readFileSync } = await import(/* @vite-ignore */ NODE_FS);
  const root: string = (globalThis as any).process.cwd();
  const t: string = readFileSync(`${root}/src/mobile/styles/tokens.css`, "utf8");
  const a: string = readFileSync(`${root}/src/mobile/styles/app.css`, "utf8");
  css = `${t}\n${a}`;
  for (const m of t.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens[m[1]] ??= m[2].trim();
});

/** Corpo de TODAS as regras cujo seletor (lista inteira) é `sel`. */
function rules(src: string, sel: string): string[] {
  const out: string[] = [];
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`, "g");
  for (const m of src.matchAll(re)) out.push(m[1]);
  return out;
}

function prop(sel: string, name: string): string | null {
  let v: string | null = null;
  for (const body of rules(css, sel)) {
    const m = new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+);`).exec(body);
    if (m) v = m[1].trim();
  }
  return v;
}

/** Resolve `var(--x)` para o hex do token. */
function hex(v: string | null): string {
  const m = /var\((--[\w-]+)\)/.exec(v ?? "");
  const raw = m ? tokens[m[1]] : v;
  if (!raw || !/^#[0-9a-f]{3,6}$/i.test(raw)) throw new Error(`cor não resolvida: ${v}`);
  return raw.length === 4 ? `#${[...raw.slice(1)].map((c) => c + c).join("")}` : raw;
}

function over(fg: string, bg: string, alpha: number): string {
  const f = hexToRgb(fg)!, b = hexToRgb(bg)!;
  const c = (x: number, y: number) => Math.round(alpha * x + (1 - alpha) * y).toString(16).padStart(2, "0");
  return `#${c(f.r, b.r)}${c(f.g, b.g)}${c(f.b, b.b)}`;
}

const ratio = (fg: string, bg: string) => contrastRatio(relLuminance(fg)!, relLuminance(bg)!);

describe("contraste do texto no S24 (A54)", () => {
  // Texto que se lê de relance, cada um com a superfície em que aparece.
  const TEXT: Array<[string, string]> = [
    [".trk .dur", "--s-c"],
    [".tab", "--s-low"],
    [".searchfield input::placeholder", "--s-c"],
    [".stile__l", "--s-c"],
    [".aitem__l", "--s-c"],
    [".stcard__tags", "--s-c"],
  ];
  for (const [sel, surface] of TEXT) {
    it(`${sel} fica em 4,5:1 ou mais sobre ${surface}`, () => {
      expect(ratio(hex(prop(sel, "color")), hex(`var(${surface})`))).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("segmentado inativo em 4,5:1 sobre --s-high", () => {
    expect(ratio(hex(prop(".seg button", "color")), hex("var(--s-high)"))).toBeGreaterThanOrEqual(4.5);
  });

  it("letra inativa em 4,5:1 sobre o véu (~#050505), com a opacidade aplicada", () => {
    const veil = "#050505";
    const a = parseFloat(prop(".np .lrail p", "opacity") ?? "1");
    const fg = over(hex(prop(".np .lrail p", "color")), veil, a);
    expect(ratio(fg, veil)).toBeGreaterThanOrEqual(4.5);
  });
});

/** Valor em px, resolvendo `var(--x)` para o token. */
function px(v: string | null): number {
  const m = /var\((--[\w-]+)\)/.exec(v ?? "");
  const raw = m ? tokens[m[1]] : v;
  const n = parseFloat(raw ?? "");
  if (!Number.isFinite(n)) throw new Error(`px não resolvido: ${v}`);
  return n;
}

/** padding-top explícito ou o 1º valor do atalho `padding`. */
const padTop = (sel: string) => px(prop(sel, "padding-top") ?? (prop(sel, "padding") ?? "").split(/\s+/)[0]);

describe("alvos de toque no S24 (A59)", () => {
  it("o token do alvo mínimo é 44 px", () => {
    expect(px("var(--tap-min)")).toBe(44);
  });

  for (const sel of [".iconbtn", ".iconbtn.sm"]) {
    it(`${sel} tem 44x44`, () => {
      expect(px(prop(sel, "width"))).toBeGreaterThanOrEqual(44);
      expect(px(prop(sel, "height"))).toBeGreaterThanOrEqual(44);
    });
  }

  it("segmentado com 40 px de botão (o contêiner fecha 44)", () => {
    expect(px(prop(".seg button", "min-height"))).toBeGreaterThanOrEqual(40);
  });

  it("botão de seleção com 44 px", () => {
    expect(px(prop(".selbtn", "min-height"))).toBeGreaterThanOrEqual(44);
  });

  it("chip estende o alvo por ::after sem crescer a pílula", () => {
    expect(rules(css, ".chip::after").length).toBe(1);
    expect(prop(".chip", "position")).toBe("relative");
  });

  it("link do cabeçalho de seção e artista/álbum do Now Playing têm alvo vertical", () => {
    expect(padTop(".sec-head .sec-head-link")).toBeGreaterThanOrEqual(14);
    expect(padTop(".np .npmeta__link")).toBeGreaterThanOrEqual(12);
  });
});

describe("movimento do S24 (A60)", () => {
  it("tokens do desktop: curvas e durações", () => {
    expect(tokens["--ease-out"]).toBe("cubic-bezier(0.16, 1, 0.3, 1)");
    expect(tokens["--ease-in"]).toBe("cubic-bezier(0.4, 0, 1, 1)");
    for (const [k, v] of [["--dur-base", "0.15s"], ["--dur-med", "0.18s"], ["--dur-enter", "0.24s"],
      ["--dur-screen", "0.36s"], ["--dur-press", "0.08s"]]) expect(tokens[k], k).toBe(v);
    // a curva Material saiu
    expect(css).not.toContain("cubic-bezier(0.4, 0, 0.2, 1)");
  });

  it("Now Playing sobe em --dur-screen e desce em --dur-med com --ease-in", () => {
    expect(prop(".np", "transition")).toBe("transform var(--dur-med) var(--ease-in)");
    expect(prop(".np[data-open]", "transition-duration")).toBe("var(--dur-screen)");
    expect(prop(".np[data-open]", "transition-timing-function")).toBe("var(--ease-out)");
  });

  it("o trilho da letra desliza em --dur-screen, não em 600 ms", () => {
    expect(prop(".np .lrail", "transition")).toBe("transform var(--dur-screen) var(--ease-out)");
  });

  it("toque afunda aba, chip e cards; o transporte não anima", () => {
    expect(prop(".tab:active", "transform")).toBe("scale(0.96)");
    expect(prop(".chip:active", "transform")).toBe("scale(0.96)");
    expect(prop(".qs:active", "transform")).toBe("scale(0.985)");
    expect(css).not.toMatch(/\.fab:active|\.ctrls \.iconbtn:active/);
  });
});

/* Medido no S24 em 20/12/2026: uma transição reescrita em laço (o medidor
   do mini, 25 vezes por segundo) nunca termina, e o compositor redesenha a
   tela inteira a 120 Hz por causa dela: ~175 mA. O mesmo vale para
   `animation: ... infinite`. Movimento contínuo no celular anda no relógio
   de quadros (frameClock.ts), não no CSS. */
describe("bateria: nada anima em laço por CSS", () => {
  it("o medidor do mini não tem transição: quem o move é o relógio de quadros", () => {
    expect(rules(css, ".vu i").length).toBeGreaterThan(0);
    expect(prop(".vu i", "transition")).toBeNull();
  });

  it("nenhuma animação CSS infinita", () => {
    expect(css).not.toMatch(/\binfinite\b/);
  });
});

describe("escala de texto e raio do S24 (A63)", () => {
  it("escala --fs-* declarada", () => {
    expect(tokens["--fs-label"]).toBe("11px");
    expect(tokens["--fs-meta"]).toBe("11.5px");
    expect(tokens["--fs-body"]).toBe("13.5px");
    expect(tokens["--fs-lead"]).toBe("17px");
    expect(tokens["--fs-stat"]).toBe("19px");
    expect(tokens["--fs-title"]).toBe("23px");
    expect(tokens["--fs-display"]).toBe("28px");
  });

  it("nenhum texto abaixo do piso de 11 px", () => {
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
    const shorthand = [...css.matchAll(/\bfont:\s*[^;]*?(\d+(?:\.\d+)?px)/g)].map((m) => m[1]);
    for (const v of [...sizes, ...shorthand]) {
      const n = v.startsWith("var(") ? px(v) : parseFloat(v);
      if (Number.isFinite(n)) expect(n, v).toBeGreaterThanOrEqual(11);
    }
  });

  it("raio só por token (pílula para barras finas, --r-2xl na folha)", () => {
    const lits = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1].trim());
    for (const v of lits) expect(v, v).toMatch(/^(var\(--r-[\w-]+\)\s*)+(0\s*)*$|^var\(--r-[\w-]+\) var\(--r-[\w-]+\) 0 0$/);
  });

  it("regras mortas saíram", () => {
    for (const sel of [".sec-title", ".scroll", ".ico18 .icon", ".rowitem .rv"]) {
      expect(rules(css, sel), sel).toHaveLength(0);
    }
  });
});

/* O S24 do dono roda com a fonte do sistema em 1,5 e o WebView aplica isso a
   todo texto: 17 px viram 25,5 e o título do cartão de atalho quebra em duas
   linhas. Com a altura travada, a contagem saía cortada pela borda (20/12/2026). */
describe("texto maior que o desenhado (fonte do sistema do aparelho)", () => {
  it("o cartão de atalho cresce com o texto: altura mínima, nunca fixa", () => {
    expect(prop(".qs", "height")).toBeNull();
    expect(prop(".qs", "min-height")).toBe("112px");
  });

  it("título em duas linhas não encosta no rótulo nem na contagem", () => {
    expect(prop(".qs", "gap")).toBe("6px");
  });

  /* Varredura no laboratório do celular (scripts/ui-lab-mobile, 20/12/2026):
     cada caso abaixo saiu de uma foto em 1,5. Na fonte 1 a tela segue igual
     enquanto o texto cabe; texto que já não cabia na fonte 1 (nome comprido)
     passa a quebrar lá também, em vez de cortar. */

  it("Now Playing: o selo de origem cede a linha em vez de o álbum sumir", () => {
    // "PLAYLIST Kaio Trevo · Concreto Morno" não cabe numa linha em 1,5. Com
    // nowrap sobrava "Kaio Trevo · …": o link do álbum saía da tela.
    expect(prop(".np .artist", "flex-wrap")).toBe("wrap");
    expect(prop(".np .npmeta", "max-width")).toBe("100%");
    // A regra antiga cortava o último filho inteiro; não pode voltar.
    expect(rules(css, ".np .artist span:last-child")).toHaveLength(0);
  });

  it("Now Playing: artista e álbum cortam cada um dentro de si", () => {
    // Botão é bloco indivisível: com as reticências no pai, o álbum inteiro
    // virava "…". Cada link segura as suas.
    expect(prop(".np .npmeta", "display")).toBe("flex");
    for (const [name, value] of [
      ["min-width", "0"],
      ["overflow", "hidden"],
      ["text-overflow", "ellipsis"],
      ["white-space", "nowrap"],
    ]) {
      expect(prop(".np .npmeta__link", name), name).toBe(value);
    }
    // O separador " · " é item de flex: sem `pre` os espaços somem.
    expect(prop(".np .npmeta > span", "white-space")).toBe("pre");
  });

  it("Now Playing: a linha de qualidade quebra em vez de perder o fim", () => {
    // "Opus 192 · original FLAC, qualidade de CD" terminava em "qualidad…".
    expect(prop(".np .npq", "white-space")).toBeNull();
    for (const name of ["white-space", "overflow", "text-overflow"]) {
      expect(prop(".np .npq span", name), name).toBeNull();
    }
    expect(prop(".np .npq span", "overflow-wrap")).toBe("anywhere");
    // Em duas linhas o ponto de estado fica na primeira, não no meio do bloco.
    expect(prop(".np .npq", "align-items")).toBe("flex-start");
    expect(prop(".np .npq::before", "margin-top")).toBe("calc((1lh - 6px) / 2)");
  });

  it("Stations: nome e etiquetas quebram em vez de cortar", () => {
    // O cartão é o único lugar em que o nome e a origem da station aparecem:
    // "seed · dos seus favoritos" virava "seed · dos seus fav…" na tela estreita.
    for (const sel of [".stcard__n", ".stcard__tags"]) {
      for (const name of ["white-space", "overflow", "text-overflow"]) {
        expect(prop(sel, name), `${sel} ${name}`).toBeNull();
      }
      expect(prop(sel, "overflow-wrap"), sel).toBe("anywhere");
    }
  });

  it("Ajustes > Sobre: o identificador quebra em vez de cortar", () => {
    // "dev.cmr.rustifyplayer" virava "dev.cmr.rustif…" na coluna de meia tela.
    expect(prop(".aitem__v", "overflow-wrap")).toBe("anywhere");
    expect(prop(".aitem__v", "text-overflow")).toBeNull();
  });

  it("Ajustes: o botão desce quando o texto ao lado ficaria espremido", () => {
    // "Baixar e instalar" deixava o texto numa coluna de 158 px: rótulo em
    // duas linhas e explicação em cinco. A base é em `lh` (altura de linha
    // real), que acompanha o texto do aparelho. Px não separa a fonte 1 da
    // 1,5; `em` ignora o zoom de texto; `ch` cai num valor reserva aqui,
    // porque o Inter 400 tem uma face latin-ext sem o "0" por cima.
    expect(prop(".setrow--inline", "flex-wrap")).toBe("wrap");
    expect(prop(".setrow--inline > div:first-child", "flex")).toMatch(/^1 1 \d+(\.\d+)?lh$/);
    // Entre o texto e o botão que desceu, o mesmo vão das linhas empilhadas.
    expect(prop(".setrow--inline", "gap")).toBe(`${prop(".setrow", "gap")} 14px`);
  });

  it("mensagem com caminho ou endereço quebra dentro da tela", () => {
    // O erro de leitura traz "/storage/emulated/0/Music/.rustify/manifest.json":
    // sem espaço para quebrar, passava da borda e a tela ganhava rolagem lateral.
    for (const sel of [".empty .e1", ".empty .e2", ".setrow__hint"]) {
      expect(prop(sel, "overflow-wrap"), sel).toBe("anywhere");
    }
    // O aviso flutuante fica de fora de propósito: a largura dele sai do
    // texto, e `anywhere` o estreitaria também na fonte 1 (decisão do dono).
    expect(prop(".toast", "overflow-wrap")).toBeNull();
  });

  it("ações do vazio crescem com o texto até a largura da tela", () => {
    // Travado em 260 px, "Continuar Petals & Brass" virava "Continuar Petals & Br…".
    // 260 segue como largura na fonte 1 (o teto em `lh` fica abaixo dela); com
    // o texto maior o teto cresce junto, até a largura da tela.
    expect(prop(".empty__acts", "width")).toBe("fit-content");
    expect(prop(".empty__acts", "min-width")).toBe("min(260px, 100%)");
    expect(prop(".empty__acts", "max-width")).toBe("min(100%, max(260px, 13lh))");
  });

  it("mini player e tabbar com altura mínima, nunca fixa", () => {
    // Em 1,5 sobram 3 a 6 px; a regra do DESIGN.md vale antes de faltar.
    for (const sel of [".mini", ".dock .mini", ".tabbar", ".dock .tabbar"]) {
      expect(prop(sel, "height"), sel).toBeNull();
    }
    expect(prop(".mini", "min-height")).toBe("var(--mini-h)");
    expect(prop(".dock .mini", "min-height")).toBe("60px");
    expect(prop(".tabbar", "min-height")).toBe("var(--tabbar-h)");
    expect(prop(".dock .tabbar", "min-height")).toBe("52px");
  });
});
