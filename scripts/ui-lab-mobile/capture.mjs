#!/usr/bin/env node
/* Fotografa a interface do CELULAR no Chromium da VM, com a fonte do sistema
   em 1 e em 1,5, e compara as duas.

     node scripts/ui-lab-mobile/capture.mjs --build --shots home
     node scripts/ui-lab-mobile/capture.mjs --shots all
     node scripts/ui-lab-mobile/capture.mjs --shots home,library,stations --state vazio,erro,carregando
     node scripts/ui-lab-mobile/capture.mjs --shots np,np-letra,sheet-faixa --track long
     node scripts/ui-lab-mobile/capture.mjs --shots settings --js "return getComputedStyle(document.querySelector('.setrow')).gap"
     node scripts/ui-lab-mobile/capture.mjs --list

   O WebView do Android é Chromium: o motor é o mesmo do Chrome for Testing
   da VM (`~/.local/bin/chromium`, ou a variável CHROMIUM). O script serve o
   build do lab (scripts/ui-lab-mobile/dist) e as fixtures do lab do desktop
   num servidor em 127.0.0.1 (porta livre), abre o Chromium sem janela com a
   tela do S24 (411x891, densidade 2,625) e o user agent de WebView do
   Android, e conversa por CDP (WebSocket nativo do Node 22, sem dependência).
   Por captura: página nova, espera "LAB READY" no título, espera --settle,
   roda a auditoria (lab/audit.ts), fotografa a dobra e as páginas de rolagem.

   Saída em .impeccable/captures/mobile/ (ignorado pelo git):
     <cena>--<estado>--f<escala>[--extras][--pN].png   a foto
     <cena>--<estado>--f<escala>[--extras].json        a auditoria
     par--<cena>--<estado>[--extras][--pN].png         1 e 1,5 lado a lado
     relatorio.md / relatorio.json                     o que mudou entre as escalas
   Código de saída 1 se alguma captura teve erro de console, imagem que não
   carregou, comando IPC sem resposta no mock ou estouro de tempo. */

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const DIST = join(HERE, "dist");
const FX = resolve(HERE, "..", "ui-lab", "fixtures");
const OUT = join(REPO, ".impeccable", "captures", "mobile");

// Galaxy S24: 1080x2340 a 420 dpi = 411x891 em px de CSS, densidade 2,625.
const DEFAULT_SIZE = "411x891";
const DEFAULT_DPR = 2.625;
const UA =
  "Mozilla/5.0 (Linux; Android 15; SM-S921B Build/AP3A.240905.015.A2; wv) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";

// Nome -> descrição, na ordem da rodada `all`. O mesmo arquivo dá o tipo das
// cenas em lab/shots.ts.
const CATALOG = JSON.parse(readFileSync(join(HERE, "lab", "catalog.json"), "utf8"));
const ALL_SHOTS = Object.keys(CATALOG);

function parseArgs(argv) {
  const a = {
    shots: "all", state: "normal", fs: "1,1.5", fsmode: "all", track: "", play: "", origin: "", extra: "", js: "",
    size: DEFAULT_SIZE, dpr: DEFAULT_DPR, settle: 1.2, pages: 6, tag: "", out: OUT, timeout: 30,
    build: false, list: false, pairs: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const name = k.startsWith("--") ? k.slice(2) : "";
    if (k === "--no-pairs") a.pairs = false;
    else if (typeof a[name] === "boolean") a[name] = true;
    else if (name in a && i + 1 < argv.length) a[name] = argv[++i];
    else throw new Error(name in a ? `falta o valor de ${k}` : `opção desconhecida: ${k}`);
  }
  for (const n of ["dpr", "settle", "pages", "timeout"]) a[n] = Number(a[n]);
  return a;
}

const slug = (s) => String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function build() {
  const t = Date.now();
  const r = spawnSync("npx", ["vite", "build", "--config", "scripts/ui-lab-mobile/vite.config.ts"], { cwd: REPO, encoding: "utf8" });
  if (r.status !== 0) {
    console.log((r.stdout ?? "").slice(-3000), (r.stderr ?? "").slice(-3000));
    process.exit(1);
  }
  console.log(`build do lab: ${((Date.now() - t) / 1000).toFixed(1)} s`);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".map": "application/json", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff",
};

function serve() {
  const srv = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let file;
    if (path.startsWith("/lab/fx/")) {
      const rel = normalize(path.slice("/lab/fx/".length));
      file = rel.startsWith("..") ? null : join(FX, rel);
    } else {
      const rel = normalize(path).replace(/^\/+/, "");
      file = rel.startsWith("..") ? null : join(DIST, rel || "index.html");
    }
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end("não encontrado");
      return;
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(file));
  });
  return new Promise((ok) => srv.listen(0, "127.0.0.1", () => ok(srv)));
}

async function launch(w, h, dpr) {
  const bin = process.env.CHROMIUM ?? join(homedir(), ".local", "bin", "chromium");
  if (!existsSync(bin)) throw new Error(`Chromium não encontrado em ${bin} (defina CHROMIUM)`);
  const profile = mkdtempSync(join(tmpdir(), "ui-lab-mobile-"));
  const proc = spawn(
    bin,
    [
      "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
      "--no-default-browser-check", "--hide-scrollbars", "--mute-audio", "--disable-gpu-sandbox",
      "--enable-unsafe-swiftshader", `--window-size=${w},${h}`, `--force-device-scale-factor=${dpr}`,
      `--user-agent=${UA}`, "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const close = () => {
    try {
      proc.kill("SIGKILL");
    } catch {}
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {}
  };
  // Registrado ANTES de esperar a porta: se o Chromium não abrir a tempo, o
  // processo e o perfil em /tmp não ficam para trás. Sinal não dispara "exit"
  // sozinho, por isso os três abaixo.
  process.on("exit", close);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => process.exit(sig === "SIGINT" ? 130 : 143));
  const wsUrl = await new Promise((ok, fail) => {
    let buf = "";
    const timer = setTimeout(() => fail(new Error(`o Chromium não abriu a porta de depuração:\n${buf.slice(-800)}`)), 20000);
    proc.stderr.on("data", (d) => {
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
    proc.on("exit", (c) => fail(new Error(`o Chromium saiu (código ${c}):\n${buf.slice(-800)}`)));
  });
  return { wsUrl, close };
}

/** `callTimeout`: teto de cada chamada. Sem ele, um Chromium que caiu ou um
    --js que nunca resolve deixavam a rodada pendurada para sempre. */
async function cdp(wsUrl, callTimeout) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error("não conectei ao Chromium"));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    const p = d.id && pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    if (d.error) p.fail(new Error(`${p.method}: ${d.error.message}`));
    else p.ok(d.result);
  };
  ws.onclose = () => {
    for (const p of pending.values()) p.fail(new Error(`${p.method}: o Chromium fechou a conexão`));
    pending.clear();
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        fail(new Error(`${method}: sem resposta em ${callTimeout / 1000} s`));
      }, callTimeout);
      const done = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      pending.set(id, { ok: done(ok), fail: done(fail), method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const S = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { S, evaluate, close: () => ws.close() };
}

const fsTag = (fs) => `f${Math.round(fs * 100)}`;

function diff(base, big) {
  const has = (list, f) => list.some((b) => b.kind === f.kind && b.key === f.key);
  const novos = big.findings.filter((f) => !has(base.findings, f));
  const ambos = big.findings.filter((f) => has(base.findings, f));
  const alvos = [];
  for (const t of big.targets) {
    const b = base.targets.find((x) => x.key === t.key);
    if (!b) continue;
    const shrank = t.w < b.w - 0.5 || t.h < b.h - 0.5;
    const below = Math.min(t.w, t.h) < 43.5 && Math.min(b.w, b.h) >= 43.5;
    if (shrank || below) alvos.push({ key: t.key, label: t.label, de: `${b.w}x${b.h}`, para: `${t.w}x${t.h}` });
  }
  const quebras = [];
  for (const t of big.texts) {
    const b = base.texts.find((x) => x.key === t.key);
    if (b && t.lines >= Math.max(3, b.lines + 2)) quebras.push({ key: t.key, text: t.text, de: b.lines, para: t.lines, largura: t.box[2] });
  }
  return { novos, ambos, alvos, quebras };
}

function report(pairs, scales) {
  const kinds = ["corte", "vazamento", "sobreposicao", "rolagem-x", "reticencias"];
  const L = [];
  L.push(`# Laboratório do celular: fonte ${scales.map((s) => String(s).replace(".", ",")).join(" contra ")}`, "");
  L.push(`Gerado por \`scripts/ui-lab-mobile/capture.mjs\` em ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. "Novo" = aparece na fonte maior e não na fonte 1.`, "");
  L.push("| cena | corte | vazamento | sobreposição | rolagem-x | reticências novas | alvos menores | quebras em 3+ linhas |", "|---|---|---|---|---|---|---|---|");
  for (const p of pairs) {
    const n = (k) => p.d.novos.filter((f) => f.kind === k).length || "";
    L.push(`| ${p.name} | ${n("corte")} | ${n("vazamento")} | ${n("sobreposicao")} | ${n("rolagem-x")} | ${n("reticencias")} | ${p.d.alvos.length || ""} | ${p.d.quebras.length || ""} |`);
  }
  for (const p of pairs) {
    const { novos, ambos, alvos, quebras } = p.d;
    if (!novos.length && !ambos.length && !alvos.length && !quebras.length) continue;
    L.push("", `## ${p.name}`, "");
    for (const k of kinds) {
      for (const f of novos.filter((x) => x.kind === k)) L.push(`- **${k}** (novo): ${f.text ? `"${f.text}" ` : ""}— ${f.detail} \`${f.key.split(">").slice(-3).join(">")}\``);
    }
    for (const t of alvos) L.push(`- **alvo de toque**: "${t.label}" foi de ${t.de} para ${t.para} px \`${t.key.split(">").slice(-2).join(">")}\``);
    for (const q of quebras) L.push(`- **quebra**: "${q.text}" foi de ${q.de} para ${q.para} linhas (coluna de ${q.largura} px) \`${q.key.split(">").slice(-3).join(">")}\``);
    for (const k of kinds) {
      for (const f of ambos.filter((x) => x.kind === k)) L.push(`- ${k} (já existe na fonte 1): ${f.text ? `"${f.text}" ` : ""}— ${f.detail} \`${f.key.split(">").slice(-3).join(">")}\``);
    }
  }
  return L.join("\n") + "\n";
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.list) {
    const pad = Math.max(...ALL_SHOTS.map((n) => n.length)) + 2;
    for (const n of ALL_SHOTS) console.log(n.padEnd(pad) + CATALOG[n]);
    return;
  }
  if (a.build || !existsSync(join(DIST, "index.html"))) build();
  const [w, h] = a.size.toLowerCase().split("x").map(Number);
  const shots = a.shots === "all" ? ALL_SHOTS : a.shots.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = shots.filter((s) => !(s in CATALOG));
  if (unknown.length) throw new Error(`cena desconhecida: ${unknown.join(", ")} (--list mostra as que existem)`);
  const states = a.state.split(",").map((s) => s.trim());
  const scales = a.fs.split(",").map(Number);
  mkdirSync(a.out, { recursive: true });

  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}/index.html`;
  const chrome = await launch(w, h, a.dpr);
  const { S, evaluate, close } = await cdp(chrome.wsUrl, a.timeout * 1000);
  await S("Page.enable");
  await S("Runtime.enable");
  await S("Emulation.setUserAgentOverride", { userAgent: UA, platform: "Linux armv81" });
  await S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: a.dpr, mobile: true });
  await S("Emulation.setTouchEmulationEnabled", { enabled: true });

  const shotPng = async (file) => {
    const { data } = await S("Page.captureScreenshot", { format: "png" });
    writeFileSync(file, Buffer.from(data, "base64"));
  };

  let failed = 0;
  const results = [];
  /** nome sem a escala -> { [escala]: { audit, files[] } } */
  const groups = new Map();

  for (const state of states) {
    for (const shot of shots) {
      for (const fs of scales) {
        const q = new URLSearchParams({ shot, state, fs: String(fs), fsmode: a.fsmode });
        if (a.track) q.set("track", a.track);
        if (a.play) q.set("play", a.play);
        if (a.origin) q.set("origin", a.origin);
        const url = `${base}?${q}${a.extra ? `&${a.extra}` : ""}`;
        const extras = [];
        if (a.track) extras.push(`faixa-${slug(a.track)}`);
        if (a.origin) extras.push(slug(a.origin));
        if (a.play) extras.push(slug(a.play));
        if (a.fsmode !== "all") extras.push(slug(a.fsmode));
        if (a.tag) extras.push(slug(a.tag));
        const group = [shot, state, ...extras].join("--");
        const name = [shot, state, fsTag(fs), ...extras].join("--");
        const t0 = Date.now();

        await S("Page.navigate", { url: "about:blank" });
        await sleep(80);
        await S("Page.navigate", { url });
        let ready = false;
        while (Date.now() - t0 < a.timeout * 1000) {
          if ((await evaluate("document.title").catch(() => "")) === "LAB READY") {
            ready = true;
            break;
          }
          await sleep(100);
        }
        if (ready) await sleep(a.settle * 1000);
        // --js: corpo de função assíncrona rodado na página antes da foto, para
        // preparar um caso (trocar um texto) ou medir; o `return` sai no log.
        if (ready && a.js) {
          const out = await evaluate(`(async () => { ${a.js} })()`).catch((e) => `falhou: ${e.message}`);
          if (out !== undefined) console.log(`    js: ${JSON.stringify(out)}`);
          await sleep(300);
        }

        const info = await evaluate(
          `(() => { const broken = [...document.images].filter(i => i.complete && i.naturalWidth === 0 && i.currentSrc)
              .map(i => 'imagem não carregou: ' + i.currentSrc.replace(location.origin, ''));
            return { errors: (window.__LAB_ERRORS__ || ['(sem lab)']).concat([...new Set(broken)]), missing: window.__LAB_MISSING__ || [],
              hash: location.hash, zoom: window.__LAB_TEXTZOOM__ || null, pages: window.__lab ? window.__lab.pages : 1,
              audit: window.__lab ? window.__lab.audit() : null }; })()`,
        ).catch((e) => ({ errors: [`não li o estado da página: ${e.message}`], missing: [], hash: "", zoom: null, pages: 1, audit: null }));

        const files = [join(a.out, `${name}.png`)];
        await shotPng(files[0]);
        // Páginas de rolagem da tela (a .view é quem rola; a página não).
        const maxPages = info.pages > 0 ? info.pages : a.pages;
        for (let page = 2; page <= maxPages; page++) {
          const moved = await evaluate(
            `(() => { const v = document.querySelector('.view'); if (!v) return false;
               const max = v.scrollHeight - v.clientHeight; if (v.scrollTop >= max - 2) return false;
               v.scrollTop = Math.min(max, v.scrollTop + v.clientHeight - 56); return true; })()`,
          ).catch(() => false);
          if (!moved) break;
          await sleep(350);
          const file = join(a.out, `${name}--p${page}.png`);
          await shotPng(file);
          files.push(file);
        }
        if (info.audit) writeFileSync(join(a.out, `${name}.json`), JSON.stringify({ shot, state, fs, zoom: info.zoom, ...info.audit }, null, 1));

        // No estado "erro" a falha de leitura É o cenário.
        const expected = info.errors.filter((e) => /lab: --state erro/.test(e) || (state === "erro" && /\[mobile\]/.test(e)));
        const errs = info.errors.filter((e) => !expected.includes(e));
        const bad = !ready || errs.length > 0 || info.missing.length > 0;
        failed += bad ? 1 : 0;
        const dt = (Date.now() - t0) / 1000;
        const f = info.audit?.findings ?? [];
        const count = (k) => f.filter((x) => x.kind === k).length;
        console.log(
          `[${!bad ? "ok" : !ready ? "TIMEOUT" : "ATENÇÃO"}] ${name}.png  ${dt.toFixed(1)} s  ${info.hash}  ` +
            `${files.length} pág.  corte ${count("corte")} · vazamento ${count("vazamento")} · sobreposição ${count("sobreposicao")} · reticências ${count("reticencias")}`,
        );
        for (const e of errs.slice(0, 12)) console.log(`    console: ${e.slice(0, 300)}`);
        if (expected.length) console.log(`    (${expected.length} erro(s) de leitura esperados no estado erro)`);
        for (const m of info.missing) console.log(`    IPC sem resposta: ${m}`);
        results.push({ file: files[0], pages: files.length, seconds: +dt.toFixed(2), ready, errors: errs, expected_errors: expected, missing: info.missing });
        if (!groups.has(group)) groups.set(group, {});
        groups.get(group)[fs] = { audit: info.audit, files };
      }
    }
  }

  close();
  chrome.close();
  srv.close();
  writeFileSync(join(a.out, "last-run.json"), JSON.stringify(results, null, 1));

  // Comparação entre a menor e a maior escala de cada cena.
  if (scales.length >= 2) {
    const lo = Math.min(...scales);
    const hi = Math.max(...scales);
    const labels = [lo, hi].map((s) => `fonte do sistema ${String(s).replace(".", ",")}`);
    const pairs = [];
    const pairImage = a.pairs ? (await import("./pair.mjs")).pairImage : null;
    for (const [name, g] of groups) {
      if (!g[lo] || !g[hi]) continue;
      if (g[lo].audit && g[hi].audit) pairs.push({ name, d: diff(g[lo].audit, g[hi].audit) });
      if (!pairImage) continue;
      const n = Math.max(g[lo].files.length, g[hi].files.length);
      for (let i = 0; i < n; i++) {
        await pairImage(g[lo].files[i], g[hi].files[i], labels, join(a.out, `par--${name}${i ? `--p${i + 1}` : ""}.png`));
      }
    }
    const tag = a.tag ? `--${slug(a.tag)}` : "";
    writeFileSync(join(a.out, `relatorio${tag}.md`), report(pairs, [lo, hi]));
    writeFileSync(join(a.out, `relatorio${tag}.json`), JSON.stringify(pairs, null, 1));
    const total = (k) => pairs.reduce((s, p) => s + p.d.novos.filter((f) => f.kind === k).length, 0);
    console.log(
      `fonte ${hi} contra ${lo}: ${total("corte")} cortes, ${total("vazamento")} vazamentos, ${total("sobreposicao")} sobreposições, ` +
        `${total("rolagem-x")} telas largas, ${total("reticencias")} reticências novas; ${pairs.reduce((s, p) => s + p.d.alvos.length, 0)} alvos menores. ` +
        `Detalhe em ${join(a.out, `relatorio${tag}.md`)}`,
    );
  }
  console.log(`${results.length} capturas em ${a.out}; ${failed} com atenção`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(2);
});
