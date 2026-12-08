#!/usr/bin/env python3
"""Gera as fixtures SINTÉTICAS do ui-lab (versionadas, determinísticas).

    python3 scripts/ui-lab/gen_fixtures.py

Saída em scripts/ui-lab/fixtures/synth/: data.json (acervo, letras, fila,
stations, Crate, Tidal) e covers/*.png (capas procedurais, 600x600).
Rodar de novo produz os mesmos bytes (semente fixa): só precisa rodar depois
de mudar este arquivo.

O acervo é inventado (artistas, álbuns e títulos não existem). Os casos de
borda que a leva de acabamento precisa ver estão de propósito: capa branca,
capa quase preta, capa saturada; título com mais de 80 caracteres; letra
sincronizada, letra sem tempo e faixa sem letra; qualidade lossy, CD em
24/96 e sem medição; fila de rádio; jobs do Crate e da Tidal em todos os
estados.

Tempos: os campos em segundos Unix são relativos a T0 (data.json "t0"). O
mock desloca todos para "agora" no carregamento, então "há 2 dias" continua
"há 2 dias" em qualquer dia em que o lab rodar.
"""
import hashlib
import json
import math
import os
import random

from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "fixtures", "synth")
COVERS = os.path.join(OUT, "covers")
T0 = 1_800_000_000  # referência fixa; o mock desloca para "agora"
DAY = 86400

rng = random.Random(20261208)


def uid(*parts):
    """Id u64 como string, sempre acima de 2^53 (como os hashes reais)."""
    h = int(hashlib.sha1("|".join(parts).encode()).hexdigest()[:16], 16)
    return str(h | (1 << 62))


# ── Capas procedurais ──────────────────────────────────────────────────


def cover(name, kind, a, b):
    img = Image.new("RGB", (600, 600), a)
    d = ImageDraw.Draw(img)
    if kind == "gradient":
        for y in range(600):
            t = y / 599
            c = tuple(int(a[i] * (1 - t) + b[i] * t) for i in range(3))
            d.line([(0, y), (600, y)], fill=c)
        d.ellipse([170, 150, 430, 410], outline=b, width=10)
    elif kind == "white":
        # quase branca, acromática: um traço fino cinza (caso do "Ready to Die")
        d.rectangle([0, 0, 600, 600], fill=(246, 246, 244))
        d.ellipse([240, 220, 360, 340], fill=(40, 40, 40))
        d.rectangle([140, 470, 460, 482], fill=(20, 20, 20))
    elif kind == "dark":
        d.rectangle([0, 0, 600, 600], fill=(10, 9, 12))
        d.rectangle([90, 90, 510, 510], outline=(28, 26, 32), width=6)
        d.text((110, 520), "FITA 2", fill=(48, 44, 52))
    elif kind == "stripes":
        for i in range(0, 600, 60):
            d.rectangle([i, 0, i + 30, 600], fill=b)
        img = img.rotate(18, resample=Image.BICUBIC, expand=False, fillcolor=a)
    elif kind == "blobs":
        r2 = random.Random(name)
        for _ in range(9):
            x, y, r = r2.randint(0, 600), r2.randint(0, 600), r2.randint(60, 200)
            d.ellipse([x - r, y - r, x + r, y + r], fill=b if r2.random() > 0.4 else a)
        img = img.filter(ImageFilter.GaussianBlur(18))
    elif kind == "grid":
        for x in range(0, 600, 75):
            for y in range(0, 600, 75):
                if (x + y) // 75 % 2 == 0:
                    d.rectangle([x, y, x + 74, y + 74], fill=b)
    img.save(os.path.join(COVERS, f"{name}.png"), optimize=True)
    return f"/lab/fx/synth/covers/{name}.png"


def is_section_header(text):
    """Porte de lyrics.rs is_section_header: só marcadores em inglês viram
    cabeçalho; "[Refrão]" num .lrc real aparece como linha comum."""
    t = text.strip()
    if not (t.startswith("[") and t.endswith("]") and len(t) > 2):
        return False
    low = t[1:-1].lower()
    return low.startswith(("verse", "chorus", "bridge", "outro", "intro", "pre-chorus", "hook", "interlude",
                           "refrain", "coda", "solo", "instrumental"))


# ── Acervo ──────────────────────────────────────────────────────────────

ALBUMS = [
    # chave, artista, título, ano, playlist, capa (tipo, cor a, cor b)
    ("concreto", "Kaio Trevo", "Concreto Morno", 2021, "Rap & Hip-Hop", ("gradient", (232, 74, 22), (120, 10, 40))),
    ("fita", "Kaio Trevo", "Fita Cassete Vol. 2", 2023, "Rap & Hip-Hop", ("dark", (10, 9, 12), (30, 30, 30))),
    ("horizonte", "Lumen Varga", "Horizonte de Eventos", 2019, "Trance", ("gradient", (40, 20, 140), (0, 200, 255))),
    ("pulsar", "Lumen Varga", "Pulsar", 2024, "Trance", ("white", (246, 246, 244), (0, 0, 0))),
    ("mare", "MC Brisa Norte", "Baile da Maré", 2022, "Funk & Soul", ("stripes", (154, 244, 37), (20, 90, 30))),
    ("velvet", "Orvalho Collective", "Velvet Hours", 2018, "Funk & Soul", ("blobs", (120, 64, 24), (230, 160, 60))),
    ("bloom", "Orvalho Collective", "Late Bloom", 2020, "Funk & Soul", ("blobs", (250, 170, 200), (180, 40, 110))),
    ("quintal", "Céu Aberto", "Quintal de Estrelas", 2017, "Funk & Soul", ("grid", (0, 110, 120), (230, 220, 190))),
]

TITLES = {
    "concreto": ["Asfalto Quente", "Linha 4 (feat. Duda Sal)", "Sem Freio", "Concreto Morno",
                 "Tudo Que Eu Queria Dizer Antes do Sol Nascer Sobre a Avenida (Versão Estendida Ao Vivo no Circo Voador)",
                 "Marquise", "Interlúdio: Rádio Pirata", "Volta Pra Casa"],
    "fita": ["Lado A", "Chiado", "Rebobina", "Bpm da Quebrada (feat. MC Brisa Norte)", "Fita Gasta", "Lado B", "Outro"],
    "horizonte": ["Event Horizon", "Singularidade", "Redshift (Extended Mix)", "Nebulosa", "Órbita Baixa",
                  "Gravity Well", "Ascension (Lumen Varga Remix)", "Pale Signal"],
    "pulsar": ["Pulsar", "Pulsar (Dub)", "Quasar", "Magnetar"],
    "mare": ["Baile da Maré", "Tamborzão de Lua", "Vai Descendo (Remix)", "Beat do Morro", "Maré Cheia",
             "Toca Aquela", "Brisa Norte"],
    "velvet": ["Velvet Hours", "Slow Burn", "Honey Static", "Midnight Ledger", "Amber Room", "Sunday Bass", "Coda"],
    "bloom": ["Late Bloom", "Petals & Brass", "Hold the Groove", "Rosewater", "After the Rain", "Glasshouse",
              "Bloom Again", "Last Light"],
    "quintal": ["Quintal de Estrelas", "Cajueiro", "Varanda", "Céu de Abril", "Fim de Tarde", "Rede", "Sereno",
                "Lua Mansa", "Cantiga do Quintal", "Voltar"],
}

QUALITY_CYCLE = [None, "sem_corte", None, "lossy", "sem_corte", "hires_de_cd", None, "provavel_lossy"]


def build():
    os.makedirs(COVERS, exist_ok=True)
    tracks = []
    covers = {}
    for key, artist, album, year, playlist, (kind, a, b) in ALBUMS:
        covers[key] = cover(key, kind, a, b)
    n = 0
    for key, artist, album, year, playlist, _ in ALBUMS:
        for i, title in enumerate(TITLES[key], start=1):
            n += 1
            qc = QUALITY_CYCLE[n % len(QUALITY_CYCLE)]
            hires = key in ("horizonte", "pulsar")
            sr = 96000 if hires else (48000 if key == "concreto" else 44100)
            bd = 24 if hires or key == "concreto" else 16
            track_artist = artist
            if "feat." in title:
                track_artist = artist  # o crédito fica no título, como no acervo real
            path = f"/home/lab/Music/{playlist}/{artist}/{album}/{i:02d} {title[:60]}.flac"
            t = {
                "id": uid(path),
                "path": path,
                "filename": os.path.basename(path),
                "title": title,
                "track_number": i,
                "disc_number": 1,
                "duration_ms": rng.randint(118, 372) * 1000 + rng.randint(0, 999),
                "album_title": album,
                "album_year": year,
                "album_cover_path": covers[key],
                "artist_name": track_artist,
                "genre_name": playlist,
                "tags": [],
                "sample_rate": sr,
                "bit_depth": bd,
                "channels": 2,
                "lufs_integrated": round(rng.uniform(-14.5, -7.5), 1),
                "quality_class": qc,
                "quality_cutoff_hz": 16100 if qc == "lossy" else (20300 if qc == "provavel_lossy" else None),
                "embedding_status": "done",
                "play_count": rng.choice([0, 0, 1, 2, 3, 5, 8, 13]),
                "last_played": None,
                "liked_at": None,
                "lrc_path": None,
                "indexed_at": T0 - rng.randint(20, 400) * DAY,
            }
            tracks.append(t)
    by_title = {t["title"]: t for t in tracks}

    # Chegadas da semana (Home "Chegou esta semana")
    for title in ["Pulsar", "Pulsar (Dub)", "Quasar", "Magnetar"]:
        by_title[title]["indexed_at"] = T0 - rng.randint(1, 5) * DAY - rng.randint(0, 20000)

    # Curtidas
    liked = [t["id"] for t in tracks[::5]]
    for i, tid in enumerate(liked):
        next(t for t in tracks if t["id"] == tid)["liked_at"] = T0 - (i + 1) * 3 * DAY

    # Histórico: 24 escutas espalhadas nos últimos 9 dias, mais recente primeiro
    hist_pool = tracks[:]
    rng.shuffle(hist_pool)
    history = []
    for i, t in enumerate(hist_pool[:24]):
        at = T0 - int(i * 0.38 * DAY) - rng.randint(0, 3000)
        t["last_played"] = at
        history.append(t["id"])

    # Letras
    playing = by_title["Asfalto Quente"]
    playing["lrc_path"] = "/home/lab/Music/lyrics/asfalto-quente.lrc"
    synced_text = [
        "[Intro]", "Sol batendo no asfalto quente", "Cada esquina conta uma história", "Eu vim de longe, mas não vim sozinho",
        "Trago a quebrada inteira na memória", "[Chorus]", "Asfalto quente, coração no compasso",
        "O grave bate e eu sigo no traço", "Asfalto quente, a cidade não dorme", "E a rima pesa mais que o uniforme",
        "[Verse 2]", "Linha quatro lotada, fone no talo", "Escrevo no caderno o que eu não falo",
        "Quem vê de fora só enxerga o concreto", "Mas aqui dentro tem jardim secreto", "[Chorus]",
        "Asfalto quente, coração no compasso", "O grave bate e eu sigo no traço", "Asfalto quente, a cidade não dorme",
        "E a rima pesa mais que o uniforme", "[Outro]", "Sol se põe, o asfalto esfria", "Amanhã tem mais poesia",
    ]
    lyrics = {}
    t = 8.0
    lines = []
    for ln in synced_text:
        header = is_section_header(ln)
        lines.append({"t": round(t, 2), "line": ln, "header": header})
        t += 0.0 if header else rng.uniform(3.2, 5.4)
    lyrics[playing["id"]] = lines
    plain = by_title["Velvet Hours"]
    lyrics[plain["id"]] = [
        {"t": 0.0, "line": ln, "header": False}
        for ln in ["Velvet hours, slow and wide", "Every lamp a softer tide", "Hold the note and let it ride",
                   "Velvet hours on the other side", "", "Brass in the hallway, rain on the stair",
                   "Somebody humming a borrowed air"]
        if ln
    ]

    # Cores dominantes por álbum (o que o get_track_color devolveria)
    album_color = {
        "Concreto Morno": "#e84a16", "Fita Cassete Vol. 2": "#1a1820", "Horizonte de Eventos": "#3b2fd0",
        "Pulsar": "#f6f6f4", "Baile da Maré": "#9af425", "Velvet Hours": "#b06a2a", "Late Bloom": "#e86aa8",
        "Quintal de Estrelas": "#0e7c84",
    }
    album_palette = {
        "Concreto Morno": ["#e84a16", "#78102a", "#f2b04a"], "Fita Cassete Vol. 2": ["#1a1820"],
        "Horizonte de Eventos": ["#3b2fd0", "#00c8ff"], "Pulsar": ["#f6f6f4"],
        "Baile da Maré": ["#9af425", "#145a1e"], "Velvet Hours": ["#b06a2a", "#e6a03c"],
        "Late Bloom": ["#e86aa8", "#b4286e"], "Quintal de Estrelas": ["#0e7c84", "#e6dcbe"],
    }

    # Fila: rádio a partir de "Asfalto Quente"
    radio = [playing] + [by_title[x] for x in ["Event Horizon", "Slow Burn", "Bpm da Quebrada (feat. MC Brisa Norte)",
                                                 "Tamborzão de Lua", "Rosewater", "Singularidade", "Cajueiro",
                                                 "Marquise", "Honey Static"]]
    now_playing = {
        "queue_ids": [x["id"] for x in radio],
        "index": 0,
        "position_ms": 47_000,
        "queue_scope": "open",
        "queue_source_kind": "radio",
        "queue_source_name": None,
    }

    aliases = {
        "default": playing["id"],
        "long": tracks[4]["id"],
        "white": by_title["Pulsar"]["id"],
        "dark": by_title["Chiado"]["id"],
        "saturated": by_title["Tamborzão de Lua"]["id"],
        "plain-lyrics": plain["id"],
        "no-lyrics": by_title["Event Horizon"]["id"],
        "lossy": next(x for x in tracks if x["quality_class"] == "lossy")["id"],
        "hires": next(x for x in tracks if x["quality_class"] == "hires_de_cd")["id"],
    }

    stations = [
        {"id": "kaio-trevo-1790000000", "name": "Rádio Kaio Trevo", "icon": "lucide:radio", "tone": "tone-rose",
         "desc": "a partir de Asfalto Quente", "kind": "seed", "seed_track_ids": [playing["id"], by_title["Chiado"]["id"]],
         "query": None, "stats": {"played": 14, "last_played_at": T0 - 2 * DAY, "match_avg": 0.81}},
        {"id": "chill-1784252969", "name": "chill", "icon": "lucide:sparkles", "tone": "tone-mint", "desc": "chill",
         "kind": "mood", "seed_track_ids": [], "query": "chill",
         "stats": {"played": 3, "last_played_at": T0 - 6 * DAY, "match_avg": None}},
        {"id": "dark---party-1784959146", "name": "dark · party", "icon": "lucide:sparkles", "tone": "tone-lavender",
         "desc": "dark party", "kind": "mood", "seed_track_ids": [], "query": "dark party",
         "stats": {"played": 1, "last_played_at": T0 - 40 * DAY, "match_avg": None}},
        {"id": "foco-1793526958", "name": "foco · estudar", "icon": "lucide:target", "tone": "tone-sky",
         "desc": "focus study", "kind": "mood", "seed_track_ids": [], "query": "focus study",
         "stats": {"played": 0, "last_played_at": None, "match_avg": None}},
    ]
    mood_vocab = {
        "moods": ["aggressive", "bittersweet", "chill", "dark", "dreamy", "energetic", "groovy", "melancholic",
                  "nostalgic", "romantic", "uplifting"],
        "activities": ["chill", "commute", "cooking", "focus", "party", "study", "workout"],
        "genres": ["Rap & Hip-Hop", "Funk & Soul", "Trance"],
    }

    def cand(user, fn, size, bd=16, sr=44100, score=0.9, warn=None):
        return {"id": uid(user, fn), "username": user, "filename": fn, "directory": os.path.dirname(fn), "size": size,
                "bit_depth": bd, "sample_rate": sr, "bit_rate": None, "length_secs": 241, "free_slot": True,
                "upload_speed": 2_400_000, "queue_length": 0, "score": score, "warn": warn}

    def job(i, artist, title, state, dest="Rap & Hip-Hop", src=None, q="FLAC 16/44"):
        fn = f"@@music\\{artist}\\{title}.flac"
        return {
            "job_id": f"job-{i}",
            "source": src or {"kind": "soulseek", "username": f"peer{i}", "remote_filename": fn, "size": 31_000_000 + i},
            "meta": {"artist": "", "title": "", "album": "", "year": None, "label": None},
            "artwork_url": None, "format_in": None, "tracks": 1, "display": f"{artist} — {title}",
            "dest_playlist": dest, "state": state, "quality_label": q,
            "alternates": [cand("alt1", fn, 30_100_000)], "tried_source_ids": [], "created_at": T0 - i * 900,
            "attempt": 1,
        }

    crate_jobs = [
        job(1, "Smino", "Anita", {"kind": "downloading", "pct": 0.42, "bps": 1_850_000, "eta_s": 14}),
        job(2, "Little Simz", "Venom", {"kind": "enqueued", "queue_position": 3}),
        job(3, "JID", "Surround Sound", {"kind": "processing"}),
        job(4, "Mos Def", "Ms. Fat Booty", {"kind": "ready", "track_id": tracks[2]["id"]}),
        job(5, "Kendrick Lamar", "DNA.", {"kind": "rejected", "reason": {"lossy_inside": {"cutoff_hz": 16100}}}),
        job(6, "Baco Exu do Blues", "Te Amo Disgraça", {"kind": "failed", "reason": "o peer saiu da rede", "retryable": True}),
        job(7, "DJ Arana", "Montagem Sinistra", {"kind": "waiting", "reason": "purchase", "url": "https://example.bandcamp.com/track/x", "since_secs": 300},
            dest="Funk & Soul", src={"kind": "bandcamp", "item_type": "track", "item_id": 77, "url": "https://example.bandcamp.com/track/x"}),
        job(8, "Ana Frango Elétrico", "Electric Fish", {"kind": "stalled", "since_secs": 95}, dest="Funk & Soul"),
    ]
    tidal = {
        "jobs": [
            {"id": "t1", "url": "https://tidal.com/browse/mix/001", "playlist": "Funk & Soul", "status": "ok",
             "added": "2026-12-07 21:10", "resumo": "12 baixadas, 3 já no acervo", "inicio": "21:10", "fim": "21:16"},
            {"id": "t2", "url": "https://tidal.com/browse/album/002", "playlist": "Rap & Hip-Hop", "status": "parcial",
             "added": "2026-12-07 22:02", "resumo": "8 baixadas, 2 não enviadas", "inicio": "22:02", "fim": "22:07"},
            {"id": "t3", "url": "", "playlist": "Trance", "status": "baixando", "added": "2026-12-08 09:40",
             "resumo": "4 de 11", "inicio": "09:40", "fim": None, "titulo": "Seleção: Lumen Varga", "origem": "album:003",
             "n_faixas": 11},
            {"id": "t4", "url": "https://tidal.com/browse/track/004", "playlist": "Funk & Soul", "status": "recusada",
             "added": "2026-12-08 09:41", "resumo": "1 recusada (lossy por dentro, corte 16,1 kHz)", "inicio": "09:41", "fim": "09:42"},
            {"id": "t5", "url": "https://tidal.com/browse/playlist/005", "playlist": "Rap & Hip-Hop", "status": "fila",
             "added": "2026-12-08 09:43", "resumo": "", "inicio": None, "fim": None},
            {"id": "t6", "url": "https://tidal.com/browse/mix/006", "playlist": "Trance", "status": "falhou",
             "added": "2026-12-08 08:00", "resumo": "sessão da Tidal expirada", "inicio": "08:00", "fim": "08:00"},
        ],
        "pastas": ["Funk & Soul", "Rap & Hip-Hop", "Trance"],
    }
    radio_excluded = {
        "familiarity_ready": True,
        "tracks": [dict(by_title["Outro"], radio={
            "never_ends": False, "motor_attempts": 2, "early_skips": 0, "early_skips_total": 0, "ended": 0,
            "never_at": T0 - 3 * DAY, "off_stations": [], "released_at": None}),
            dict(by_title["Lado B"], radio={
            "never_ends": True, "motor_attempts": 5, "early_skips": 4, "early_skips_total": 4, "ended": 0,
            "never_at": None, "off_stations": [], "released_at": None})],
    }
    sync = [{"device_id": "s24", "last_batch_at": T0 - 5 * 3600, "accepted": 12, "rejected": 0, "plays": 11,
             "likes": 1, "total_accepted": 1834}]

    data = {
        "kind": "synth",
        "t0": T0,
        "tracks": tracks,
        "history": history,
        "lyrics": lyrics,
        "album_color": album_color,
        "album_palette": album_palette,
        "now_playing": now_playing,
        "aliases": aliases,
        "stations": stations,
        "mood_vocab": mood_vocab,
        "crate_jobs": crate_jobs,
        "tidal": tidal,
        "radio_excluded": radio_excluded,
        "sync": sync,
        "playlists_extra": ["Treino"],  # pasta vazia no disco (diálogo Mover)
    }
    with open(os.path.join(OUT, "data.json"), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
    print(f"{len(tracks)} faixas, {len(ALBUMS)} álbuns -> {OUT}")


if __name__ == "__main__":
    build()
