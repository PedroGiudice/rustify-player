#!/usr/bin/env python3
"""Fotografa a interface do app no WebKitGTK da VM, sem o app do CEO.

    python3 scripts/ui-lab/capture.py --build --shots now-playing
    python3 scripts/ui-lab/capture.py --shots all --state normal
    python3 scripts/ui-lab/capture.py --shots home,library,crate --state vazio,erro
    python3 scripts/ui-lab/capture.py --shots now-playing --bg webgl:riso,2d --track long
    python3 scripts/ui-lab/capture.py --shots home --js 'document.querySelector(".pb-play").focus()'
    python3 scripts/ui-lab/capture.py --list

Mesmo motor do app (WebKit2GTK 4.1, 2.52 nesta VM) numa Gtk.OffscreenWindow
sob Xvfb (o script se reexecuta com `xvfb-run` se não houver DISPLAY), com
GDK_BACKEND=x11. Serve o build do lab (scripts/ui-lab/dist) e as fixtures
num http.server em 127.0.0.1 (porta livre), abre uma página por captura
(estado limpo: localStorage zerado a cada carga), espera "LAB READY" no
título, espera --settle segundos, roda --js, e grava os pixels da janela.

Saída: .impeccable/captures/lab/<cena>--<estado>--<tema>[--<extras>].png.
Por captura imprime cena, tempo, erros de console e comandos IPC sem
resposta no mock (`__LAB_MISSING__`). Sai com código 1 se alguma captura
teve erro de console, comando faltando ou timeout.
"""
import argparse
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
DIST = os.path.join(HERE, "dist")
FX = os.path.join(HERE, "fixtures")
REAL = os.path.join(HERE, "fixtures-real")
OUT = os.path.join(REPO, ".impeccable", "captures", "lab")

# Monitor 1920x1080 do CEO: a janela do app mede 1866x1048 (capturas reais
# de 26/10 em .impeccable/captures). O zoom do Tweaks (1,1 hoje) vem do
# kv-tweaks do preset, como no app.
DEFAULT_SIZE = "1866x1048"

ALL_SHOTS = [
    "home", "now-playing", "library", "library-albums", "library-artists", "library-liked",
    "library-playlists", "albums", "artists", "tracks", "album", "artist", "playlists", "playlist",
    "history", "queue", "stations", "crate", "crate-queue", "crate-tidal", "signal", "settings",
    "tweaks", "queue-drawer", "palette", "context-menu", "move-dialog", "selection", "toast",
]


def ensure_display():
    # Sempre num Xvfb próprio: nunca na tela de alguém, sempre no mesmo tamanho.
    if os.environ.get("UI_LAB_XVFB") == "1":
        return
    if not shutil.which("xvfb-run"):
        sys.exit("sem DISPLAY e sem xvfb-run")
    env = dict(os.environ, UI_LAB_XVFB="1", GDK_BACKEND="x11")
    cmd = ["xvfb-run", "-a", "-s", "-screen 0 2560x1600x24", sys.executable, os.path.abspath(__file__)] + sys.argv[1:]
    sys.exit(subprocess.call(cmd, env=env))


def make_handler():
    class Handler(http.server.SimpleHTTPRequestHandler):
        extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".webp": "image/webp",
                          ".js": "text/javascript", ".json": "application/json"}

        def translate_path(self, path):
            p = urllib.parse.unquote(urllib.parse.urlparse(path).path)
            for prefix, root in (("/lab/fx/", FX), ("/lab/real/", REAL)):
                if p.startswith(prefix):
                    rel = os.path.normpath(p[len(prefix):]).lstrip("/")
                    if rel.startswith(".."):
                        return "/nonexistent"
                    return os.path.join(root, rel)
            rel = os.path.normpath(p).lstrip("/")
            return os.path.join(DIST, rel or "index.html")

        def log_message(self, *_):
            pass

    return Handler


def build():
    t = time.time()
    r = subprocess.run(["npx", "vite", "build", "--config", "scripts/ui-lab/vite.config.ts"], cwd=REPO,
                       capture_output=True, text=True)
    if r.returncode != 0:
        print(r.stdout[-3000:], r.stderr[-3000:])
        sys.exit("build do lab falhou")
    print(f"build do lab: {time.time() - t:.1f} s")


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--shots", default="all", help="cenas separadas por vírgula, ou 'all' (--list mostra)")
    ap.add_argument("--state", default="normal", help="normal,vazio,erro,carregando (vírgula = várias)")
    ap.add_argument("--theme", default="really-dark", help="tema(s); 'none' = sem tema (:root claro)")
    ap.add_argument("--bg", default="", help="2d | webgl:<cena> (vírgula = várias); vazio = o do preset (webgl:riso)")
    ap.add_argument("--track", default="default", help="apelido ou id da faixa tocando; none = sem faixa")
    ap.add_argument("--play", default="playing", choices=["playing", "paused"])
    ap.add_argument("--fx", default="synth", choices=["synth", "real"])
    ap.add_argument("--tweaks", default="ceo", choices=["ceo", "default"])
    ap.add_argument("--route", default="", help="rota crua (ignora a rota da cena)")
    ap.add_argument("--size", default=DEFAULT_SIZE)
    ap.add_argument("--settle", type=float, default=2.5, help="segundos depois de pronto, antes da foto")
    ap.add_argument("--js", default="", help="corpo de função async rodado antes da foto (pode usar await)")
    ap.add_argument("--extra", default="", help="parâmetros extras da página (ex.: 'fftAt=300&scale=1.15')")
    ap.add_argument("--tag", default="", help="sufixo do nome do arquivo")
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--timeout", type=float, default=40)
    ap.add_argument("--build", action="store_true", help="roda o vite build do lab antes")
    ap.add_argument("--list", action="store_true", help="lista as cenas e sai")
    a = ap.parse_args()

    if a.list:
        print("\n".join(ALL_SHOTS))
        return
    if os.environ.get("UI_LAB_XVFB") != "1" and (a.build or not os.path.exists(os.path.join(DIST, "index.html"))):
        build()
    ensure_display()

    import gi  # noqa: E402

    gi.require_version("Gtk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import Gtk, WebKit2  # noqa: E402

    w, h = (int(x) for x in a.size.lower().split("x"))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), make_handler())
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/index.html"

    s = WebKit2.Settings()
    s.set_enable_webgl(True)
    s.set_hardware_acceleration_policy(WebKit2.HardwareAccelerationPolicy.ALWAYS)
    s.set_enable_write_console_messages_to_stdout(False)
    s.set_enable_developer_extras(True)
    wv = WebKit2.WebView.new_with_settings(s)
    wv.set_size_request(w, h)
    win = Gtk.OffscreenWindow()
    win.set_default_size(w, h)
    win.add(wv)
    win.show_all()

    def spin(pred, timeout):
        t0 = time.time()
        while not pred():
            if time.time() - t0 > timeout:
                return False
            Gtk.main_iteration_do(False)
            time.sleep(0.005)
        return True

    def call_js(body):
        box = {}

        def cb(view, res, _):
            try:
                v = view.call_async_javascript_function_finish(res)
                box["v"] = v.to_json(0) if v is not None and not v.is_undefined() else "null"
            except Exception as e:  # noqa: BLE001
                box["err"] = str(e)

        wv.call_async_javascript_function(body, -1, None, None, None, None, cb, None)
        spin(lambda: box, 30)
        return box

    shots = ALL_SHOTS if a.shots == "all" else [x.strip() for x in a.shots.split(",") if x.strip()]
    states = [x.strip() for x in a.state.split(",")]
    themes = [x.strip() for x in a.theme.split(",")]
    bgs = [x.strip() for x in a.bg.split(",")] if a.bg else [""]
    os.makedirs(a.out, exist_ok=True)
    failed = 0
    results = []

    for theme in themes:
        for state in states:
            for bg in bgs:
                for shot in shots:
                    q = {"shot": shot, "state": state, "theme": theme, "track": a.track, "play": a.play,
                         "fx": a.fx, "tweaks": a.tweaks}
                    if bg:
                        q["bg"] = bg
                    if a.route:
                        q["route"] = a.route
                    url = base + "?" + urllib.parse.urlencode(q) + ("&" + a.extra if a.extra else "")
                    parts = [shot, state, theme]
                    if bg:
                        parts.append(slug(bg))
                    if a.track != "default":
                        parts.append("faixa-" + slug(a.track))
                    if a.play != "playing":
                        parts.append(a.play)
                    if a.fx != "synth":
                        parts.append(a.fx)
                    if a.tag:
                        parts.append(slug(a.tag))
                    name = "--".join(parts) + ".png"
                    t0 = time.time()
                    wv.load_uri("about:blank")
                    spin(lambda: wv.get_uri() == "about:blank" and not wv.is_loading(), 5)
                    wv.load_uri(url)
                    ready = spin(lambda: (wv.get_title() or "") == "LAB READY", a.timeout)
                    if ready:
                        t_end = time.time() + a.settle
                        spin(lambda: time.time() >= t_end, a.settle + 1)
                    js_res = None
                    if ready and a.js:
                        js_res = call_js(a.js)
                        t_end = time.time() + 0.4
                        spin(lambda: time.time() >= t_end, 1)
                    # A janela offscreen só repinta o que foi invalidado: pede um
                    # quadro novo e deixa o WebKit entregar antes de ler os pixels.
                    wv.queue_draw()
                    t_end = time.time() + 0.3
                    spin(lambda: time.time() >= t_end, 1)
                    pb = win.get_pixbuf()
                    path = os.path.join(a.out, name)
                    pb.savev(path, "png", [], [])
                    info = call_js(
                        "const broken = [...document.images].filter(i => i.complete && i.naturalWidth === 0 && i.currentSrc)"
                        ".map(i => 'imagem não carregou: ' + i.currentSrc.replace(location.origin, ''));"
                        "return {errors: (window.__LAB_ERRORS__ || ['(sem lab)']).concat([...new Set(broken)]),"
                        " missing: window.__LAB_MISSING__ || [], hash: location.hash};")
                    try:
                        st = json.loads(info.get("v") or "{}")
                    except json.JSONDecodeError:
                        st = {}
                    all_errs = st.get("errors", ["(não li o estado da página)"])
                    # No estado "erro" a falha de leitura É o cenário: o app
                    # registrar no console que o índice não respondeu é
                    # esperado. Tela que caiu (ErrorBoundary) nunca é.
                    expected = [e for e in all_errs if state == "erro" and "lab: --state erro" in e
                                and "a tela falhou" not in e]
                    errs = [e for e in all_errs if e not in expected]
                    miss = st.get("missing", [])
                    dt = time.time() - t0
                    bad = (not ready) or bool(errs) or bool(miss) or (js_res and "err" in js_res)
                    failed += 1 if bad else 0
                    status = "ok" if not bad else ("TIMEOUT" if not ready else "ATENÇÃO")
                    print(f"[{status}] {name}  {dt:.1f} s  {st.get('hash', '')}")
                    for e in errs[:12]:
                        print(f"    console: {e[:300]}")
                    if len(errs) > 12:
                        print(f"    ... mais {len(errs) - 12} erros")
                    if expected:
                        print(f"    ({len(expected)} erro(s) de leitura esperados no estado erro)")
                    for m in miss:
                        print(f"    IPC sem resposta: {m}")
                    if js_res:
                        print(f"    --js: {js_res.get('err') or js_res.get('v')}")
                    results.append({"file": path, "seconds": round(dt, 2), "ready": ready, "errors": errs,
                                    "expected_errors": expected, "missing": miss})

    srv.shutdown()
    with open(os.path.join(a.out, "last-run.json"), "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    print(f"{len(results)} capturas em {a.out}; {failed} com atenção")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
