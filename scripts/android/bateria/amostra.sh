# Amostra de consumo do Rustify no S24. Roda NO APARELHO, via `adb shell sh -s <segundos>`
# (quem chama e o medir.sh). So leitura: /proc, sysfs e dumpsys. Nao altera nada no aparelho.
# Saida: linhas "#CHAVE valor" de contexto, duas fotos (A e B) do tempo de CPU de cada thread
# do app e do renderer do WebView, uma amostra por segundo de GPU e corrente, e duas fotos
# (#USO0, #USO1) do modelo de energia do sistema para o app. Quem resume e o ler.py.
DUR=${1:-30}
PKG=dev.cmr.rustifyplayer
MAIN=$(pidof $PKG)
# renderer do WebView: processo isolado filho do webview_zygote nascido logo depois do app
REND=""
if [ -n "$MAIN" ]; then
  for p in $(ps -A -o PID,NAME | grep sandboxed_process | awk '{print $1}'); do
    if [ "$p" -gt "$MAIN" ] && { [ -z "$REND" ] || [ "$p" -lt "$REND" ]; }; then REND=$p; fi
  done
fi
echo "#META dur=$DUR main=$MAIN rend=$REND date=$(date +%s) $(date '+%H:%M:%S')"
echo "#TOP $(dumpsys activity activities | grep -E 'topResumedActivity' | head -1)"
echo "#WAKEFUL $(dumpsys power | grep -E 'mWakefulness=' | head -1)"
echo "#MEDIA $(dumpsys media_session | grep -A12 "package=$PKG" | grep -E 'state=PlaybackState' | head -1 | cut -c1-90)"
echo "#NET $(dumpsys connectivity | grep -E 'Active default network' | head -1)"
echo "#DISPLAY $(dumpsys display 2>/dev/null | grep -oE 'renderFrameRate [0-9.]+' | head -1)"
for p in $MAIN $REND; do
  echo "#PROC $p $(cat /proc/$p/cmdline | tr '\0' ' ' | cut -c1-60) oom=$(cat /proc/$p/oom_score_adj 2>/dev/null) frozen=$(cat /sys/fs/cgroup/uid_*/pid_$p/cgroup.freeze 2>/dev/null)"
done
dumpsys power | sed -n '/Wake Locks: size/,/^$/p' | sed 's/^/#WL /'

snap() {
  for p in $MAIN $REND; do
    for t in /proc/$p/task/*; do
      if read -r line < $t/stat 2>/dev/null; then echo "$1 $p $line"; fi
    done
  done
  read -r cpu < /proc/stat; echo "$1 0 $cpu"
  read -r up rest < /proc/uptime; echo "#UP$1 $up"
}
# Modelo de energia do sistema para o app (mAh acumulados de CPU e audio), com o instante.
UIDN=$(cmd package list packages -U $PKG 2>/dev/null | sed 's/.*uid://' | head -1)
ULAB="u0a$((UIDN - 10000))"
uso() {
  u=$(dumpsys batterystats --usage 2>/dev/null | grep -A1 "UID $ULAB:" | tr '\n' ' ')
  read -r up rest < /proc/uptime; echo "#USO$1 $up $u"
}
uso 0
snap A
i=0
FIM=$(( $(date +%s) + DUR ))
while [ $(date +%s) -lt $FIM ]; do
  g=$(cat /sys/kernel/gpu/gpu_busy 2>/dev/null); f=$(cat /sys/kernel/gpu/gpu_clock 2>/dev/null)
  if [ $((i % 2)) -eq 0 ]; then c=$(dumpsys battery | grep 'current now' | awk '{print $3}'); else c=""; fi
  echo "#S $i gpu=$g clk=$f cur=$c"
  sleep 1
  i=$((i+1))
done
snap B
uso 1
echo "#END $(date +%s)"
