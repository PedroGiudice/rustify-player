#!/usr/bin/env python3
"""YAML de tema -> o mapa de CSS vars que o `load_theme` do app devolve.

    python3 scripts/ui-lab/theme_vars.py <tema.yaml> [...] --out <dir>

Grava `<dir>/<nome-do-arquivo-sem-.yaml>.json` no formato do IPC
(`{"vars": {...}, "contrast": []}`) e `<dir>/index.json` (lista do
`list_themes`). O mock do lab serve esses JSONs no lugar do backend.

Fidelidade: reaproveita `scripts/themes/validate.py`, que já é a réplica
testada de `yaml_key_to_css_prop` + `bridge_legacy_to_extractor_lab` +
`enforce_fg_ramp` (desktop.rs), e porta aqui a única peça que faltava, o
`ensure_bg_ink_contrast` (piso 3:1 do ink do fundo contra o canvas). Duas
diferenças de borda com o serde_yaml foram tratadas: booleano não vira var
(o Rust só aceita String e Number) e float sai como o Rust imprime. A lista
de contraste (`contrast`) sai vazia: só o Settings a mostra e ela não muda
nada na tela.
"""
import argparse
import colorsys
import json
import os
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "themes"))
import validate as V  # noqa: E402


def flatten(val, prefix, out):
    """yaml_to_css_vars do desktop.rs: Mapping desce, String/Number viram var,
    o resto (bool, null, lista) é ignorado."""
    if isinstance(val, dict):
        for k, v in val.items():
            k = str(k)
            if k in ("name", "author"):
                continue
            flatten(v, k if not prefix else f"{prefix}-{k}", out)
    elif isinstance(val, bool) or val is None:
        return
    elif isinstance(val, (str, int, float)):
        prop = V.key_to_prop(prefix)
        if prop is not None:
            out[prop] = val if isinstance(val, str) else rust_number(val)


def rust_number(n):
    if isinstance(n, int):
        return str(n)
    s = repr(n)
    return s if ("." in s or "e" in s or "inf" in s or "nan" in s) else s + ".0"


def _lum(hexs):
    rgb = V.hex_to_rgb(hexs)
    return None if rgb is None else V.lum(*rgb)


def hsl_to_hex(h, s, l):
    # mesma conta do hsl_to_hex do desktop.rs (colorsys usa HLS)
    if s <= 1e-12:
        r = g = b = l
    else:
        r, g, b = colorsys.hls_to_rgb(h, l, s)
    c = lambda v: max(0, min(255, int(round(v * 255))))
    return f"#{c(r):02x}{c(g):02x}{c(b):02x}"


def ensure_bg_ink_contrast(ink, canvas, min_ratio=3.0):
    """Porte de ensure_bg_ink_contrast (desktop.rs). None = já contrasta ou
    não parseia."""
    irgb, crgb = V.hex_to_rgb(ink), V.hex_to_rgb(canvas)
    if irgb is None or crgb is None:
        return None
    cy = V.lum(*crgb)
    ratio = lambda y: (max(y, cy) + 0.05) / (min(y, cy) + 0.05)
    if ratio(V.lum(*irgb)) >= min_ratio:
        return None
    h, l, s = colorsys.rgb_to_hls(*irgb)
    dark = cy < 0.18
    hexs = hsl_to_hex(h, s, l)
    for _ in range(40):
        if ratio(_lum(hexs)) >= min_ratio:
            return hexs
        l = min(l + 0.02, 0.85) if dark else max(l - 0.02, 0.08)
        hexs = hsl_to_hex(h, s, l)
    return hexs


def load_theme(path):
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    vars_ = {}
    flatten(doc, "", vars_)
    V.apply_bridge(vars_)
    V.enforce_fg_ramp(vars_)
    ink, canvas = vars_.get("--bg-ink"), vars_.get("--bg-canvas")
    if ink and canvas:
        lifted = ensure_bg_ink_contrast(ink, canvas)
        if lifted:
            vars_["--bg-ink"] = lifted
    info = {
        "filename": os.path.basename(path),
        "name": str(doc.get("name") or os.path.basename(path)),
        "author": str(doc.get("author") or ""),
    }
    return {"vars": dict(sorted(vars_.items())), "contrast": []}, info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("themes", nargs="+")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    index = []
    for p in a.themes:
        if not p.endswith(".yaml"):
            continue
        res, info = load_theme(p)
        index.append(info)
        name = os.path.basename(p)[: -len(".yaml")]
        with open(os.path.join(a.out, f"{name}.json"), "w", encoding="utf-8") as f:
            json.dump(res, f, ensure_ascii=False, indent=1)
        print(f"{info['filename']}: {len(res['vars'])} vars")
    index.sort(key=lambda x: x["name"].lower())
    with open(os.path.join(a.out, "index.json"), "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
