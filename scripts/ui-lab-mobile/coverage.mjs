#!/usr/bin/env node
/* ============================================================
   coverage.mjs — o mock do laboratório responde a todo comando que o
   app do celular chama?

   Lê os `invoke("nome")` e `cmd("nome")` de src/mobile (fora dos testes) e
   confere contra as chaves do objeto de respostas de lab/mock.ts. Comando
   sem resposta no mock não quebra a foto: fica pendurado e a tela sai em
   "carregando" para sempre, o que parece defeito do app.

     node scripts/ui-lab-mobile/coverage.mjs

   Sai com código 1 se faltar resposta. Resposta que sobra (comando que o
   app deixou de chamar) é só aviso.
   ============================================================ */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const SRC = join(REPO, "src/mobile");

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const called = new Map(); // nome -> arquivo
for (const file of walk(SRC)) {
  const src = readFileSync(file, "utf8");
  // invoke<T>("nome", ...) e invoke<T>(cmd("nome"), ...): o tipo genérico pode
  // ocupar várias linhas, por isso o [^(]* entre o invoke e o parêntese.
  for (const m of src.matchAll(/\binvoke\b[^(]*\(\s*(?:cmd\(\s*)?["'`]([\w:|-]+)["'`]/g)) {
    called.set(m[1], relative(REPO, file));
  }
  // addPluginListener registra pelo comando do próprio Tauri.
  if (/\baddPluginListener\s*\(/.test(src)) {
    called.set("register_listener", relative(REPO, file));
    called.set("remove_listener", relative(REPO, file));
  }
}

const mock = readFileSync(join(HERE, "lab/mock.ts"), "utf8");
const start = mock.indexOf("const H:");
if (start < 0) {
  console.error("não achei o objeto de respostas (const H) em lab/mock.ts");
  process.exit(2);
}
const end = mock.indexOf("\n  };", start);
const answered = new Set();
// Uma chave por linha, no recuo de 4 espaços do objeto (o corpo de cada
// resposta fica mais recuado): vale `nome: (a) => …`, `nome: fn,` e "nome": ….
for (const m of mock.slice(start, end < 0 ? undefined : end).matchAll(/^ {4}["']?([\w:|-]+)["']?\s*:/gm)) answered.add(m[1]);

const missing = [...called.keys()].filter((c) => !answered.has(c)).sort();
const extra = [...answered].filter((c) => !called.has(c)).sort();

console.log(`${called.size} comandos chamados em src/mobile, ${answered.size} respondidos pelo mock.`);
if (extra.length) console.log(`aviso: o mock responde a ${extra.length} que o app não chama mais: ${extra.join(", ")}`);
if (missing.length) {
  console.error(`FALTA resposta no mock para ${missing.length}:`);
  for (const c of missing) console.error(`  ${c}  (${called.get(c)})`);
  process.exit(1);
}
console.log("cobertura completa.");
