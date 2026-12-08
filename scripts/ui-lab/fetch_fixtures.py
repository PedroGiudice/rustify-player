#!/usr/bin/env python3
"""Fixtures REAIS do ui-lab, lidas do acervo da cmr-auto (NÃO versionadas).

    python3 scripts/ui-lab/fetch_fixtures.py [--tracks 200]
    python3 scripts/ui-lab/capture.py --fx real --shots home,now-playing

Só leitura, por caminhos passivos; nada fala com o processo do app:
  - Qdrant da cmr-auto pelo túnel (127.0.0.1:16333 -> cmr-auto:6333; o script
    abre o túnel se a porta não responder): `rustify_tracks` (payload, sem
    vetores) e `track_enrichments` (cor da capa, curtida);
  - por scp: as capas do cache das faixas escolhidas, os .lrc delas, os temas
    YAML, as stations, o slsk_jobs.json, o state.json (fila da sessão) e uma
    CÓPIA do localStorage do app (SQLite) para os Tweaks dele.
Saída em scripts/ui-lab/fixtures-real/ (no .gitignore): data.json no mesmo
formato da sintética, covers/, themes/ (mapa de vars por theme_vars.py) e
localstorage.json. Ids de faixa são u64 e viajam como TEXTO (o json do Python
lê inteiro exato; nada de jq/float).

A cmr-auto fora do ar: o script para com a mensagem e o lab segue com as
sintéticas (`--fx synth`, o padrão).
"""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fixtures-real")
HOST = "cmr-auto@100.102.249.9"
QD = "http://127.0.0.1:16333"
RHOME = "/home/cmr-auto"
DATA_DIR = f"{RHOME}/.local/share/rustify-player"
CACHE_DIR = f"{RHOME}/.cache/rustify-player"
LS_DIR = f"{RHOME}/.local/share/dev.cmr.rustifyplayer/localstorage"
LS_KEYS = ["kv-tweaks", "kv-volume", "kv-pinned-playlists", "kv-crate-dest", "kv-crate-tidal-dest",
           "rustify-lyrics-card", "rustify-norm-enabled", "rustify-dsp-state", "rustify-dsp-active-preset",
           "rustify-dsp-presets", "rustify-theme"]


def die(msg):
    sys.exit(f"fetch_fixtures: {msg}\nO lab continua funcionando com as fixtures sintéticas (--fx synth).")


def run(cmd, timeout=60):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def qd(path, body=None):
    req = urllib.request.Request(QD + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"}, method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())  # ints exatos: json do Python não passa por float


def ensure_tunnel():
    try:
        qd("/collections/rustify_tracks")
        return
    except Exception:
        pass
    r = run(["ssh", "-o", "ConnectTimeout=8", "-f", "-N", "-o", "ExitOnForwardFailure=yes",
             "-L", "16333:localhost:6333", HOST], timeout=20)
    if r.returncode != 0:
        die(f"não consegui abrir o túnel para o Qdrant da cmr-auto ({r.stderr.strip()[:200]})")
    try:
        qd("/collections/rustify_tracks")
    except Exception as e:
        die(f"túnel de pé mas o Qdrant não respondeu ({e}); o app está aberto na cmr-auto?")


def scroll_all(collection, exclude):
    pts, offset = [], None
    while True:
        body = {"limit": 500, "with_payload": {"exclude": exclude}, "with_vector": False}
        if offset is not None:
            body["offset"] = offset
        res = qd(f"/collections/{collection}/points/scroll", body)["result"]
        pts += res["points"]
        offset = res.get("next_page_offset")
        if offset is None:
            return pts


def payload_to_track(pid, p):
    """Porte de query.rs payload_to_track (os campos que a tela usa)."""
    s = lambda k: p.get(k) if isinstance(p.get(k), str) and p.get(k) else None
    return {
        "id": str(pid), "path": p.get("path") or "", "filename": p.get("filename") or "",
        "title": p.get("title") or "", "track_number": p.get("track_number"), "disc_number": p.get("disc_number") or 1,
        "duration_ms": p.get("duration_ms") or 0, "album_title": s("album_title"), "album_year": p.get("album_year"),
        "album_cover_path": p.get("cover_path"), "artist_name": s("artist"), "genre_name": s("genre"),
        "tags": [t for t in (p.get("tags") or []) if isinstance(t, str)],
        "sample_rate": p.get("sample_rate") or 44100, "bit_depth": p.get("bit_depth") or 16,
        "channels": p.get("channels") or 2, "lufs_integrated": p.get("lufs_integrated"),
        "quality_class": p.get("quality_class") if p.get("quality_class") in
        ("sem_corte", "provavel_lossy", "lossy", "hires_de_cd") else None,
        "quality_cutoff_hz": p.get("quality_cutoff_hz"), "embedding_status": p.get("embedding_status") or "pending",
        "play_count": p.get("play_count") or 0, "last_played": p.get("last_played"), "liked_at": None,
        "lrc_path": p.get("lrc_path"), "indexed_at": p.get("indexed_at"),
    }


SECTION = ("verse", "chorus", "bridge", "outro", "intro", "pre-chorus", "hook", "interlude", "refrain", "coda",
           "solo", "instrumental")


def parse_lrc(text):
    """Porte enxuto de lyrics.rs parse_lrc (+ texto sem tempo com t = 0)."""
    import re
    out = []
    for raw in text.splitlines():
        line = raw.strip()
        stamps = []
        while True:
            m = re.match(r"\[(\d+):(\d+)(?:[.:](\d+))?\]", line)
            if not m:
                break
            frac = m.group(3) or "0"
            stamps.append(int(m.group(1)) * 60 + int(m.group(2)) + int(frac) / (10 ** len(frac)))
            line = line[m.end():]
        if not stamps:
            continue
        t = line.strip()
        hdr = t.startswith("[") and t.endswith("]") and len(t) > 2 and t[1:-1].lower().startswith(SECTION)
        out += [{"t": round(s, 3), "line": t, "header": hdr} for s in stamps]
    out.sort(key=lambda x: x["t"])
    if not out and text.strip():
        out = [{"t": 0.0, "line": ln, "header": False} for ln in text.strip().splitlines()]
    return out


def scp_many(remote_paths, dest):
    """Copia uma lista de arquivos remotos por um tar só (scp de 500 arquivos é lento)."""
    os.makedirs(dest, exist_ok=True)
    if not remote_paths:
        return
    with tempfile.NamedTemporaryFile("w", delete=False) as f:
        f.write("\n".join(remote_paths))
        lst = f.name
    run(["scp", "-q", lst, f"{HOST}:/tmp/ui-lab-files.txt"])
    os.unlink(lst)
    cmd = f"ssh {HOST} 'tar -cf - --ignore-failed-read -T /tmp/ui-lab-files.txt 2>/dev/null; rm -f /tmp/ui-lab-files.txt' | tar -xf - -C {dest} --transform='s,.*/,,'"
    subprocess.run(cmd, shell=True, timeout=300)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tracks", type=int, default=200, help="quantas faixas (álbuns inteiros até passar disso)")
    a = ap.parse_args()

    if run(["ssh", "-o", "ConnectTimeout=8", HOST, "true"], timeout=20).returncode != 0:
        die("a cmr-auto não respondeu por SSH")
    ensure_tunnel()
    os.makedirs(OUT, exist_ok=True)

    pts = scroll_all("rustify_tracks", ["wave_profile", "embedded_lyrics", "lyrics_text"])
    print(f"rustify_tracks: {len(pts)} pontos")
    tracks_all = [payload_to_track(p["id"], p["payload"]) for p in pts]

    # Enrichments: curtida e cor da capa (dominant_color_v3, paleta v4).
    enr = {str(p["id"]): p["payload"] for p in scroll_all("track_enrichments", [])}
    for t in tracks_all:
        e = enr.get(t["id"], {})
        t["liked_at"] = e.get("liked_at")

    # Escolha: álbuns por soma de play_count (o que o CEO mais ouve), inteiros, até --tracks.
    albums = {}
    for t in tracks_all:
        albums.setdefault((t["album_title"], t["artist_name"]), []).append(t)
    order = sorted(albums.values(), key=lambda ts: -sum(x["play_count"] for x in ts))
    chosen = []
    for ts in order:
        if len(chosen) >= a.tracks:
            break
        chosen += ts

    # Sessão do app (fila): as faixas dela entram também.
    state = {}
    with tempfile.TemporaryDirectory() as tmp:
        if run(["scp", "-q", f"{HOST}:{DATA_DIR}/state.json", tmp]).returncode == 0:
            try:
                state = json.load(open(os.path.join(tmp, "state.json")))
            except Exception:
                state = {}
    ids = {t["id"] for t in chosen}
    by_id = {t["id"]: t for t in tracks_all}
    for qid in [str(x) for x in state.get("queue_ids", [])]:
        if qid in by_id and qid not in ids:
            chosen.append(by_id[qid])
            ids.add(qid)

    # Capas e letras.
    # cover_path no payload é relativo ao cache (~/.cache/rustify-player/covers/<sha>.webp);
    # o desktop resolve contra o cache, aqui também.
    def remote_cover(c):
        return c if c.startswith("/") else f"{CACHE_DIR}/{c}"

    covers = sorted({remote_cover(t["album_cover_path"]) for t in chosen if t["album_cover_path"]})
    scp_many(covers, os.path.join(OUT, "covers"))
    for t in chosen:
        if t["album_cover_path"]:
            t["album_cover_path"] = "/lab/real/covers/" + os.path.basename(t["album_cover_path"])
    lrcs = [t["lrc_path"] for t in chosen if t["lrc_path"]][:60]
    lrc_dir = os.path.join(OUT, ".lrc")
    scp_many(lrcs, lrc_dir)
    lyrics = {}
    for t in chosen:
        if t["lrc_path"]:
            f = os.path.join(lrc_dir, os.path.basename(t["lrc_path"]))
            if os.path.exists(f):
                lyrics[t["id"]] = parse_lrc(open(f, encoding="utf-8", errors="replace").read())
    shutil.rmtree(lrc_dir, ignore_errors=True)

    album_color, album_palette = {}, {}
    for t in chosen:
        e = enr.get(t["id"], {})
        if t["album_title"] and e.get("dominant_color_v3") and t["album_title"] not in album_color:
            album_color[t["album_title"]] = e["dominant_color_v3"]
            pal = e.get("dominant_palette_v4")
            if isinstance(pal, list) and pal:
                album_palette[t["album_title"]] = pal

    history = [t["id"] for t in sorted((t for t in chosen if t["last_played"]), key=lambda t: -t["last_played"])][:40]
    qids = [str(x) for x in state.get("queue_ids", []) if str(x) in ids]
    cur = str(state.get("track_id")) if state.get("track_id") is not None else None
    if not qids or cur not in qids:
        qids = [t["id"] for t in chosen[:10]]
        cur = qids[0]
    now_playing = {"queue_ids": qids, "index": qids.index(cur), "position_ms": state.get("position_ms") or 30000,
                   "queue_scope": state.get("queue_scope") or "open",
                   "queue_source_kind": state.get("queue_source_kind"), "queue_source_name": state.get("queue_source_name")}

    # Stations, jobs do Crate.
    stations, crate_jobs = [], []
    with tempfile.TemporaryDirectory() as tmp:
        run(["scp", "-q", "-r", f"{HOST}:{DATA_DIR}/stations", tmp])
        sd = os.path.join(tmp, "stations")
        for fn in sorted(os.listdir(sd)) if os.path.isdir(sd) else []:
            if fn.endswith(".json"):
                try:
                    stations.append(json.load(open(os.path.join(sd, fn))))
                except Exception:
                    pass
        if run(["scp", "-q", f"{HOST}:{DATA_DIR}/slsk_jobs.json", tmp]).returncode == 0:
            try:
                raw = json.load(open(os.path.join(tmp, "slsk_jobs.json")))
                crate_jobs = raw if isinstance(raw, list) else raw.get("jobs", [])
            except Exception:
                crate_jobs = []

    # Temas -> mapa de vars.
    with tempfile.TemporaryDirectory() as tmp:
        run(["bash", "-c", f"scp -q '{HOST}:{DATA_DIR}/themes/*.yaml' {tmp}/"])
        yamls = [os.path.join(tmp, f) for f in os.listdir(tmp) if f.endswith(".yaml")]
        if yamls:
            subprocess.run([sys.executable, os.path.join(HERE, "theme_vars.py"), *yamls, "--out",
                            os.path.join(OUT, "themes")], check=False)

    # localStorage do app: cópia do SQLite (com -wal/-shm), nunca o arquivo vivo.
    ls = {}
    with tempfile.TemporaryDirectory() as tmp:
        run(["bash", "-c", f"scp -q '{HOST}:{LS_DIR}/tauri_localhost_0.localstorage*' {tmp}/"])
        db = os.path.join(tmp, "tauri_localhost_0.localstorage")
        if os.path.exists(db):
            c = sqlite3.connect(db)
            for k, v in c.execute("select key, value from ItemTable"):
                if k in LS_KEYS:
                    ls[k] = v.decode("utf-16-le") if isinstance(v, bytes) else v
            c.close()
    if "kv-tweaks" in ls:
        tw = json.loads(ls["kv-tweaks"])
        tw["remoteBridge"] = False
        ls["kv-tweaks"] = json.dumps(tw)
    with open(os.path.join(OUT, "localstorage.json"), "w", encoding="utf-8") as f:
        json.dump(ls, f, ensure_ascii=False, indent=1)

    # Rótulos de atalho para --track.
    aliases = {"default": cur}
    for t in chosen:
        if t["quality_class"] == "lossy":
            aliases.setdefault("lossy", t["id"])
        if t["quality_class"] == "hires_de_cd":
            aliases.setdefault("hires", t["id"])
        if len(t["title"]) > 60:
            aliases.setdefault("long", t["id"])
        if t["id"] in lyrics and lyrics[t["id"]] and lyrics[t["id"]][-1]["t"] == 0:
            aliases.setdefault("plain-lyrics", t["id"])
        if t["id"] not in lyrics:
            aliases.setdefault("no-lyrics", t["id"])

    synth = json.load(open(os.path.join(HERE, "fixtures", "synth", "data.json"), encoding="utf-8"))
    import time as _t
    data = {
        "kind": "real", "t0": int(_t.time()), "tracks": chosen, "history": history, "lyrics": lyrics,
        "album_color": album_color, "album_palette": album_palette, "now_playing": now_playing, "aliases": aliases,
        "stations": stations, "mood_vocab": synth["mood_vocab"], "crate_jobs": crate_jobs,
        # Fila da Tidal mora na VM; o "fora do rádio" e o sync exigem o motor: sintéticos.
        "tidal": synth["tidal"], "radio_excluded": {"familiarity_ready": True, "tracks": []}, "sync": synth["sync"],
        "playlists_extra": [],
    }
    with open(os.path.join(OUT, "data.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    print(f"{len(chosen)} faixas, {len(covers)} capas, {len(lyrics)} letras, {len(stations)} stations, "
          f"{len(crate_jobs)} jobs, localStorage {sorted(ls)} -> {OUT}")


if __name__ == "__main__":
    main()
