#!/usr/bin/env node
/* ============================================================
   compare.mjs — o conserto mexeu na tela em que não devia?

   Compara a GEOMETRIA de duas rodadas do capture.mjs (antes e depois de uma
   mudança de CSS), cena por cena, na mesma escala de fonte: posição e tamanho
   de cada texto, número de linhas e tamanho de cada alvo de toque, lidos dos
   .json de auditoria. Serve para provar "na fonte 1 nada mudou" sem depender
   do olho nem dos pixels (o fundo animado muda de foto para foto).

     cp -r .impeccable/captures/mobile .impeccable/captures/mobile-antes
     # ...muda o CSS...
     node scripts/ui-lab-mobile/capture.mjs --build --shots all
     node scripts/ui-lab-mobile/compare.mjs .impeccable/captures/mobile-antes .impeccable/captures/mobile --fs 1

   --fs 1 | 1.5   escala a comparar (padrão 1)
   --tol 0.6      diferença em px que conta como mudança (padrão 0,6)
   --all          lista todas as diferenças (padrão: 12 por cena)
   --pairs        para cada cena que mudou, grava a foto de antes e a de depois
                  lado a lado em <pasta-depois>/antes-depois--<cena>.png

   Duas coisas não contam como mudança: a tela inteira deslocada pelo mesmo
   tanto na vertical (a cena rolou até outro ponto) e número que muda sozinho
   de uma foto para outra (fps medido, tempo): os dígitos do texto não entram
   na identidade dele.

   Sai com código 1 se alguma cena mudou.
   ============================================================ */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const dirs = argv.filter((a, i) => !a.startsWith("--") && !/^--(fs|tol)$/.test(argv[i - 1] ?? ""));
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
if (dirs.length !== 2) {
  console.error("uso: compare.mjs <pasta-antes> <pasta-depois> [--fs 1] [--tol 0.6] [--all] [--pairs]");
  process.exit(2);
}
const [A, B] = dirs;
const scale = Number(opt("fs", "1"));
const fsTag = `--f${Math.round(scale * 100)}`;
const tol = Number(opt("tol", "0.6"));
const showAll = argv.includes("--all");
const pairImage = argv.includes("--pairs") ? (await import("./pair.mjs")).pairImage : null;

const near = (x, y) => Math.abs(x - y) <= tol;
const fmtBox = (b) => b.map((n) => Math.round(n * 10) / 10).join(",");
const short = (key) => key.split(">").slice(-2).join(">");
const noDigits = (s) => String(s).replace(/\d+/g, "#");

/** O mesmo seletor aparece várias vezes (linhas de lista): a chave leva a
    ordem de aparição. */
function index(list, id) {
  const seen = new Map();
  const out = new Map();
  for (const it of list ?? []) {
    const k = id(it);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    out.set(`${k}#${n}`, it);
  }
  return out;
}

function compareScene(a, b) {
  const diffs = [];
  const ta = index(a.texts, (t) => `${t.key}|${noDigits(t.text)}`);
  const tb = index(b.texts, (t) => `${t.key}|${noDigits(t.text)}`);

  // A cena rolou até outro ponto: todo texto deslocado pelo mesmo tanto.
  const dys = [];
  for (const [k, x] of ta) if (tb.has(k)) dys.push(tb.get(k).box[1] - x.box[1]);
  const dy = dys.length && dys.every((d) => near(d, dys[0])) ? dys[0] : 0;

  for (const [k, x] of ta) {
    const y = tb.get(k);
    const label = `"${x.text.slice(0, 44)}" ${short(x.key)}`;
    if (!y) {
      diffs.push(`sumiu: ${label}`);
      continue;
    }
    const moved = [y.box[0], y.box[1] - dy, y.box[2], y.box[3]];
    if (x.lines !== y.lines) diffs.push(`linhas ${x.lines} -> ${y.lines}: ${label}`);
    else if (!near(x.font, y.font)) diffs.push(`fonte ${x.font} -> ${y.font}: ${label}`);
    else if (x.box.some((n, i) => !near(n, moved[i]))) diffs.push(`caixa ${fmtBox(x.box)} -> ${fmtBox(y.box)}: ${label}`);
  }
  for (const [k, y] of tb) if (!ta.has(k)) diffs.push(`apareceu: "${y.text.slice(0, 44)}" ${short(y.key)}`);

  const ga = index(a.targets, (t) => `${t.key}|${noDigits(t.label)}`);
  const gb = index(b.targets, (t) => `${t.key}|${noDigits(t.label)}`);
  for (const [k, x] of ga) {
    const y = gb.get(k);
    if (y && (!near(x.w, y.w) || !near(x.h, y.h))) diffs.push(`alvo ${x.w}x${x.h} -> ${y.w}x${y.h}: "${String(x.label).slice(0, 44)}"`);
  }
  return { diffs, dy };
}

const names = readdirSync(A)
  .filter((f) => f.endsWith(".json") && f.includes(fsTag) && !f.startsWith("relatorio"))
  .sort();
let changed = 0;
let compared = 0;
let scrolled = 0;
let missing = 0;

for (const name of names) {
  if (!existsSync(join(B, name))) {
    missing++;
    continue;
  }
  const { diffs, dy } = compareScene(JSON.parse(readFileSync(join(A, name), "utf8")), JSON.parse(readFileSync(join(B, name), "utf8")));
  compared++;
  if (!near(dy, 0)) scrolled++;
  if (!diffs.length) continue;

  changed++;
  console.log(`\n${name.replace(/\.json$/, "")}: ${diffs.length} diferença(s)`);
  for (const d of showAll ? diffs : diffs.slice(0, 12)) console.log(`  ${d}`);
  if (!showAll && diffs.length > 12) console.log(`  … mais ${diffs.length - 12} (--all mostra todas)`);
  const png = name.replace(/\.json$/, ".png");
  if (pairImage && existsSync(join(A, png)) && existsSync(join(B, png))) {
    const out = join(B, `antes-depois--${png}`);
    const at = `fonte ${String(scale).replace(".", ",")}`;
    await pairImage(join(A, png), join(B, png), [`antes · ${at}`, `depois · ${at}`], out);
    console.log(`  ${out}`);
  }
}

console.log(
  `\n${compared} cenas comparadas em ${fsTag.slice(2)} (tolerância ${tol} px): ${changed} com diferença, ${compared - changed} iguais` +
    (scrolled ? `; ${scrolled} com a rolagem em outro ponto (descontada)` : "") +
    (missing ? `; ${missing} só existem em ${A}` : "") +
    ".",
);
process.exit(changed ? 1 : 0);
