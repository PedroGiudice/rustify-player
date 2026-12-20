/* ============================================================
   ui-lab-mobile/lab/audit.ts — mede o que o olho perde na foto.

   Roda na página, depois da cena pronta, e devolve em JSON:
     corte        texto cortado por um contêiner com overflow oculto (sem
                  reticências): linha que sai pela borda de um cartão de
                  altura fixa, palavra longa que passa da tela;
     vazamento    texto que passa da caixa do contêiner sem ser cortado
                  (desenha por cima do vizinho ou para fora do cartão);
     reticencias  texto truncado com "…" (previsto no desenho; o relatório
                  separa o que só trunca na fonte maior);
     sobreposicao dois textos visíveis ocupando o mesmo lugar;
     rolagem-x    a tela ficou mais larga que o aparelho;
   e mais duas listas para comparar entre escalas: `texts` (cada texto com
   tamanho de fonte, nº de linhas e caixa) e `targets` (cada alvo de toque
   com largura e altura, já somando a área do ::after).

   Só olha a camada da frente: folha aberta > Now Playing aberto > tela.
   A letra do Now Playing (.lyrics) é cortada de propósito e fica de fora.
   ============================================================ */

export interface Finding {
  kind: "corte" | "vazamento" | "reticencias" | "sobreposicao" | "rolagem-x";
  key: string;
  text: string;
  detail: string;
  box: number[];
}

export interface TextBox {
  key: string;
  text: string;
  font: number;
  lines: number;
  box: number[];
}

export interface Target {
  key: string;
  label: string;
  w: number;
  h: number;
}

export interface Audit {
  layer: string;
  viewport: number[];
  findings: Finding[];
  texts: TextBox[];
  targets: Target[];
}

interface R {
  l: number;
  t: number;
  r: number;
  b: number;
}

/** Cortado por desenho: a letra desliza atrás de uma máscara. */
const CLIP_OK = ".np .lyrics, .np .lrail";
const round = (n: number) => Math.round(n * 10) / 10;
const box = (r: R) => [round(r.l), round(r.t), round(r.r - r.l), round(r.b - r.t)];
const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function layerRoot(): { el: Element; name: string } {
  const sheet = document.querySelector(".sheet[data-open] .panel");
  if (sheet) return { el: sheet, name: "folha" };
  const np = document.querySelector(".np[data-open]");
  if (np) return { el: np, name: "now-playing" };
  return { el: document.querySelector(".shell") ?? document.body, name: "tela" };
}

function keyOf(el: Element, root: Element): string {
  const parts: string[] = [];
  for (let e: Element | null = el; e && e !== root.parentElement; e = e.parentElement) {
    const cls = typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/)[0]}` : "";
    const tag = `${e.tagName.toLowerCase()}${cls}`;
    const same = e.parentElement
      ? Array.from(e.parentElement.children).filter((c) => c.tagName === e!.tagName && c.className === e!.className)
      : [e];
    parts.unshift(same.length > 1 ? `${tag}[${same.indexOf(e) + 1}]` : tag);
    if (e === root) break;
  }
  return parts.join(">");
}

function shown(el: Element): boolean {
  if (el.closest("[inert]")) return false;
  const cs = getComputedStyle(el);
  if (cs.visibility === "hidden" || cs.display === "none") return false;
  return el.getClientRects().length > 0;
}

/** Caixas de linha do texto DIRETO do elemento. */
function lineRects(el: Element): R[] {
  const out: R[] = [];
  const range = document.createRange();
  for (const n of Array.from(el.childNodes)) {
    if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim()) continue;
    range.selectNodeContents(n);
    for (const r of Array.from(range.getClientRects())) {
      if (r.width > 0.5 && r.height > 0.5) out.push({ l: r.left, t: r.top, r: r.right, b: r.bottom });
    }
  }
  return out;
}

const union = (rs: R[]): R => ({
  l: Math.min(...rs.map((r) => r.l)),
  t: Math.min(...rs.map((r) => r.t)),
  r: Math.max(...rs.map((r) => r.r)),
  b: Math.max(...rs.map((r) => r.b)),
});

function lineCount(rs: R[]): number {
  const tops: number[] = [];
  for (const r of rs) if (!tops.some((t) => Math.abs(t - r.t) < 3)) tops.push(r.t);
  return tops.length;
}

/** Caixa interna (sem as bordas) de um elemento. */
function inner(el: Element): R {
  const r = el.getBoundingClientRect();
  const l = r.left + el.clientLeft;
  const t = r.top + el.clientTop;
  return { l, t, r: l + el.clientWidth, b: t + el.clientHeight };
}

const clips = (v: string) => v === "hidden" || v === "clip";
const scrolls = (v: string) => v === "auto" || v === "scroll";

export function audit(): Audit {
  const { el: root, name } = layerRoot();
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const add = (f: Finding) => {
    const id = `${f.kind}|${f.key}`;
    if (seen.has(id)) return;
    seen.add(id);
    findings.push(f);
  };

  const scopes: Element[] = [root];
  const toast = document.querySelector(".toast");
  if (toast) scopes.push(toast);

  const texts: TextBox[] = [];
  /** Texto visível (já recortado pelos contêineres) para o teste de sobreposição. */
  const visibleLines: { el: Element; key: string; text: string; rects: R[] }[] = [];

  for (const scope of scopes) {
    const all = [scope, ...Array.from(scope.querySelectorAll("*"))];
    for (const el of all) {
      if (!shown(el)) continue;
      const rects = lineRects(el);
      if (!rects.length) continue;
      const cs = getComputedStyle(el);
      const font = parseFloat(cs.fontSize) || 0;
      const text = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const key = keyOf(el, scope);
      const u = union(rects);
      texts.push({ key, text: short(text), font: round(font), lines: lineCount(rects), box: box(u) });

      // Sobe pelos contêineres: quem corta, quem deixa vazar, quem rola.
      const tolX = 1.5;
      const tolY = Math.max(2, font * 0.3);
      let openX = true;
      let openY = true;
      let clip: R = { l: -1e6, t: -1e6, r: 1e6, b: 1e6 };
      const inLyrics = !!el.closest(CLIP_OK);
      for (let a: Element | null = el; a && (openX || openY); a = a === scope ? null : a.parentElement) {
        const acs = getComputedStyle(a);
        const ib = inner(a);
        const ellipsis = acs.textOverflow === "ellipsis";
        if (openX) {
          const out = Math.max(u.r - ib.r, ib.l - u.l);
          if (scrolls(acs.overflowX)) openX = false;
          else if (out > tolX) {
            if (clips(acs.overflowX)) {
              if (!ellipsis && !inLyrics) {
                add({ kind: "corte", key, text: short(text), detail: `${round(out)} px cortados na horizontal por ${keyOf(a, scope)}`, box: box(u) });
              }
            } else if (a !== el) {
              add({ kind: "vazamento", key, text: short(text), detail: `passa ${round(out)} px da largura de ${keyOf(a, scope)}`, box: box(u) });
            }
            openX = false;
          }
          if (clips(acs.overflowX) || scrolls(acs.overflowX)) clip = { ...clip, l: Math.max(clip.l, ib.l), r: Math.min(clip.r, ib.r) };
        }
        if (openY) {
          const out = Math.max(u.b - ib.b, ib.t - u.t);
          if (scrolls(acs.overflowY)) openY = false;
          else if (out > tolY) {
            if (clips(acs.overflowY)) {
              if (!inLyrics) {
                add({ kind: "corte", key, text: short(text), detail: `${round(out)} px cortados na vertical por ${keyOf(a, scope)}`, box: box(u) });
              }
            } else if (a !== el) {
              add({ kind: "vazamento", key, text: short(text), detail: `passa ${round(out)} px da altura de ${keyOf(a, scope)}`, box: box(u) });
            }
            openY = false;
          }
          if (clips(acs.overflowY) || scrolls(acs.overflowY)) clip = { ...clip, t: Math.max(clip.t, ib.t), b: Math.min(clip.b, ib.b) };
        }
      }
      // O recorte completo (todos os ancestrais, não só até o primeiro achado).
      for (let a: Element | null = el.parentElement; a; a = a.parentElement) {
        const acs = getComputedStyle(a);
        const ib = inner(a);
        if (acs.overflowX !== "visible") clip = { ...clip, l: Math.max(clip.l, ib.l), r: Math.min(clip.r, ib.r) };
        if (acs.overflowY !== "visible") clip = { ...clip, t: Math.max(clip.t, ib.t), b: Math.min(clip.b, ib.b) };
      }
      if (parseFloat(cs.opacity) > 0.05 && !el.closest("[data-leaving]")) {
        const pad = font * 0.15; // a caixa da linha é mais alta que a tinta do glifo
        const vis = rects
          .map((r) => ({ l: Math.max(r.l, clip.l), t: Math.max(r.t + pad, clip.t), r: Math.min(r.r, clip.r), b: Math.min(r.b - pad, clip.b) }))
          .filter((r) => r.r - r.l > 1 && r.b - r.t > 1);
        if (vis.length) visibleLines.push({ el, key, text: short(text, 40), rects: vis });
      }
    }

    // Reticências: previsto no desenho; o relatório compara as escalas.
    for (const el of [scope, ...Array.from(scope.querySelectorAll("*"))]) {
      if (!shown(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.textOverflow !== "ellipsis" || !clips(cs.overflowX)) continue;
      const hidden = el.scrollWidth - el.clientWidth;
      if (hidden <= 1) continue;
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const shownPct = Math.round((100 * el.clientWidth) / el.scrollWidth);
      add({
        kind: "reticencias",
        key: keyOf(el, scope),
        text: short(text),
        detail: `cabe ${shownPct}% do texto (${el.clientWidth} de ${el.scrollWidth} px)`,
        box: box(inner(el)),
      });
    }

    // Bloco com altura travada e conteúdo maior, mesmo sem texto direto.
    for (const el of Array.from(scope.querySelectorAll("*"))) {
      if (!shown(el) || el.matches(CLIP_OK) || el.closest(CLIP_OK)) continue;
      const cs = getComputedStyle(el);
      if (!clips(cs.overflowY) || cs.textOverflow === "ellipsis") continue;
      const hidden = el.scrollHeight - el.clientHeight;
      if (hidden <= 3 || !(el.textContent ?? "").trim()) continue;
      add({
        kind: "corte",
        key: keyOf(el, scope),
        text: short((el.textContent ?? "").replace(/\s+/g, " ").trim()),
        detail: `conteúdo ${hidden} px mais alto que a caixa (${el.clientHeight} px)`,
        box: box(inner(el)),
      });
    }
  }

  // Sobreposição entre textos visíveis de elementos diferentes.
  for (let i = 0; i < visibleLines.length; i++) {
    for (let j = i + 1; j < visibleLines.length; j++) {
      const a = visibleLines[i];
      const b = visibleLines[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      let hit: R | null = null;
      for (const ra of a.rects) {
        for (const rb of b.rects) {
          const w = Math.min(ra.r, rb.r) - Math.max(ra.l, rb.l);
          const h = Math.min(ra.b, rb.b) - Math.max(ra.t, rb.t);
          if (w > 2 && h > 2) hit = { l: Math.max(ra.l, rb.l), t: Math.max(ra.t, rb.t), r: Math.min(ra.r, rb.r), b: Math.min(ra.b, rb.b) };
        }
      }
      if (hit) {
        add({
          kind: "sobreposicao",
          key: `${a.key} × ${b.key}`,
          text: `"${a.text}" sobre "${b.text}"`,
          detail: `${round(hit.r - hit.l)} x ${round(hit.b - hit.t)} px em comum`,
          box: box(hit),
        });
      }
    }
  }

  // A tela não pode ficar mais larga que o aparelho.
  const view = document.querySelector(".view");
  if (name === "tela" && view && view.scrollWidth > view.clientWidth + 1) {
    add({
      kind: "rolagem-x",
      key: ".view",
      text: "",
      detail: `conteúdo com ${view.scrollWidth} px numa tela de ${view.clientWidth} px`,
      box: box(inner(view)),
    });
  }

  // Alvos de toque, com a área que o ::after acrescenta.
  const targets: Target[] = [];
  for (const scope of scopes) {
    for (const el of Array.from(scope.querySelectorAll("button, [role=button], [role=slider], input, a[href]"))) {
      if (!shown(el)) continue;
      const r = el.getBoundingClientRect();
      let w = r.width;
      let h = r.height;
      const after = getComputedStyle(el, "::after");
      if (after.content !== "none" && after.position === "absolute") {
        const n = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
        w += Math.max(0, -n(after.left)) + Math.max(0, -n(after.right));
        h += Math.max(0, -n(after.top)) + Math.max(0, -n(after.bottom));
      }
      const label = el.getAttribute("aria-label") ?? (el.textContent ?? "").replace(/\s+/g, " ").trim();
      targets.push({ key: keyOf(el, scope), label: short(label, 40), w: round(w), h: round(h) });
    }
  }

  return { layer: name, viewport: [window.innerWidth, window.innerHeight], findings, texts, targets };
}
