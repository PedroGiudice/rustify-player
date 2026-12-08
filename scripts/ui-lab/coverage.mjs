#!/usr/bin/env node
// Confere se o mock do lab responde a TODO comando IPC que o frontend do
// desktop invoca. Lista tirada do código (todo `invoke("…")`/`invoke<T>("…")`
// em src/, fora do mobile e dos testes), não de memória.
//
//   node scripts/ui-lab/coverage.mjs        (sai com 1 se faltar comando)
//
// Comando novo no app = este script acusa até alguém dar resposta a ele em
// scripts/ui-lab/lab/mock.ts. Em tempo de captura, o que escapar daqui
// aparece em __LAB_MISSING__.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "..", "src");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "mobile" || name === "__fixtures__") continue;
      walk(p, out);
    } else if (/\.(ts|tsx|js)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

const used = new Map();
for (const f of walk(src)) {
  const text = readFileSync(f, "utf8");
  for (const m of text.matchAll(/invoke(?:<[^>]*>)?\(\s*"([a-z_]+)"/g)) {
    if (!used.has(m[1])) used.set(m[1], f.slice(src.length + 1));
  }
}

const mock = readFileSync(join(here, "lab", "mock.ts"), "utf8");
const body = mock.slice(mock.indexOf("const H: Record<string, Handler> = {"));
const handled = new Set([
  ...[...body.matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1]),
  ...[...body.matchAll(/"((?:dsp)_[a-z_]+)"/g)].map((m) => m[1]),
]);

const missing = [...used.keys()].filter((c) => !handled.has(c)).sort();
console.log(`${used.size} comandos invocados no desktop; ${used.size - missing.length} com resposta no mock`);
for (const c of missing) console.log(`  FALTA: ${c} (${used.get(c)})`);
process.exit(missing.length ? 1 : 0);
