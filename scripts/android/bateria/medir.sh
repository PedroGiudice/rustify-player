#!/bin/bash
# Mede o consumo do Rustify no S24 por alguns segundos e resume. Roda NA VM: o adb é o da
# cmr-auto, com o S24 no cabo. Só leitura no aparelho: não abre o app, não toca na tela e
# não toca música (quem põe o aparelho na situação a medir é o dono).
#
#   scripts/android/bateria/medir.sh <rótulo> [segundos=60] [pasta=/tmp/bateria-s24]
#
# Uma medição por situação: tela ligada tocando, tela ligada pausado, tela apagada tocando.
# O que cada número significa está no cabeçalho do ler.py; método e valores de referência
# (0.2.108, 20/12/2026) em docs/contexto/20122026-bateria-s24.md.
set -euo pipefail
D=$(cd "$(dirname "$0")" && pwd)
LABEL=${1:?rótulo da situação (ex.: tocando_inicio)}
SEC=${2:-60}
OUT=${3:-/tmp/bateria-s24}
HOST=${BATERIA_HOST:-cmr-auto@100.102.249.9}
mkdir -p "$OUT"
timeout $((SEC + 120)) ssh -o ConnectTimeout=10 "$HOST" "timeout $((SEC + 100)) adb shell 'sh -s $SEC'" \
  < "$D/amostra.sh" > "$OUT/$LABEL.txt" 2>&1
python3 "$D/ler.py" "$OUT/$LABEL.txt"
