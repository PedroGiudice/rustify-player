---
paths:
  - "src/mobile/**"
  - "src/gl/host.ts"
  - "src-tauri/crates/tauri-plugin-rustify-audio/android/**"
  - "src-tauri/src/mobile_sync.rs"
  - "scripts/android/bateria/**"
  - "scripts/release_android.sh"
---

# Bateria no S24

Medição, números e o que falta medir: `docs/contexto/20122026-bateria-s24.md` (0.2.108,
20/12/2026). O que ela deixou de regra:

## O custo é o quadro, não a cena

No WebView do S24 (tela de 120 Hz), qualquer coisa que mude a tela a cada quadro custa
1,5 a 1,9 núcleo e 30 a 44 % da GPU, desenhe o que desenhar. O fundo a 120 quadros
gastava ~240 mA; uma transição de CSS de 0,12 s reescrita 25 vezes por segundo (o medidor
do mini) segurava ~175 mA sozinha.

- **Tudo que anima em laço no celular pede quadro a `frames`** (`src/mobile/frameClock.ts`,
  teto `MOBILE_FPS` = 60): o motor WebGL recebe `raf: frames.request` / `caf: frames.cancel`
  (`GlBg.tsx`), o fundo 2D e o medidor do mini (`Dock.tsx`, `stepVu`) chamam direto. Quem
  está parado não pede quadro. Um callback que estoura não cala os outros do mesmo quadro.
- **Movimento contínuo é pintado por JS dentro desse relógio.** Transição de CSS fica para
  mudança de estado que termina (abrir, fechar, trocar de tela). `styles.test.ts` trava:
  `.vu i` sem `transition`, nenhum `infinite` no CSS do celular.
- Taxa menor fora do Tocando agora e fundo parado com a música pausada cabem no mesmo
  relógio (a opção `fps` é lida a cada quadro), mas são decisão do CEO.

## Com a tela fora de vista, o nativo não fala com a página

- `UiGate` (plugin de áudio): `position` e `fft` saem só com a interface à vista;
  `state_changed`, `track_changed` e o atualizador saem sempre. Evento novo que só serve
  para pintar entra em `UiGate.shouldDeliver`. A página se re-sincroniza por `get_state`
  no `visibilitychange` e no `focus` (`store.ts`).
- **`Plugin.onStop`/`onResume`/`onPause` não chegam no Tauri 2.11.6**: o `TauriActivity`
  gerado define o `TauriLifecycleObserver` e ninguém o registra (só `onRestart` é
  entregue). Quem precisa de ciclo de vida no plugin registra observador próprio em
  `ProcessLifecycleOwner`, na thread principal, como o `UiGateLifecycle` (`UiGate.kt`).
  O `PendingConfirm` do atualizador ainda depende do `onResume` que não chega.
- `SpectrumDuty` + `PcmRing`: o espectro só trabalha com alguém para ver e áudio chegando;
  a linha de áudio faz cópia em bloco e a mistura para mono roda na thread do espectro.
- O widget da tela inicial (outro branch) ouve o player direto, fora dessa porta.

## Sync

`PostBackoff` (`mobile_sync.rs`) espaça só o POST (1, 2, 4, 8, 15 min). O ciclo de 60 s
continua lendo o diário para alimentar o anel de recentes antes de qualquer rede.

## Medir

```bash
scripts/android/bateria/medir.sh <rótulo> 60    # na VM; adb da cmr-auto; só leitura
```

- ms/s de CPU compara rodadas da mesma situação. Entre tela ligada e apagada o aparelho
  troca de núcleo e de frequência: use os mA do modelo.
- Separar causas sem instalar nada: segurar ou limitar o `requestAnimationFrame` pelo
  depurador do WebView (`scripts/android/cdp_eval.py`) e medir de novo.
- Tocar faixa grava escuta: quem põe o aparelho na situação a medir é o CEO. Com
  autorização dele, tocar como sequência de álbum (`__mobileStore.playList(lista, 0,
  "album_seq", null, {mode: "off"})` pelo depurador), que fica fora dos sinais do motor,
  e listar no relatório o que ficou gravado.
- Referência com os consertos (21/12/2026, APK de `main`): tocando na Início 140 mA de CPU
  e 22 % de GPU; pausado 89 mA e 22 %; tela apagada tocando 18 a 24 mA, sem a linha
  `rustify-spectru` entre as ativas. Linha do espectro de volta com a tela apagada =
  a porta de visibilidade parou de fechar.
- Antes de comparar duas rodadas, conferir que o APK instalado é o mesmo
  (`dumpsys package dev.cmr.rustifyplayer | grep lastUpdateTime`): em 20/12 outra sessão
  instalou um build no meio da medição.

## Testes do plugin Kotlin num worktree

O worktree não traz os arquivos gerados do projeto Android. Copiar do checkout principal
`src-tauri/gen/android/{tauri.settings.gradle,app/tauri.build.gradle.kts,app/tauri.properties,app/proguard-tauri.pro}`
e trocar, no `tauri.settings.gradle`, o caminho do `tauri-plugin-rustify-audio` pelo do
worktree. Depois: `./gradlew :tauri-plugin-rustify-audio:testDebugUnitTest`.

## Em aberto

O APK publicado é build de depuração (`--debug`: app `debuggable`, Rust sem otimização).
Quanto isso pesa na bateria não foi medido; um APK otimizado perde `run-as` e o depurador
do WebView, que os roteiros de `scripts/android/` usam.
