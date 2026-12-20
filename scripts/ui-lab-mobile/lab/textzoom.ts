/* ============================================================
   ui-lab-mobile/lab/textzoom.ts — o "Tamanho da fonte" do Android.

   O WebView do Android aplica a fonte do sistema como zoom de TEXTO
   (WebSettings.textZoom = 100 x fontScale): todo font-size computado sai
   multiplicado, e largura, altura, padding, ícone e margem ficam como
   estão. O Chromium de desktop não expõe esse zoom (o
   `Emulation.setEmulatedOSTextScale` do CDP só mexe no tamanho padrão e
   em página com <meta name="text-scale">; medido em 20/12/2026, texto em
   px não muda). Então o lab reescreve o CSS já carregado:

     modo `all` (padrão): os sete tokens `--fs-*`, todo `font-size` em px
       das regras (e do atalho `font`), o font-size inline e o tamanho
       padrão do navegador (16 px do texto, 13,33 px de botão e campo).
       É o que o aparelho faz: ele amplia TODO texto, não só o de token.
     modo `tokens`: só os sete tokens. Foi o método que reproduziu a foto
       do aparelho em 20/12/2026 (cartão "Início rápido" cortado); fica
       para conferir o modo `all` contra ele.

   Roda ANTES de o app montar (o lab importa o CSS do celular na entrada),
   para que nada do app meça a tela no tamanho errado.
   ============================================================ */

export type ZoomMode = "all" | "tokens";

const TOKENS = ["--fs-label", "--fs-meta", "--fs-body", "--fs-lead", "--fs-stat", "--fs-title", "--fs-display"];
const PX = /^\s*(\d*\.?\d+)px\s*$/;

export interface ZoomStats {
  scale: number;
  mode: ZoomMode;
  tokens: number;
  literals: number;
  inline: number;
}

export function applyTextZoom(scale: number, mode: ZoomMode): ZoomStats {
  const stats: ZoomStats = { scale, mode, tokens: 0, literals: 0, inline: 0 };
  (window as any).__LAB_TEXTZOOM__ = stats;
  if (!(scale > 0) || scale === 1) return stats;

  const mul = (v: string): string | null => {
    const m = PX.exec(v);
    return m ? `${+(parseFloat(m[1]) * scale).toFixed(4)}px` : null;
  };

  const visit = (style: CSSStyleDeclaration) => {
    for (const name of TOKENS) {
      const next = mul(style.getPropertyValue(name));
      if (next) {
        style.setProperty(name, next, style.getPropertyPriority(name));
        stats.tokens++;
      }
    }
    if (mode !== "all") return;
    const size = mul(style.getPropertyValue("font-size"));
    if (size) {
      style.setProperty("font-size", size, style.getPropertyPriority("font-size"));
      stats.literals++;
      return;
    }
    // Atalho `font` com var() fica "pendente": o longhand vem vazio e só o
    // texto do atalho existe. Tamanho por token já foi ampliado acima.
    const font = style.getPropertyValue("font");
    if (font && !/var\(--fs-/.test(font) && /\d*\.?\d+px/.test(font)) {
      style.setProperty(
        "font",
        font.replace(/(\d*\.?\d+)px/, (_, n) => `${+(parseFloat(n) * scale).toFixed(4)}px`),
        style.getPropertyPriority("font"),
      );
      stats.literals++;
    }
  };

  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      const r = rule as CSSStyleRule & { cssRules?: CSSRuleList };
      if (r.style && !(rule instanceof CSSFontFaceRule)) visit(r.style);
      if (r.cssRules?.length) walk(r.cssRules);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walk(sheet.cssRules);
    } catch {
      /* folha de outra origem: o app não tem nenhuma */
    }
  }

  if (mode === "all") {
    // Tamanho padrão do navegador: texto sem font-size e controles de
    // formulário. No começo do <head>, para qualquer regra do app vencer.
    const base = document.createElement("style");
    base.dataset.lab = "textzoom";
    base.textContent =
      `html{font-size:${16 * scale}px}` +
      `button,input,select,textarea{font-size:${+(13.3333 * scale).toFixed(4)}px}`;
    document.head.prepend(base);

    const done = new WeakMap<HTMLElement, string>();
    const inline = (el: Element) => {
      if (!(el instanceof HTMLElement)) return;
      const cur = el.style.fontSize;
      if (!cur || done.get(el) === cur) return;
      const next = mul(cur);
      if (!next) return;
      el.style.fontSize = next;
      done.set(el, el.style.fontSize);
      stats.inline++;
    };
    const sweep = (root: Element) => {
      inline(root);
      for (const el of Array.from(root.querySelectorAll("[style]"))) inline(el);
    };
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === "attributes") inline(m.target as Element);
        else for (const n of Array.from(m.addedNodes)) if (n instanceof Element) sweep(n);
      }
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
    sweep(document.documentElement);
  }
  return stats;
}
