#!/usr/bin/env python3
"""Lê a saída do amostra.sh e resume o consumo do Rustify no S24.

    python3 scripts/android/bateria/ler.py <arquivo>...

O que cada número é:
- CPU: tempo de CPU (utime + stime de /proc/<pid>/task/*/stat) por segundo de relógio,
  somando o processo do app e o renderer do WebView. 1000 ms/s = um núcleo inteiro.
- GPU ocupada: /sys/kernel/gpu/gpu_busy, uma amostra por segundo.
- Corrente: `dumpsys battery`, da bateria INTEIRA (todos os apps e a tela). No cabo USB
  o aparelho carrega e ela é positiva; só serve para comparar duas situações seguidas.
- mA modelados: o que o `batterystats --usage` do sistema atribuiu ao app na janela
  (perfil de energia do aparelho x tempo de CPU por núcleo e frequência). É modelo, não
  amperímetro, e o sistema imprime o acumulado com 3 algarismos: numa janela de 40 s o
  erro de arredondamento chega a +-10 mA. GPU e tela não entram nesse número.
"""
import re
import sys
import statistics as st

HZ = 100  # CLK_TCK do Android


def parse(path):
    meta, wl, samples = {}, [], []
    snaps = {"A": {}, "B": {}}
    tot = {}
    for raw in open(path, errors="replace"):
        line = raw.rstrip("\n")
        if line.startswith("#S "):
            m = re.match(r"#S (\d+) gpu=(\S*) clk=(\S*) cur=(\S*)", line)
            if m:
                samples.append((int(m[1]), m[2], m[3], m[4]))
        elif line.startswith("#WL "):
            wl.append(line[4:])
        elif line.startswith("#"):
            k, _, v = line[1:].partition(" ")
            meta.setdefault(k, []).append(v)
        elif line[:2] in ("A ", "B "):
            tag, pid, rest = line.split(" ", 2)
            if pid == "0":
                f = rest.split()
                vals = list(map(int, f[1:9]))
                tot[tag] = (sum(vals), vals[3] + vals[4])  # total, idle+iowait
                continue
            lp, rp = rest.find("("), rest.rfind(")")
            tid = rest[:lp].strip()
            comm = rest[lp + 1 : rp]
            f = rest[rp + 2 :].split()
            jiff = int(f[11]) + int(f[12])  # utime + stime
            snaps[tag][(pid, tid)] = (comm, jiff)
    return meta, wl, samples, snaps, tot


def main(path, top=14):
    meta, wl, samples, snaps, tot = parse(path)
    m = meta.get("META", [""])[0]
    dur = float(re.search(r"dur=(\d+)", m)[1])
    main_pid = re.search(r"main=(\d*)", m)[1]
    rend_pid = re.search(r"rend=(\d*)", m)[1]
    # duração real pelo relógio do aparelho
    try:
        t0 = int(re.search(r"date=(\d+)", m)[1])
        t1 = int(meta["END"][0])
        real = max(1, t1 - t0)
    except Exception:
        real = dur
    try:
        real = float(meta["UPB"][0]) - float(meta["UPA"][0])
    except Exception:
        pass
    print(f"== {path}  ({m})  janela real {real:.1f}s")
    for k in ("TOP", "WAKEFUL", "MEDIA", "NET", "DISPLAY"):
        print(f"   {k}: {meta.get(k, [''])[0].strip()[:150]}")
    for p in meta.get("PROC", []):
        print(f"   PROC: {p}")
    print("   WAKELOCKS: " + (" | ".join(x.strip()[:110] for x in wl[1:]) or "nenhuma"))
    rows, per_proc = [], {}
    for key, (comm, jb) in snaps["B"].items():
        ja = snaps["A"].get(key, (comm, 0))[1]
        d = jb - ja
        per_proc[key[0]] = per_proc.get(key[0], 0) + d
        if d > 0:
            rows.append((d, key, comm))
    rows.sort(reverse=True)
    names = {main_pid: "app", rend_pid: "renderer"}
    total = sum(per_proc.values())
    print(f"   CPU total do app: {total * 1000 / HZ / real:.1f} ms/s  ({total / HZ / real * 100:.2f}% de um núcleo)")
    for pid, j in per_proc.items():
        print(f"     {names.get(pid, pid)} (pid {pid}): {j * 1000 / HZ / real:.1f} ms/s")
    for d, (pid, tid), comm in rows[:top]:
        print(f"       {d * 1000 / HZ / real:7.1f} ms/s  {names.get(pid, pid):8s} {comm}")
    if "A" in tot and "B" in tot:
        dt = tot["B"][0] - tot["A"][0]
        di = tot["B"][1] - tot["A"][1]
        if dt > 0:
            print(f"   Sistema inteiro: {(1 - di / dt) * 100:.1f}% de CPU ocupada (8 núcleos somados = 100%)")
    g = [int(s[1]) for s in samples if s[1].isdigit()]
    c = [int(s[3]) for s in samples if s[3].lstrip("-").isdigit()]
    clk = [int(s[2]) for s in samples if s[2].isdigit()]
    if g:
        print(f"   GPU ocupada: média {st.mean(g):.1f}%  mediana {st.median(g)}  máx {max(g)}  (n={len(g)})  clock médio {st.mean(clk) if clk else 0:.0f}")
    if c:
        print(f"   Corrente da bateria (mA, + = carregando): média {st.mean(c):.0f}  mín {min(c)}  máx {max(c)}  (n={len(c)})")
    uso = model_ma(meta)
    if uso:
        print("   Modelo de energia do sistema para o app, na janela de %.0f s: CPU %.0f mA, áudio %.0f mA" % uso)


def model_ma(meta):
    """(segundos, mA de CPU, mA de áudio) entre as fotos #USO0 e #USO1, ou None."""
    try:
        a, b = meta["USO0"][0], meta["USO1"][0]
        ta, tb = float(a.split()[0]), float(b.split()[0])

        def field(text, name):
            # O sistema imprime 3 algarismos. O total (`cpu=136`) arredonda em 1 mAh
            # quando passa de 100; as parcelas por estado (`cpu:fg=`, `cpu:bg=`,
            # `cpu:fgs=`, `cpu:cached=`) são menores e guardam mais casas: somá-las dá
            # a diferença mais fina. Sem parcelas, vale o total.
            text = text.split("(on battery")[0]
            parts = re.findall(rf"\b{name}:\w+=([\d.]+)", text)
            if parts:
                return sum(map(float, parts))
            m = re.search(rf"\b{name}=([\d.]+)", text)
            return float(m[1]) if m else 0.0

        hours = (tb - ta) / 3600
        if hours <= 0:
            return None
        return (
            tb - ta,
            (field(b, "cpu") - field(a, "cpu")) / hours,
            (field(b, "audio") - field(a, "audio")) / hours,
        )
    except Exception:
        return None


if __name__ == "__main__":
    for p in sys.argv[1:]:
        main(p)
        print()
