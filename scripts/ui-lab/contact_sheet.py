#!/usr/bin/env python3
"""Folha de contato das capturas do lab (revisão rápida de muitas telas).

    python3 scripts/ui-lab/contact_sheet.py [--cols 2] [--width 1866] [--out DIR] <png> [<png> ...]

Junta as capturas em folhas de `cols` colunas, reduzidas para caber em
`width` px de largura total, com o nome de cada uma no canto. Grava
`sheet-01.png`, `sheet-02.png`... em --out (padrão: a pasta da 1ª captura,
subpasta sheets/). Serve para olhar 4 telas de uma vez; o detalhe fino se
confere na captura inteira.
"""
import argparse
import os

from PIL import Image, ImageDraw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pngs", nargs="+")
    ap.add_argument("--cols", type=int, default=2)
    ap.add_argument("--rows", type=int, default=2)
    ap.add_argument("--width", type=int, default=1866)
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(a.pngs[0])), "sheets")
    os.makedirs(out, exist_ok=True)
    per = a.cols * a.rows
    for n, i in enumerate(range(0, len(a.pngs), per), start=1):
        group = a.pngs[i:i + per]
        ims = [Image.open(p).convert("RGB") for p in group]
        cw = a.width // a.cols
        ch = int(ims[0].height * cw / ims[0].width)
        sheet = Image.new("RGB", (cw * a.cols, ch * ((len(ims) + a.cols - 1) // a.cols)), (40, 40, 40))
        d = ImageDraw.Draw(sheet)
        for k, (im, p) in enumerate(zip(ims, group)):
            x, y = (k % a.cols) * cw, (k // a.cols) * ch
            sheet.paste(im.resize((cw - 4, ch - 4), Image.LANCZOS), (x + 2, y + 2))
            label = os.path.basename(p)[:-4]
            d.rectangle([x + 2, y + 2, x + 10 + 7 * len(label), y + 18], fill=(255, 230, 0))
            d.text((x + 6, y + 4), label, fill=(0, 0, 0))
        path = os.path.join(out, f"sheet-{n:02d}.png")
        sheet.save(path)
        print(path)


if __name__ == "__main__":
    main()
