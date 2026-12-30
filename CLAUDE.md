# Rustify Player — Claude Project Rules

## Compilacao e release

**Nao compilar ate ter certeza de que nao fara mais edicoes no momento.**
Acumule todas as mudancas pendentes (backend + frontend) e compile/release
uma unica vez no final. Compilacoes intermediarias poluem o contexto e
desperdicam tokens. `cargo check` pontual e ok pra validar sintaxe critica;
`release.sh` so quando for entregar pro usuario testar.

```bash
# Validacao rapida (sem binario, sem bundle)
cargo check --manifest-path src-tauri/Cargo.toml

# Release completo (build + .deb + publish GH)
./scripts/release.sh
```

**release.sh NAO bumpa versao** — le `tauri.conf.json` e sobe o asset com
`--clobber`. Bump manual (`chore: bump X.Y.Z`) ANTES de rodar, senao o .deb
publicado da versao anterior e sobrescrito por um binario diferente com o
mesmo nome (aconteceu na 0.2.72→0.2.73, 13/08).
**Antes do bump, `git fetch` e olhar `origin/main`**: outra sessão pode ter
publicado no meio (30/12/2026: a 0.2.112 saiu por outra sessão enquanto esta
leva, já documentada como 0.2.112, estava em teste; saiu como 0.2.113). Trazer
o `origin/main` para baixo do trabalho (`git rebase origin/main`) e só então
escolher o número; o mesmo número em duas sessões sobrescreve o pacote da
primeira.

A cmr-auto puxa com:

```bash
# A tag `dev` acumula TODOS os .deb ja publicados (69 em 08/2026) — baixar
# com '*.deb' puxa a colecao inteira. Sempre nomear a versao:
V=0.2.69
gh release download -R PedroGiudice/rustify-player -p "rustify-player_${V}_amd64.deb" -D /tmp --clobber
sudo dpkg -i /tmp/rustify-player_${V}_amd64.deb
```

Nao compilar localmente na cmr-auto — i5 8th gen leva minutos. A VM leva
segundos. Release.sh e o unico caminho.

### Ambiente de build da VM (reconstruído em 25/09, depois da migração CMR-256)

A migração para o servidor dedicado levou o repo, mas não o ambiente. Sem
os itens abaixo, nada compila ou nada publica. Conferir antes de culpar o
código:

- `npm ci` (o `node_modules` não vem com o repo; `release.sh` usa `bun run build`).
- `libgstreamer-plugins-bad1.0-dev` (apt): traz o `gstreamer-play-1.0.pc`.
  Sem ele o `audio-engine` não compila, nem os testes.
- `cargo tauri` = tauri-cli **2.11.5** (`cargo install tauri-cli --version
  "=2.11.5" --locked`), mesma minor do crate `tauri` 2.11. O crate está travado
  em **2.11.6** no `Cargo.lock` desde 20/12/2026 (a 2.11.0 tinha dois avisos de
  segurança: GHSA-7gmj-67g7-phm9 e GHSA-w28w-mhc8-qvjv); o `Cargo.toml` pede só
  `"2"`, então quem manda é o lock (`cargo update -p tauri --precise <versão>`).
- Os dois scripts de release abortam se a minor do `cargo tauri` não for a do
  crate `tauri` do `Cargo.lock`. Motivo (20/12/2026): a sessão do upgrade para a
  2.13 trocou o `cargo-tauri` global para a 2.13.1 com `main` em 2.11, sem
  aviso. Enquanto `main` for 2.11, a 2.11.5 fica em
  `~/.local/share/tauri-cli-2.11.5/bin`; publicar com
  `PATH=$HOME/.local/share/tauri-cli-2.11.5/bin:$PATH ./scripts/release.sh`
  (idem o `release_android.sh`).
- Rust da VM: **1.100.1** desde 19/12/2026 (o repo não fixa versão; outra sessão
  atualizou). O workspace declara `rust-version = "1.78"`: API do `std` mais
  nova que isso não entra sem subir esse número (caso real: o 1.100 deprecou
  `fetch_update` e o substituto `try_update` não existe no 1.78; o contador do
  espectro em `desktop.rs` virou laço de compare-exchange). A **0.2.107**
  (20/12/2026, `.deb` e APK) é o primeiro binário feito com esse compilador e
  com o Tauri 2.11.6, e não traz mais nada: comportamento que mude a partir
  dela sem mudança de código do app tem aí o primeiro suspeito.
- Worktree novo (`.claude/worktrees/*`) não traz o que o git ignora: `npm ci` e
  copiar do checkout principal `src-tauri/binaries/` e
  `src-tauri/crates/audio-engine/tests/fixtures/`. Sem as fixtures, 17 testes de
  `slsk::*` caem com "No such file or directory" e parecem regressão.
- Android: JDK 17 (`openjdk-17-jdk-headless`); SDK em `~/Android/Sdk` com
  `platform-tools`, `platforms;android-36`, `build-tools;36.1.0` (o AGP
  baixa a `35.0.0` sozinho) e `ndk;27.0.12077973`; `rustup target add
  aarch64-linux-android`. `ANDROID_HOME`/`NDK_HOME` já vêm do `~/.zshrc`.
- Keystore: `~/.android/debug.keystore` é a cópia do backup
  `cmr-auto:~/backups/rustify-debug.keystore` (certificado SHA-256
  `5B:79:A4:13:…:4D:A3:49:32`). Outra keystore quebra o auto-update do S24.
- Qdrant embutido: `src-tauri/binaries/qdrant-x86_64-unknown-linux-gnu`
  (gitignored). Se faltar, o `release.sh` baixa a versão *latest*, o que
  pode trocar a versão do banco na cmr-auto sem decisão. Manter a mesma
  do `/usr/bin/qdrant` de lá (1.17.1 em 25/09).

## Superfície de rede (hardening 2026-07-17, v0.2.59)

Todas as portas do app na cmr-auto escutam SÓ em 127.0.0.1 — MCP bridge
(:9223), Qdrant sidecar (:6333/:6334), media server (:19876). Spec:
`docs/superpowers/specs/2026-07-17-full-pro-design.md`. EXCECAO deliberada
(v0.2.73): o **sync receiver** (`src/sync_receiver.rs`) escuta em
`<ip-tailscale>:19878` — e o alvo do sync de play_events do S24 e so a
tailnet alcanca (WireGuard e o canal cifrado; sem tailnet ele nem sobe).
Nao "corrigir" pra loopback: quebraria o sync mobile. NUNCA reabrir
bind pra 0.0.0.0 (o bridge executa JS/IPC arbitrário sem auth = RCE na
LAN). **Cadeado da ponte (29/10/2026, ADR 002)**: a ponte é cópia local do
plugin (`src-tauri/crates/mcp-bridge`, `gate.rs`), nasce DESLIGADA e recusa
todo comando que lê ou mexe na tela até o CEO ligar **Tweaks > Controle
remoto > Ponte MCP**; ligada com cliente conectado, a pílula âmbar "Ponte
conectada" aparece na sidebar. `app_eval.sh` e o `driver_session` falham com
"ponte desligada no app" enquanto está Off: ligar é gesto do CEO, nunca da
sessão. Acesso da VM é por túnel SSH (idempotente — porta local já
respondendo = túnel de pé):

```bash
# Probes MCP no app real (só com Tweaks > Controle remoto ligado pelo CEO):
ssh -f -N -o ExitOnForwardFailure=yes -L 9223:localhost:9223 cmr-auto@100.102.249.9
# driver_session: host=127.0.0.1 port=9223
# Se a 9223 ainda estava presa quando o app reabriu (dpkg -i + reabrir
# rápido), o bridge sobe na 9224: conferir com `ss -tlnp | grep rustify`
# na cmr-auto e tunelar a porta que aparecer (aconteceu em 11/10).

# Qdrant (curator, scripts de classificação):
ssh -f -N -o ExitOnForwardFailure=yes -L 16333:localhost:6333 cmr-auto@100.102.249.9
# CURATOR_QDRANT default já aponta pra http://127.0.0.1:16333
```

CSP sem hosts externos: Instrument Sans é bundlada
(`src/assets/fonts/` + @font-face no extractor-lab.css) — não
reintroduzir @import/CDN de fontes. JWT + rustify.aidvlabs.com ficaram
RESERVADOS (sem serviço exposto a proteger); gatilho de reabertura na spec.

## Regras duras de IPC e de tela (desde 31/10/2026)

- **Comando IPC que fala com Qdrant, disco ou rede é `async` e passa por `off_main`**
  (`desktop.rs`), com teto: `IPC_QUICK` 5 s no caminho quente da barra (perfil,
  familiaridade, cor da capa, letra; também `slsk_dedup_probe`) ou `IPC_SCAN` 30 s (listas,
  busca, rádio, escritas). Estourou: erro na hora, o trabalho termina e é descartado. Comando
  síncrono prendia a thread da janela: Qdrant lento congelava fundo, barra e janela. A
  gravação de escuta do player também roda fora da thread da janela e sem segurar o lock do
  snapshot.
- **`player-state` carrega `track_id`.** O frontend descarta `TrackEnded`/`Position` de outra
  faixa com `isStalePlayerEvent` (`tauri.ts`, usado na PlayerBar); o `EngineTrackIds` da
  thread de eventos (`desktop.rs`) lembra as 4 últimas faixas do motor.
- **Estado de tela tem três saídas: vazio, erro e carregando.** Leitura passa por `settle`
  (devolve `Loaded<T>`) e `listState`/`peek` (`src/lib/loaded.ts`), renderizada por
  `EmptyState` (`tone` vazio/erro/carregando). Erro de leitura vira o tom de erro, nunca
  lista vazia: proibido `catch(() => [])` em leitura de acervo (Qdrant fora parecia acervo
  sumido). Dentro do Suspense da rota, a vista lê resource por `peek`, nunca `r()` nem
  `.latest` (a exceção derrubava a tela). ErrorBoundary na rota (`router.tsx`) e no diálogo
  Mover (`App.tsx`); a barra do player fica fora dele.
- **Falha de ação avisa**: `failNotice` (`src/lib/failNotice.ts`, sobre `store/toast.ts`):
  "Não consegui…" + [Tentar de novo]. `record_play` só roda depois que `playerPlay` aceitou.
- **Overlay devolve o foco** com `rememberFocus` (`src/lib/focusReturn.ts`; menu de contexto,
  Mover, gaveta da fila, SelectionBar). Abas trocam por setas com `tabKeyHandler`
  (`src/lib/tabKeys.ts`). Componente que sai animado usa `createPresence`
  (`src/lib/motion.ts`, atributo `data-leaving`).
- **Poll dorme com a janela oculta**: todo `setInterval` de tela passa por
  `pollWhileVisible` (`src/lib/poll.ts`).
- **Densidade por tokens**: o espaço por papel vem de `--space-*` no `:root`; o modo compacto
  troca esses tokens (e só mantém regra própria para o que não é papel de espaço, como a
  altura do play). `src/styles/layout-modes.test.ts` resolve os `var()` à mão contra o CSS.
- `src/js/`, `src/index.html`, `src/main.js` e `src/styles/tokens.css` não existem mais
  (apagados em 31/10, A51); o `resources.js` mora em `src/components/`. As cópias da ponte em
  `public/js/` são do plugin MCP e ficam.

## Branch atual

`main` — trabalho commitado direto em `main`, com rolling dev release
(tag `dev` no GitHub via `release.sh`). Sem PR para fixes pontuais.

## Avaliação de design (Impeccable)

Trabalho de UI passa pelo Impeccable; contexto em `PRODUCT.md` e `.impeccable/config.json`.
Sistema visual documentado em `DESIGN.md` (tokens, papéis, regras nomeadas, componentes; sidecar
`.impeccable/design.json`; gerado em 26/10/2026 do app real, atualizado em 31/10 pelo código da
varredura 2, sem captura nova; em 08/12 pela leva de acabamento): tela nova e crítica partem dele.
Conferência visual ANTES do release = `python3 scripts/ui-lab/capture.py --build --shots <cenas>`
(WebKitGTK da VM, mock do `__TAURI__`, fixtures; sem autorização; `scripts/ui-lab/README.md`).
Telas do CELULAR = `node scripts/ui-lab-mobile/capture.mjs --build --shots <cenas>` (Chromium da VM,
cada tela com a fonte do sistema em 1 e em 1,5, que é como o S24 do CEO roda; sem autorização;
`scripts/ui-lab-mobile/README.md`).
DEPOIS do release = app real da cmr-auto pela ponte (`scripts/impeccable/app_eval.sh
capture|detect`), com autorização do CEO. Procedimento e pontos cegos em `.claude/rules/impeccable.md`.

Avaliação completa de 26/10/2026 (17 comandos em modo proposta, consolidada em
`docs/contexto/26102026-impeccable-avaliacao.md`: critique 27/40, audit 12/20) e leva 1
(v0.2.97) com a lista A inteira mais B1/B5/B7/B8/B9/B13/B23. O que ela deixou de persistente:
- `applyTheme` grava `color-scheme` pela luminância de `--bg-paper`; selects nativos passam por
  `.select-shell` (`appearance: none` + chevron Lucide). `--ease-out` desacelera de verdade
  (`cubic-bezier(0.16,1,0.3,1)`); `--ease-in` e `--dur-screen` (tema: `motion.ease-in/screen`);
  `--fs-label` (11 px) é o piso dos rótulos; `--on-scrim[-2]` é o texto sobre capa escurecida.
- Bloco único de `prefers-reduced-motion` no fim do `extractor-lab.css`; o fundo fica calmo
  (`bgCalm` em `store/tweaks.ts`, `CALM_SPEED` em `gl/signal.ts`), não morto.
- Ícones: o boot registra só `src/icons-subset.json` (65), gerado por `node scripts/gen-icons.mjs`
  (varre `src/`; teste `icons-subset.test.ts` acusa ícone usado e não listado). Ícone novo no
  código = rodar o script antes do commit.
- `lib_autoplay_next` devolve `autoplay_pick` opcional (`known`/`discovery`); o chip da barra diz
  "rádio · descoberta". `src/lib/format.ts`: `relTime` em PT-BR e `fmtDur` truncando, únicas.
- Home: descoberta do dia (`libRecommendations` `discover[0]`), card de retomada com estado real,
  lista com vidro; Stations: leque de capas das sementes (StationViz removido); Now Playing: letra
  medida contra o pior fundo (`lyricsInk.ts`), título cede ao card, estado vazio com ações
  (`src/lib/quickPlay.ts`); Crate: um banner só, ponto "fontes ok", chegadas na barra lateral
  (`newArrivals` em `store/crate.ts`). Pendentes da avaliação: leva 2 (A24 PT-BR, A27 tokens de
  espaçamento), S24 (A26), B2/B6/B10-B12 (medição ou protótipo antes).

### Leva Impeccable de 30/10 (0.2.102): medidores, seek, fila, 1ª escuta

- **Medidores reais**: o `audio-fft` traz `level_{l,r}_{rms,peak}` (lineares, monitor do sink:
  DEPOIS do DSP e do volume; pico = máximo desde o quadro anterior, `LevelsAtomic` no callback
  RT do `pw_capture.rs`, sem lock). `src/lib/levels.ts` (um ouvinte + um rAF para todos,
  pausa com janela oculta) e `src/lib/meter.ts` (VU 99% em 300 ms, pico retém 1,5 s e cai
  20 dB/s, escala -48..0 dBFS) alimentam o `LevelMeter` da barra e o indicador "tocando agora"
  das listas (o loop de CSS antigo, que animava `height` sem medir nada, saiu).
- **Seek com perfil**: `library-indexer/src/waveform.rs` grava `wave_profile` (400 u8, RMS
  mono, 0 = -60 dBFS, 255 = 0 dBFS) e `wave_profile_v` (1 ok, 0 falha) no payload, no ingest
  (terceira decodificação completa, ~0,4 s/faixa em release) e no backfill do boot (depois do
  de qualidade, 200 ms entre faixas; medido na cmr-auto em 30/10: 2.181 faixas em ~37 min,
  0 falhas). Recalcula em todo ingest de propósito (troca de áudio mantém o id). Listagens
  excluem o campo. `lib_track_profile` -> o trilho vira contorno normalizado pela faixa
  (`src/lib/waveProfile.ts`, máscara em `components/waveMask.ts`).
- **Fila editável** (`QueueDrawer`, classe `.qedit`; `.qrow` é a linha compacta de faixa,
  NÃO reusar): arrastar pela alça, tirar, Alt+setas e Delete; `moveUpcoming`/`removeUpcoming`
  passam por `mutateQueueRealign`. Enfileirar confirma com "+N" (`queueAck`). Desde 31/10 a
  edição é pela faixa, não pelo índice (ver leva abaixo).
- **1ª escuta**: `lib_track_familiarity` (cache do motor; `full_listens` = `track_ended`) ->
  selo na barra do player.
- Escala de fonte ganhou `--fs-feature` 28 / `--fs-lead` 18 / `--fs-subhead` 15 (DESIGN.md).

### Leva Impeccable de 31/10 (varredura 2): A e B, publicada na 0.2.104 (01/11)

Relatório, lista A/B e o que ficou de fora: `docs/contexto/31102026-impeccable-varredura-2.md`
(seção "Estado em 31/10"). As regras transversais estão em "Regras duras de IPC e de tela";
motor e Crate nas rules por área. Tokens e componentes novos: `DESIGN.md`.

- **Interface toda em PT-BR** (glossário no `PRODUCT.md`). Fichas de clima/atividade da Stations:
  a chave de busca do Qdrant segue em inglês e só o RÓTULO é PT (`src/lib/moodLabels.ts`; o teste
  acusa termo novo do Rust sem rótulo). Listas de modo do limitador/filtro no Signal ficam com o
  nome original do plugin (o export de preset para o EasyEffects usa esses nomes); só "Off"/"None"
  ganham rótulo. Abas do S24: Início / Buscar / Biblioteca / Fila (`BEAT_LABELS`: o valor gravado
  não mudou).
- **Barra do player** = container `pb`, grid em `.playerbar__grid` (`minmax(0,1fr) 1.2fr
  minmax(430px,1fr)`), cortes pela largura da BARRA: < 1500 sai o medidor, < 1300 pílula sem
  o DSP, < 1100 volume 72 px; `.pb-left` é o container `pbl` (< 340 selo curto, < 260 sem
  selo). Selo único com o grau só no rádio ("rádio · 1ª escuta" / "rádio · descoberta" /
  "rádio"); álbum e fila solta sem selo; letra só pelo Now Playing. `store/lyrics.ts` é a
  fonte única da letra (barra e Now Playing). Play sem faixa retoma a última do histórico;
  sem histórico sorteia 50; acervo vazio avisa (B35). Medidor oculto sem faixa
  (`quantFrac`/`METER_STEPS` em `lib/meter.ts`).
- **Fila editada pela faixa**: `moveUpcomingTrack`, `removeUpcomingTrack`, `restoreUpcoming`,
  `clearUpcoming`, `restoreCleared` (`store/player.ts`). Limpar mantém histórico e origem;
  desfazer por 6 s no toast (Ctrl+Z). `enqueue*Many` devolve a contagem: com 0 o "+N" diz
  "já está tocando" e a seleção fica. Desfazer do Mover = `undoPlan` + `lib_move_tracks`.
  `data-selbar` no `<html>` enquanto há seleção. Risco conhecido: o motor não descarta o
  pré-carregado do gapless, então depois de "Limpar" a faixa pré-carregada pode começar e
  ser trocada logo (já acontecia; pede comando novo no Rust).
- **Biblioteca e Home**: rota de álbum `/album/<título>?artista=` (`lib/albumRoute.ts`; o
  card abre, o play do hover toca). O campo `genre` aparece como "Playlist". `Artist.cover_path`
  vem do `aggregate_artists` (`query.rs`), resolvido contra o cache em `lib_list_artists`. Aba
  Curtidas (`views/Liked.tsx`; "Tocar curtidas" = fila aberta, sem origem de rádio). Histórico
  por dia (`lib/historyDays.ts`), filtro de grade (`FilterField`, `lib/gridFilter.ts`). Home
  "Chegou esta semana" por `indexed_since` em `lib_list_tracks` (`Track.indexed_at`,
  `libListArrivals`, `lib/arrivals.ts`, visto em `kv-home-arrivals-seen`).
- **Tweaks**: seções Fundo, Áudio, Aparência e Controle remoto com âncoras; "Cor do fundo" num
  seletor de 4 modos (`bgInkMode`/`setBgInkMode`, schema do `kv-tweaks` inalterado); knob
  que depende de outro diz "Depende de …"; Scale aplica ao soltar; Relevo em "Avançado"
  recolhido (B19); "Redefinir tudo" arma e confirma. Cena acima de 16,7 ms por quadro leva
  `SCENE_META.offBudget` (`gl/meta.ts`; hoje a Nébula). Settings só com o que é dela,
  "Diagnóstico" recolhido, `Switch` com `role="switch"`. Signal: `dspError` com [Reaplicar]
  (`applyFullDspState` devolve o nº de recusas), cartões na ordem do sinal, curva de 260 px,
  traço "antes do EQ (estimado)".
- **Cor**: acento da capa com alvo 5,2:1 contra `--bg-canvas`/`--bg-paper` (não contra o ink
  do tema) e 4,5:1 sobre a lavagem de 12 %; capa acromática por croma OKLCH < 0,02; derivado
  em OKLCH, croma 0,07-0,17 (B25; `hexToOklch`/`oklchToHex`/`isAchromatic` em `lib/color.ts`).
  `ensureInkContrast`/`ensure_bg_ink_contrast`, `lyricsInk.ts` e `deriveInk` seguem em HSL.
  O checker (`theme_contrast_checks`) e o
  `validate.py` medem os sinais sobre soft, faint e o próprio `-bg`, compõem rgba sobre o paper
  e avisam colapso por ΔE OKLab < 5: temas da cmr-auto que passavam podem reprovar, rodar o
  `validate.py` lá antes do deploy.
- **Régua**: a cobertura ganhou "Perfil do seek" (`wave_profile_v` = 1).
- A27 de 26/10 (tokens de espaçamento) entrou aqui como A48 (`--space-*`).

### Leva de acabamento de 08/12 (publicada na 0.2.105, .deb e APK, em 18/12)

O que mudou por tela: `docs/contexto/08122026-impeccable-leva-acabamento.md`; sistema visual no
`DESIGN.md`. Regras e armadilhas que ficam:
- **Polir sem ver a tela produz defeito**: a fase de conferência no ui-lab derrubou metade da
  fase 1 (coração, largura fixa da pílula, `scrollbar-gutter`, véu por card). ui-lab antes do release.
- **Orçamento de brilho das cenas WebGL**, em qualquer paleta: luminância de área (box 48 px)
  <= 0,22 e média do quadro <= 0,14. A capa decide matiz e croma, não o brilho (Tinta, Riso).
- **Herói do Now Playing** (`src/lib/heroInk.ts`): escala `--np-fg-*` + zona de leitura
  `.np__reading::before` (véu `--np-veil`). Mede contra `GL_WORST_AREA_Y` 0,22 = o teto acima:
  subir o teto de uma cena exige refazer o véu. Duplas que precisam ficar iguais: 18 px / 0,78
  (`RAIL_FADE_*` do `NowPlaying.tsx` e a máscara do `.np__lyrics-viewport`); `LYRICS_TINT`
  (`lib/lyricsInk.ts`) e `--lyrics-smoke-rgb`.
- Texto solto sobre o fundo animado é defeito: assenta em vidro (`.card-grid`, `.pl-grid`,
  carregando) ou tem zona de leitura (`.lib-onbg`, por degradê).
- **Nada de `filter` em pseudo-elemento por card**: uma camada de composição por card e quadrado
  preto no canto da Início no WebKitGTK 2.52.
- **A vista usa `overflow-y: scroll`**: o WebKitGTK 2.52 aceita `scrollbar-gutter: stable` no
  `CSS.supports` e não reserva a faixa (a Biblioteca pulava 11 px entre abas).
- Menu de contexto divide a posição pelo zoom do `<html>` (`rootZoom`/`placeMenu` em
  `TrackContextMenu.tsx`); overlay novo posicionado por clique faz o mesmo.
- Camadas do shell só pela escala `--z-*` do `:root`; movimento reduzido só no bloco ÚNICO do fim do
  CSS; `src/styles/system.test.ts` trava curva em toda transição, ordem dos `--z-*` e escala de raio.
- Shader: nada de hash de seno alimentado com `gl_FragCoord` (vira listra na GPU da cmr-auto).

## TweaksPanel e o hub de customizacao

O painel **Tweaks** (sidebar bottom-left, atalho via evento
`toggle-tweaks`) e a referencia canonica pra customizacoes visuais e
de comportamento do usuario. Antes de criar UI nova ou arquivo YAML
de config pra um knob, avaliar se cabe no Tweaks.

A infra ja resolve:
- Persistencia em localStorage (`kv-tweaks`)
- Reatividade Solid (signals em `src/store/tweaks.ts`)
- Portal overlay + estilos prontos (.tweaks, .segmented, etc)
- Aplicacao no `<html>` via CSS vars (`--lyrics-bg-alpha`,
  `--bg-ink-rgb`, etc) que os componentes consomem sem listener

Pontos de extensao:
- `src/store/tweaks.ts` — adicionar campo no schema + DEFAULTS +
  applyTweaks set da CSS var
- `src/views/Tweaks.tsx` — usar `<NumberSlider>`, `<Segmented>`,
  `<FontSelect>` existentes, ou `<input type="color">` (ver bgInk)
- `src/styles/extractor-lab.css` — consumir a CSS var no
  componente alvo com fallback

## Themes (YAML) e a precedencia com Tweaks

Temas vivem em `~/.local/share/rustify-player/themes/*.yaml` NA CMR-AUTO
(nao no repo). Schema completo (legado + boost 2026-07: `tones`, `glass`,
`radius`, `shadows`, `motion`, `background.ink`, `effects.halo`) em
`docs/superpowers/specs/2026-07-05-themes-boost-design.md`. Parser:
`yaml_key_to_css_prop` em `src-tauri/src/lib.rs` (2 camadas: aliases +
pass-through de tokens). Validador offline que replica o checker WCAG do
backend: `python3 scripts/themes/validate.py <dir|arquivo>` — zero
reprovacoes e pre-condicao pra deploy.

**Criacao/upgrade de tema = subagente `theme-maker`**
(`.claude/agents/theme-maker.md`): recebe descricao/paleta/imagem, deriva
paleta completa, valida e faz deploy de arquivo NOVO com hot-reload.

**Precedencia do ink do bg** (`--bg-ink[-rgb]`, resolver unico em
`store/tweaks.ts`): usuario (knob tocado, dirty-flag persistida em
`kv-tweaks.__dirty`) > capa do album (`adaptiveInk`, default ON, via
`get_track_color` + `src/lib/adaptiveInk.ts`) > tema (`background.ink`) >
default. `bgInk` e `lyricsGlass` sao regidos por tema: o valor do Tweaks
so vale se dirty; botao "↺ tema" limpa. Ao aplicar tema, `applyTheme`
dispara `rustify:theme-applied` e o store re-asserta os overrides.

**Derivacao da cor da capa (v3, desde v0.2.39)**: `deriveInk`/`deriveAccent`
em `src/lib/inkDerive.ts` (a fiação fica em `src/lib/adaptiveInk.ts`) sao
contrast-driven — ink com alvo >= 4:1 contra o canvas do tema (a v2 ancorava
na "profundidade do tema" e produzia ink invisivel, ja que todos os temas
declaram `background.ink` = canvas); o accent, desde 31/10, em OKLCH com alvo
5,2:1 (ver "Leva Impeccable de 31/10").
Extracao no Rust (`cover.rs dominant_color`) = eleicao de familia de hue
wrap-aware + nucleo saturado; enrichment `dominant_color_v3` (versoes
antigas ignoradas, recalcula lazy no 1o play).

**Transicao suave de cor (v0.2.58 — regra dura)**: as vars de cor
(`--bg-ink`, familia `--primary`/`--blue-*`) SALTAM pro alvo; NUNCA
declarar `transition` de custom property no `:root`. A v0.2.41 fazia
isso (crossfade nativo via props registradas) e foi REVERTIDA em
2026-07-17: animar custom property herdada no root forca restyle da
arvore inteira POR FRAME no WebKitGTK — medido no app real: 60fps ->
29fps durante os 480ms, stall de 382ms ("mudanca de cores cai fps").
A suavidade e LOCAL: SpectrumCanvas e EqCanvas fazem lerp exponencial
por frame (`src/lib/rgbLerp.ts`, tau 350ms; ciclo da paleta anuncia tau
longo via `--bg-ink-morph`); consumidores DOM usam transition nas
propriedades CONCRETAS (background/color/border), que disparam quando o
valor da var muda, sem custo global. O registro CSS.registerProperty
(`animatedColorProps.ts`) permanece so pelo initialValue. Tambem nao
reintroduzir animacao via setTimeout no store (stepper antigo banido).

**Enforcement de visibilidade do ink (v0.2.40)**: duas camadas com a MESMA
matematica WCAG. Backend: `load_theme` corrige `--bg-ink` < 3:1 vs canvas
na saida (`ensure_bg_ink_contrast`, lib.rs) — nenhum tema entrega ink
invisivel. Frontend: `resolveInk` (tweaks.ts) aplica piso 3:1 via
`ensureInkContrast` (`src/lib/color.ts`, modulo unico de conversores —
CMR-112 item 1) cobrindo knob manual e default. O knob mantem o valor
escolhido; o APLICADO e o corrigido.

**Accent adaptativo** (`adaptiveAccent`, default ON): `--primary`,
`--on-primary` e `--blue-fg/bg/ring` (`ACCENT_VARS` em `store/tweaks.ts`)
seguem o hue da capa (chips, halos, botoes); desde 31/10 a família
`--primary-container/fixed-dim`/`--on-primary-container` fica com o tema.
Capa acromatica (croma OKLCH < 0,02) => accent do tema permanece. Restaurar o tema exige os valores
originais: `applyTheme` (tauri.ts) guarda snapshot acessivel via
`themeVar(name)`; `removeProperty` cairia nos defaults do :root, nao no
tema. Checker `load_theme` valida os pares `on-primary/primary` e
`on-primary/container` (buraco historico: Uvinha shipava 1.46:1);
`validate.py` replica como erro e emite avisos semanticos de curadoria
(colapso sig-ok/warn/err, fg-2==fg-3) que NAO gateiam — temas
monocromaticos legitimos os disparariam.

**Bg persistente: shapes x renderers (18x5, desde v0.2.39)**: campo
escalar (`src/shapes.ts`, 18 shapes) x estrategia de pintura
(`src/renderers.ts`, 5: mesh/columns/weave/dots/contour; mesh = default =
visual antigo). Dispatch no `SpectrumCanvas` (`useShape()`/`useRenderer()`,
persistidos em localStorage), seletores empilhados no NowPlaying e teclas
`[`/`]` (shape) `,`/`.` (renderer). Spec: `docs/design-refs/
design_handoff_persistent_background/` (HTML = fonte da verdade dos
numeros).

**Motor WebGL do bg (9 cenas, WebGL2 puro desde a branch
`feat/gl-webgl2-engine`)**: o fundo tem DOIS motores e o
Tweaks (secao "Fundo", `bgEngine`) escolhe qual monta — nunca os dois
juntos, entao segue existindo UM rAF e UM contexto GL. `2d` = o
SpectrumCanvas de sempre (18 shapes x 5 renderers, intocado); `webgl` =
`src/gl/engine.ts` (sem three) com as cenas de `src/gl/scenes/<chave>.ts`
(`bgScene`): Poeira, Relevo, Orbitas, Nebula, Tinta (`paint`), Riso, Lorem,
Mandala (v0.2.95, 18/10) e Lava (v0.2.108, 20/12).
Contrato de cena em `src/gl/scene.ts`; cena nova entra em DOIS registros,
`gl/meta.ts` (SCENE_META: rotulo e dica do Tweaks) e `gl/registry.ts`
(nao compila se faltar um). Custo por cena no WebKitGTK real:
`scripts/gl-bench` (README la; a 1857x1048 em 11/10: Relevo 1,1 ms,
Riso 2,9 ms, Nebula reduzida 4,4 ms, Tinta 8,4 ms).

- Tinta e Riso (11/10) nasceram como esboco no Fizzle (live coding de
  visuais no navegador): `docs/design-refs/fundo-fizzle/` tem os esbocos,
  o que foi reprovado e `fizzle_link.py` (gera o link; NUNCA redigitar o
  link a mao, a copia corrompe). Esboco = desenho inteiro dentro do
  `glsl(...)`, sem efeitos prontos do Fizzle, para o porte ser direto. No
  porte, a reacao ao som vira RELATIVA (`swell`/`pulse`/`midLift`/
  `highLift`) e as cores vem da paleta do app. Gosto do CEO: nada de
  textura fina repetida (moire = "hipnotico", reticula = "tripofobia"),
  nada generico (fitas).
- Lorem e Mandala (0.2.95, 18/10, pedido do CEO a partir da gravacao do fundo
  do Claude Desktop): Lorem = grade de glifos de uma escrita INVENTADA
  (alfabeto asemico rasterizado na CPU em `gl/glyphAtlas.ts`, sem fonte nem
  Canvas 2D, textura R8), paragrafos com indentacao e margem irregular, duas
  tintas por celula (ink/ink2), nevoa lenta decidindo onde o texto aparece e
  uma ONDA circular por kick (o "clique" do video), de ponto sorteado, que
  acende a frente e redigita os glifos ao passar (estado na CPU,
  `stepLoremWaves`, 8 ondas, rastro = MAXIMO entre ondas, nunca soma: somar
  saturava a tela). Hash de seno sai enviesado no WebKitGTK com entradas
  inteiras pequenas (faisca em 8-15% das celulas em vez de 2,5%): decisoes
  por celula usam hash sem seno, o ruido da nevoa (suave) fica no de seno
  (1,3 ms mais barato). Mandala = log-polar (zoom = translacao, sem fim) +
  dobra em 6 setores + IFS caleidoscopico de 4 iteracoes com armadilha de
  orbita nos eixos (anel/raio), so linha + brilho em ink2/ink; raios e
  nivel fino apagam longe do centro (senao viram reticula). Zoom integrado
  na CPU com velocidade do grave; kick = impulso angular amortecido. Custo
  no gl-bench (1857x1048, 18/10): Lorem 5,9 ms, Mandala 2,2 ms. O bench
  ganhou `settle=<s>` (desenha s segundos antes da foto) para cena com
  estado proprio aparecer com ondas/giro desenvolvidos.
- Tinta (0.2.85): as 6 camadas tem BRILHO FIXO (degraus de L do OKLab,
  `gl/paintPalette.ts`) e a capa decide so o tom — capa clara de um tom so
  (verde-limao) pintava 93% do fundo com luminancia 0,6-0,8; agora a media
  fica em ~0,11. Desde 08/12 a camada mais clara tem teto L 0,55
  (`PAINT_L` = 0,15..0,55): a Tinta cabe no orçamento de brilho das cenas
  (área <= 0,22, média <= 0,14; medido 0,52 -> 0,22 no quadro). A Riso segue
  a mesma doutrina (brilho fixo, ver abaixo). Escuras no tom de ink, claras no de ink2 (ou giradas 20°
  para o creme quando ink2 = ink). Zonas por camada: escuro se espalha com
  o grave, meio sobe com os medios, claro cresce/brilha com os agudos; o
  kick incha tudo, ~40% de uma camada no beat depth padrao.
- Zonas da Tinta (0.2.86) usam o desvio COM SINAL de cada banda
  (`lowRel`/`midRel`/`highRel` em `gl/signal.ts`, -1..1, com o ganho do
  Tweaks): vaivem, a zona expande acima da media e encolhe abaixo. Na
  0.2.85 so a parte positiva movia e as zonas ficavam paradas 73-99% do
  tempo. Amplitude = joelho tanh (`ZONE_SENS` 4, teto `ZONE_CAP` 0,8
  camada), metas travadas no replay do sinal real com os ajustes do CEO
  de 11/10 (Bass 0,30 / Mid 0,10 / Treble 0,60 / suavizacao 1,0) e com
  os padrao (`paintRiso.test.ts`). Mid 0,10 limita a zona do meio.
- **Pele da Riso (refeita em 08/12; pedido de 31/10: "não fundir direto de volta")**:
  tocando, o grave infla as manchas e recolava o pedaço recém-solto. A pele de 31/10
  cortava o campo do par e riscava costura (vale em V = corte reto dentro da mancha, print
  do CEO); saiu. Agora mora na DINÂMICA (`scenes/risoSkin.ts`): a CPU acha os pedaços (grade
  64 colunas, ~20 Hz) e a mancha que se soltou ganha um teto de escala que nasce no tamanho
  do quadro, desce em 2 s, segura até 6 s e solta até 12 s (tempo real) sem reinflar com o
  grave. Shader = soma pura de metaballs, sem `uSkin` nem costura. Metas no replay
  `fft-real-2609` (`risoSkin.test.ts`): refusões em até 2 s tocando 0; blob único tocando
  58,3 %; parado igual à cena sem pele. Brilho fixo: mancha L 0,47, miolo L 0,59 (OKLab,
  `RISO_L_*` em `riso.ts`); grão por hash sem seno. Custo na cmr-auto (gl-bench, 20/12, máquina
  livre, app fechado): 2,2-2,3 ms a 1857x1048, 3,3-3,6 ms em `ambient=1`, 0,5 ms a 411x891.
  Câmera 2% mais longe (`RISO_ZOOM`).
  **Proporção em tela em pé (18/12, 0.2.106)**: a unidade da cena é o lado MENOR da tela
  (`risoExtentX/Y`; no shader, `ext`), e em pé a composição é a de paisagem transposta. Antes
  tudo era medido pela altura: no S24 (411x891) a maior mancha tinha 117 % da largura e a
  tinta cobria 94 % da tela (uma mancha só); agora 43 %, contra 53 % no desktop, que não mudou
  (imagem idêntica pixel a pixel no gl-bench a 1857x1048). Conferir em pé:
  `gl-bench ... --query 'w=411&h=891&scenes=riso&shots'`. As outras cenas não foram mexidas;
  Tinta e Mandala também medem pela altura e ficam mais "de perto" no celular.
- **Lava (publicada na 0.2.108 em 20/12/2026, `.deb` e APK; pedido do CEO a partir de um
  vídeo de lava lamp)**: cena NOVA ao lado da Riso, que não mudou ("depois de testar e aprovar
  a gente substitui ou não": trocar é decisão dele, no app; veredito sobre ritmo, forma e cera
  fosca ainda não dado). Cera em tela inteira sobre preto, duas camadas que encostam sem
  fundir, ciclo haste > pescoço > cabeça solta como função fechada do relógio da cena
  (`scenes/lavaModel.ts`, CPU, com regulador de cobertura por coluna). Dois passes
  (`scenes/lava.ts`): campo das elipses num buffer a 1/4 (RGBA16F, reserva RGBA8), refeito a
  cada 2 quadros (`FIELD_EVERY`), e pele em resolução cheia. Cor = rampa de calor em OKLCH
  com claridade fixa (brasa L 0,21 a âmbar L 0,575 desde a 0.2.111, 27/12/2026; antes a brasa era
  L 0,33 e o CEO achou a cera chapada no app: a razão claro/escuro da cera foi de 4:1 a 8:1 com
  sombra mais funda, reflexo suave na borda de baixo (`PX_GLINT_*`) e teto de croma que desce com
  a claridade (`DARK_C_KNEE`; tom escuro saturado sai da gama e salta no morph); pior caso de
  área 0,213 em 42 instantes x 4 capas; a capa dá matiz e croma). Som: grave vira
  calor (envelope de 1,5 s), que acelera a cera até +50 % e a incha 4 %; médio aquece o
  miolo; kick = onda de calor que sobe da base; agudo não mexe. Medido na VM: brilho de área
  0,209 no pior caso (kick, capas limão e azul), média <= 0,06, cera 35-45 % da tela;
  `ambientDirect` ligado (paridade 55,5 dB). Três armadilhas pagas, com teste:
  (1) **a VM engana nesta cena, e a placa ocupada também**: no llvmpipe pesa a pele e a Lava
  final sai a 3,0x a Riso; na GPU da cmr-auto pesa o campo (desenho em framebuffer próprio,
  por isso o campo a 30 Hz) e, com a máquina livre, sai a 1,8x. A decomposição do protótipo
  (~6 ms por desenho em framebuffer, do tamanho que for) foi tirada com vídeo tocando na
  máquina e está inflada (a Riso deu 3,2-4,3 ms naquela rodada, 2,2-2,3 livre): não usar o
  absoluto, e ela não foi refeita com a máquina livre;
  (2) **cena que se configura pela proporção precisa de tolerância**: o buffer do ambient é
  arredondado para cima (465x262) e muda a proporção em 0,16 %; por igualdade o modelo
  reiniciava e a cera saltava ao sair do Now Playing (`fitLava`, `LAVA_ASPECT_TOL`);
  (3) **cor que gira "para um lado" do círculo de matiz, ou segunda cor que entra por
  limiar, salta no morph da capa** (ciclo da paleta): giro e peso contínuos, teste de
  continuidade em `lava.test.ts`.
  **Custo da cena final na cmr-auto (gl-bench, 20/12, 3 rodadas, app fechado, sem vídeo, carga
  0,4-1,2, CPU a 73-80 °C antes e 86-93 °C depois de cada rodada)**: 1857x1048 em tela cheia
  4,0-4,1 ms (Tinta 7,0-7,1; Riso 2,2-2,3), ou 0,57x a Tinta (alvo <= 0,8x); `ambient=1`
  1,2 ms (Tinta 1,3; Riso 3,3-3,6), ou 0,88-0,97x a Tinta (alvo <= 1,0x); 411x891 0,9 ms
  (Tinta 1,5-1,6; Riso 0,5). Os dois alvos fecharam. NÃO medido: fps no app aberto
  (Tweaks > Medir cenas, o critério de aceite; só com a cena instalada) e o S24 (o 411x891
  acima é a placa da cmr-auto). Antes de medir lá, conferir se há vídeo tocando (Stremio,
  navegador): GPU ocupada não aparece no `loadavg` (o protótipo, medido com vídeo tocando, deu
  13,7 ms). Histórico, variantes descartadas e pendências:
  `docs/contexto/20122026-cena-lava.md`.
  **Bolhas só nas bordas (0.2.113, 30/12/2026; pedido do CEO)**: toda bolha nasce e morre na
  borda de cima ou na de baixo, nunca no meio. Cabeça solta, corpo solto e gotinhas atravessam
  até passar da borda oposta e achatam contra ela (`sink`); broto e corpo solto nascem abaixo
  da borda. A pele do shader desloca a imagem até 5 % do lado menor, então nascer e morrer
  acontecem ALÉM dessa faixa: `LAVA_WARP` (`lavaModel.ts`) é a fonte única, o shader lê dela
  e as margens (`EDGE_SINK`, `DROP_OUT`, `RECEDE_Y`, `LOOSE_BIRTH_Y`) derivam dela; mexer na
  amplitude da pele sem isso reabre o defeito. Velocidade de cruzeiro igual à de antes,
  acelerando só quando a travessia não cabe no ciclo (`crossingSpeed`, `CYCLE_FILL`): deitada
  não muda, em pé a cabeça vai a 0,10-0,14 e o corpo solto a 0,047-0,088 lado menor por
  segundo (até 2x). Teste (`lavaModel.test.ts`, "nascer e morrer só nas bordas"): componentes
  conexos de cera por camada, seguidos entre quadros, na borda nominal e nas duas deslocadas
  pela pele. Custa ~33 s do vitest; sob carga da VM pode estourar o teto de 120 s.
  **Variantes de visual, temporárias (0.2.113)**: Tweaks > Fundo > Visual, só com a cena Lava
  (`lavaLook`: `original` padrão, `glass` Vidro, `contour` Contorno, `matte` Fosca; lista em
  `LAVA_LOOKS`, `gl/meta.ts`). Mesma geometria, um programa de pele por variante
  (`lavaLookColors`, `lookSkin` em `lava.ts`); a Original segue no shader de antes. Pedido do
  CEO ("parece coisa de console anos 2000"): a que ele escolher vira a pele única e as outras
  SAEM do código, com o seletor. O celular não escreve `lavaLook` e fica na Original. Brilho
  no pior caso dentro do orçamento (área: Vidro 0,142, Contorno 0,052, Fosca 0,198); custo só
  medido na VM (as três abaixo da Original), não na cmr-auto. gl-bench: `lava=<visual>|all`.
- `src/gl/meta.ts` NAO importa codigo de GL (nomes das cenas +
  `glStatus`); e o que store e Tweaks consomem. O componente pesado
  (`components/GlBackground.tsx`) entra por `lazy()` no App e quem roda
  2D nao paga nada no boot. Nao importar `gl/registry.ts` nem
  `gl/scenes/*` a partir do store/painel: arrastaria as cenas pro bundle
  de boot.
- Sinal em `src/gl/signal.ts` (puro, testado): mesma cadeia do 2D (gains
  por banda, smoothing, bgSpeed no relogio virtual, beat-sync speed x
  pulse), com UMA diferenca deliberada — as cenas consomem as TRES
  bandas separadas, nao a soma ponderada. No modo pulse NAO roda o PLL;
  `beat` e o envelope de kick expandido nos dois modos.
- **Knobs iguais em todas as cenas (30/10, `gl/react.ts`)**: grave, médio e agudo (swell /
  midLift / highLift / *Rel) passam por `drive`/`driveSigned`, a MESMA curva das zonas da
  Tinta (tanh 5, calibrada no olho do CEO em 11/10), em Lorem, Mandala, Riso, Poeira e
  Órbitas. Antes cada cena usava o sinal cru e, com os ajustes do CEO, a Lorem ficava parada
  (brilho em 10% nos momentos fortes; agora 48%, Tinta 62%). Relevo (joelho próprio) e Nébula
  (cadeia absoluta) ficaram de fora. Cena nova: reação de banda passa por `drive`.
- **Batida: detectar no `onset`, força no `pulse` (30/10)**: `pulse` já vem multiplicado
  pelo beat depth; contar kick nele com limiar fixo fazia do depth um interruptor (limiar 0,5
  na Lorem/Riso/Mandala: depth <= 0,5 = zero ondas; 0,55 = 15,8/min). `sig.onset` é o mesmo
  transiente sem o depth (zero com depth 0 ou beat off): limiar de detecção usa `onset`,
  amplitude usa `pulse`. Travado em `gl/sceneReaction.test.ts` (replay real).
- Paleta em `src/gl/palette.ts` (puro, testado): ink/ink2/soft saem de
  `--bg-ink-rgb` / `--primary` / `--fg-5`, entao tema, capa
  (adaptiveInk/Accent) e knob mandam no WebGL igual mandam no 2D. O
  canvas NAO vem do tema: e preto puro fixo (`GL_CANVAS`, decisao do CEO
  20/09, paridade com o 2D — a Nebula mistura o canvas no shader inteiro
  e o cinza do tema virava veu na cena). Morph de cor por lerp local
  (`rgbLerp`) — a proibicao de animar custom property no `:root`
  continua valendo. Desde 27/10 o host GL segue `--bg-ink-morph` como o
  2D (`inkMorphTau` em `gl/host.ts`): troca de faixa em ~1 s, ciclo da
  paleta (`bgInkCycle`) migra em ~10 s; antes o WebGL ignorava a var e o
  ciclo saltava em 350 ms.
- Movimento (overdrive Impeccable, 27/10): trocar de cena DISSOLVE em
  1,4 s (retrato da cena que sai, redesenhado com dt 0, some por cima da
  nova avançando 6% para a câmera; `gl/engine.ts`, `setScene(key, true)`)
  e o motor ao ligar nasce do preto em 1,8 s. A cena nova roda por baixo
  desde o 1º quadro; troca em rajada não recaptura; calma ou Speed = 0 =
  só dissolve. A medição de cenas troca seco (`transitions` do host), e o
  `scripts/gl-bench` mede o custo do véu com `xfade`. Poeira e Órbitas
  reagem RELATIVO à faixa (swell/midLift/highLift/pulse + `level` pouco)
  com o kick como EVENTO (`gl/kick.ts`: gatilho com histerese e no máximo
  ~2,9/s, `surge`, memória do pulso no relógio virtual): na Poeira uma
  frente de luz corre para o fundo, na Órbitas uma onda desce o túnel. A
  Órbitas passou a andar no relógio virtual (antes o túnel ignorava o
  Speed). Médias de brilho travadas no replay real (`scenes.test.ts`).
- **Modo ambient na GPU (B6, 28/10)**: fora do Now Playing o fundo
  WebGL sai desfocado (gaussiana de 8 px num buffer a 1/4, saturação
  0,9, ganho 0,8 misturando com o `--bg-canvas`, como a opacity antiga
  deixava o body aparecer) pelo proprio motor (`gl/ambient.ts`,
  passes no fim de `gl/engine.ts`); o modo chega por prop do App ao
  GlBackground. O `filter`/`opacity` do `.app-bg[data-mode="ambient"]`
  vale SO para o 2D (`:not([data-engine="webgl"])`, marca posta pelo
  GlBackground): o filter CSS de tela cheia sobre o canvas animado
  derrubava a Home a 46,9 fps (69 % > 20 ms). Nao reintroduzir filter,
  opacity < 1 nem backdrop-filter de tela cheia sobre o canvas do WebGL.
  Troca focused/ambient = 420 ms no --ease-out integrada por dt; versao
  calma = so dissolve, e segue o reduzir animacao do SISTEMA (`reduced`
  no host), nao o `bgCalm` dos knobs. No VM, medir com `gl-bench ... &sync`
  (sem ele o llvmpipe rasteriza 1 quadro por lote e o focused sai barato
  demais). Na GPU da cmr-auto, desenhar a cena em tela cheia num buffer
  e reduzir custava +4 a +9 ms (Tinta 10,4 -> 18,4 ms): no ambient
  PARADO a cena com `SceneDef.ambientDirect` (campo suave; so a Tinta)
  desenha direto a 1/4 (5,6 ms) e a de `maxRows` (Nebula) e desfocada a
  partir do proprio buffer (9,5 ms). Linha e ponto NAO entram no direto
  (a 1/4 o brilho sobe 2-4x). Lorem segue no caminho cheio (16,4-17 ms
  no bench sem sync, o risco do aceite no ambient).
- **O desfoque do fundo é knob (0.2.113, 30/12/2026)**: Tweaks > Fundo >
  Desfoque (`bgBlur`, 0 a 16 px, padrão 8 = `AMBIENT_BLUR_PX`). Vale nos
  dois motores e só fora do Tocando agora; saturação 0,9 e ganho 0,8 não
  mudam, nem o vidro da interface. WebGL: `GlEngine.setAmbientBlur` (o
  host lê `opts.blur` a cada quadro). O kernel tem piso de 4 px
  (`AMBIENT_BLUR_FLOOR_PX`): abaixo dele o motor mistura a cena nítida
  com a desfocada (`planAmbientBlur`, `mix` = px/4; de 1 a 3 px é
  mistura, não desfoque menor) e por isso desliga os atalhos do ambient
  parado (`ambientDirect`, `maxRows`): Tinta, Nébula e Lava voltam a
  desenhar em tela cheia, mais caro (não medido na cmr-auto), e o painel
  avisa nessas três (`SCENE_AMBIENT_SHORTCUT` em `gl/meta.ts`, conferida
  contra o registro em `meta.test.ts`: cena nova com atalho entra na
  lista). Acima de ~12 px o par H+V roda duas vezes (`ambientRounds`:
  cada rodada cobre até σ 3,2 texels do buffer a 1/4; o corte do kernel
  entrega até 4 % menos que o pedido perto desse teto). 2D:
  `filter: blur(var(--bg-blur, 8px))`, com a var gravada INLINE no
  `.app-bg` (`App.tsx`), nunca no `:root` (`system.test.ts` trava).
  Conferido no ui-lab da VM em 0, 3, 8 e 16 px nos dois motores; fps no
  app com o knob fora de 8 não medido.
- Falha de contexto WebGL nao deixa tela preta: `glStatus.ok === false` e
  o App reassume o 2D sozinho; o motivo aparece no painel. Religar o
  motor chama `resetGlStatus()`.
- DPR fixo em 1 e o fps medido no app aparece no Tweaks — é o gate da
  feature, não enfeite. **Resolução real (medida pela ponte em 26/09):
  o CEO usa monitor externo 1920x1080 (zoom do Tweaks 1,1, lido do
  localStorage dele em 08/12; janela 1866x1048) e o canvas do fundo
  mede 1857x1048 (~1,95 MP), quase o DOBRO dos
  1366x768 da tela do notebook** que as medições antigas supunham. Medir
  sempre na resolução real. A CPU da cmr-auto roda a 97-98 °C sob uso
  (throttling possível): separar custo de cena de engasgo térmico.
  Critério do CEO (26/09): 60 fps MEDIDOS NO APP, média >= 58 e no
  máximo 2% dos quadros acima de 20 ms — média sozinha esconde o
  engasgo (Relevo: 57,6 fps de média e 23% acima de 20 ms). Custos
  medidos no WebKitGTK 2.52.6 da cmr-auto: a **Nébula original custa
  23-24 ms por quadro a 1366x768 e 46-48 ms a 1857x1048**; com buffer de
  256 linhas custa 3,6-7 ms mas foi REPROVADA pelo CEO (esticada 4x na
  tela real fica borrada, "péssimo"). Ruído de textura em resolução
  cheia com 3/5 oitavas custa ~7 ms a 1857x1048 (bench em
  `docs/design-refs/fundo-lab-v2/nebula-bench.html`, comparação visual
  ainda não feita). O custo está no algoritmo e na resolução, não na lib. Lab v2 (seis cenas
  candidatas em WebGL2 puro, sem three) e método de medição em
  `docs/design-refs/fundo-lab-v2/`: `wk_bench.py` roda o lab num
  `Gtk.OffscreenWindow` com `GDK_BACKEND=x11 DISPLAY=:0
  XAUTHORITY=/run/user/1000/.mutter-Xwaylandauth.*` (o backend Wayland
  aborta sem contexto GL; nada aparece na tela do usuário). Medir com a
  máquina ociosa: com o app aberto + Chrome os tempos dobram (a ordem
  entre as cenas se mantém).
- **Regra dura: nunca multiplicar o relógio por um sinal que oscila**
  (`uTime * (a + b*uMid)`). A velocidade aparente vira
  `speed + t·d(speed)/dt` e cresce com o tempo de sessão — era o
  defeito da Poeira (CMR-267: 4 u/s projetados, 279 u/s aos 5 min).
  Sinal muda VELOCIDADE; a posição é integrada na CPU (`x += dt*v`) e
  entra como uniform, como a Órbitas faz com `zoff`.
- **Reação do Relevo ao áudio (26/09)**: todas as variantes menos a
  `original` (referência intacta, hash travado) reagem a campos
  RELATIVOS à média da própria faixa (`swell`/`pulse`/`midLift`/`level`
  em `gl/signal.ts`, princípio do MilkDrop), UMA função por banda (grave
  = ondulação, kick = pulso, médios = onda de no máximo ±2,5), com teto
  de 1,5x por joelho tanh (`gl/reliefReaction.ts`; uAmp/uWave calculados
  na CPU por quadro). Motivo: o FFT é medido no monitor do sink, depois
  de norm_gain/limiter/volume, e música de grave forte deixava o raw.low
  sempre acima de ~0,43 — a cadeia absoluta ficava presa no teto. O
  ganho do Tweaks multiplica o LIFT, nunca o raw (normalização relativa
  cancelaria o ganho aplicado no raw). Metas travadas por faixa no replay
  do sinal real gravado no app (`src/gl/__fixtures__/fft-real-2609.json`,
  `gl/reliefReaction.test.ts`); o gl-bench tem `replay=fft-real-2609`.
- O WebKitGTK mascara o renderer ("Apple GPU", mesmo na Intel): o nome
  da GPU no Tweaks não identifica hardware nem render por software, e
  não há timer de GPU (`WebGLTimerQueries` desligado). O fps medido é o
  único sinal confiável.

So escalar pra YAML / Tauri command novo quando o knob precisar
de preset salvavel, share entre instalacoes, ou hot-reload por
processo externo. Caso contrario o Tweaks resolve.

### Volume (preferencia, nao sessao)

Volume persiste em localStorage `kv-volume` (NAO no state.json, que expira
em 6h). Fonte unica de mudanca: `changeVolume()` em `src/store/player.ts`
(store + persistencia + IPC); boot restaura via `applyPersistedVolume()`
em main.tsx. Handlers de UI nunca chamam o IPC `setVolume` direto.

### Loudness normalization (excecao ao padrao CSS-var)

A normalizacao de loudness e um knob do Tweaks que NAO segue o padrao
CSS-var (applyTweaks e DOM-only). Aplica via IPC pro backend.

- Schema (`src/store/tweaks.ts`): `loudnessNorm` (bool on/off) e
  `loudnessTarget` (LUFS, default -14, range -20..-6 na UI).
- Aplicacao: `createEffect` dedicado (separado do applyTweaks) com
  debounce ~100ms, chama `normSetEnabled`/`normSetTarget` (`src/tauri.ts`).
  No boot, `applyLoudnessState()` em `main.tsx` empurra o estado salvo com
  retry, cobrindo o gap de init do engine.

Cadeia DSP (`crates/audio-engine/src/output/dsp.rs`):
`EQ -> norm_gain (volume) -> Limiter -> Bass`. O `norm_gain` normaliza
cada track pro target LUFS (medido no index, per-track). `NORM_TARGET_LUFS`
deixou de ser const e virou runtime em `NormState` (`lib.rs`): commands
`norm_set_target` (re-aplica na track tocando, lendo `lufs_integrated` do
snapshot) e `norm_get_target`; a `event_loop` per-track le o target dinamico.

Indicador na tela Signal (StatTile "Normalize" + node `norm_gain` da chain)
le do tweaks store — fonte unica. A Signal NAO mantem estado IPC proprio
de norm (foi removido; ficava stale ao mexer no Tweaks).

## Subagente music-curator

Curadoria on-demand de sugestoes musicais. Le o perfil de gosto via
behavioral_signals do Qdrant, pesquisa candidatos na web, valida com
MusicBrainz e devolve lista pra aprovacao humana. NAO baixa nada — o
download e disparado pela sessao principal apos voce aprovar.

Definicao: `.claude/agents/music-curator.md`.

### Como invocar

Pede direto: "sugere musicas novas pra baixar" — a sessao principal
delega ao subagente. Variantes que funcionam: "descobre <genero> pra
expandir minha biblioteca", "deep cuts do <artista que ja tenho>",
"sugere algo novo pro meu gosto".

### Fluxo (reescrito 2026-06 — motor deterministico + curadoria)

A descoberta tem duas camadas e DOIS eixos. O motor faz o trabalho onde o LLM
erra (jq corrompe u64, WebSearch nao tem grafo de similaridade); o subagente cura.

**Eixo ARTISTA** (`scripts/curator/discover.py`): deriva o perfil do Qdrant
(play_events), seleciona artistas-seed, resolve MBID (MusicBrainz, com cache),
busca **similar-artists no ListenBrainz** (collaborative filtering), agrega
cross-seed normalizado, filtra a biblioteca. Pool de ARTISTAS com `agg_score`,
`overlap`, `per_seed`, `library_tracks` (0=novo / 1-5=parcial pra modo album),
`signal_quality`. Usado pra modo album e expansao lateral.

**Eixo FAIXA** (`scripts/curator/discover_tracks.py`): sobe a descoberta pro
nivel de track. Duas fontes enchem UM pool: (A) **similar-recordings** das
faixas mais tocadas + seeds diversos por MERT (co-listening de faixa); (B)
**cauda** dos artistas do grafo (faixas fora do top, via top-recordings). Cada
faixa e rotulada por TIER (hit/mid/deep) pela **popularidade absoluta**
(`/popularity/recording`, batch) no percentil DO POOL — NAO por discografia do
artista (resolver artista por nome pega homonimo: 'Kanye West' tem obscuros que
o MB nao desempata). Composicao estratificada: `--mode mix` (default, 30/40/30),
`deep`, `hit`. Filtro de biblioteca COLLAB-AWARE (`is_owned`): casa titulo +
artista sobreposto ('family ties' de 'Baby Keem & Kendrick Lamar' bate com o
acervo que tem so 'Baby Keem'). Ver `[[project_listenbrainz_recording_fragmentation]]`.

**Curador** (subagente): roda os DOIS motores, cura (corta megapop, respeita
ecletismo, mantem a estratificacao de tier), sugere **album inteiro** pros
parciais (caso Travis/Astroworld, validando `secondary-types` contra mixtape),
e — passo OBRIGATORIO — roda `discover_tracks.py --check` em TODAS as faixas
finais (inclusive curveball/eixo-artista, que NAO passaram pelo is_owned do pool)
e remove o que ja esta no acervo. Entrega lista markdown com query slskd
pre-formada + a meta dos JSONs como prova de execucao.

Comandos do motor (o Qdrant da cmr-auto escuta SÓ em 127.0.0.1 desde o
hardening 2026-07-17 — o túnel SSH é pré-requisito; idempotente: se a
porta 16333 já responde, o túnel está de pé):
```bash
ssh -f -N -o ExitOnForwardFailure=yes -L 16333:localhost:6333 cmr-auto@100.102.249.9
python3 scripts/curator/discover.py --top-seeds 8 --pool-size 60 --out /tmp/curator-pool.json
python3 scripts/curator/discover_tracks.py --mode mix --pool-size 50 --out /tmp/curator-tracks.json
# verificacao anti-duplicata (stdin JSON):
echo '[{"artist":"Smino","title":"Anita"}]' | python3 scripts/curator/discover_tracks.py --check
# testes das funcoes puras (filtro collab-aware, tier, compose):
python3 scripts/curator/test_discover_tracks.py
```

Last.fm foi deliberadamente descartado (aversao do usuario + redundante com
ListenBrainz). WebSearch e so contexto/justificativa e fallback pra nicho.

### Como baixar o que voce aprovar

O download roda na **cmr-auto** (NAO na VM): o `baixar_soulseek_teste.py` aponta
pra `/home/cmr-auto/Music` (skip de duplicata) e slskd em `localhost:5030`. A
sessao principal dispara via SSH (`ssh cmr-auto@100.102.249.9`).

O script consome um CSV `Música|Artista` (delimiter `|`, com header — ele faz
`next(leitor)`), gera variantes de query por faixa, baixa 1 FLAC valido por
query (filtro FLAC + tamanho min, diversificacao por peer, 3 tentativas, estado
persistido). E **faixa-orientado**: nao baixa pasta de album.

Fluxo (validado 2026-06):
```bash
# 1. faixas avulsas: montar CSV musica|artista (do que o usuario aprovou)
# 2. albuns inteiros: expandir tracklist via MusicBrainz
printf 'Travis Scott|ASTROWORLD\n' | python3 scripts/curator/expand_albums.py >> /tmp/leva.csv
# 3. CSV final = header + faixas + tracklists; copiar pra cmr-auto
scp /tmp/leva.csv cmr-auto@100.102.249.9:/home/cmr-auto/
# 4. testar e rodar NA cmr-auto (uv resolve deps; python3 puro NAO tem slskd_api)
ssh cmr-auto@100.102.249.9 'bash -lc "cd ~ && uv run --with slskd-api --with mutagen \
  baixar_soulseek_teste.py --csv ~/leva.csv --dry-run"'   # valida sem baixar
ssh cmr-auto@100.102.249.9 'bash -lc "cd ~ && nohup uv run --with slskd-api --with mutagen \
  baixar_soulseek_teste.py --csv ~/leva.csv > ~/leva.log 2>&1 &"'
```

Gotchas:
- **Conta Soulseek atual: `cmr-auto-rp`** (desde 2026-08-07; creds SO em
  `~/slskd_dados/slskd.yml` na cmr-auto, chmod 600 — a conta antiga `cmr-auto`
  morreu com a senha no incidente abaixo). O yml tambem ativa share de `/music`
  (cidadania na rede; peers recusam leecher).
- **API/UI do slskd (5030/5031) escuta SÓ em 127.0.0.1 (desde 2026-10-04).**
  Antes o container publicava em 0.0.0.0: da VM, pela tailnet, o login padrão
  `slskd`/`slskd` devolvia token, e com `SLSKD_REMOTE_CONFIGURATION=true`
  quem entrasse lia e reescrevia o `slskd.yml` (senha da conta Soulseek).
  O `ufw` da cmr-auto NÃO protegia: porta publicada pelo Docker passa por fora
  dele (a chain `DOCKER-USER` está vazia). Nenhum consumidor legítimo usa a
  5030 fora do loopback (app = `http://127.0.0.1:5030`, script = `localhost`).
  A 50300 (escuta da rede Soulseek, conexões de peers) continua em 0.0.0.0 —
  fechá-la mata o compartilhamento. Senha padrão mantida de propósito: com
  bind no loopback, o único atacante restante é processo local do mesmo uid,
  que já lê o `slskd.yml` (0600 do próprio usuário). Ao RECRIAR o container
  (atualizar imagem etc.), usar este run, nunca `-p 5030:5030`:
  ```bash
  docker run -d --name slskd --restart unless-stopped --user 1000:1000 \
    -e SLSKD_REMOTE_CONFIGURATION=true \
    -p 127.0.0.1:5030:5030 -p 127.0.0.1:5031:5031 -p 50300:50300 \
    -v /home/cmr-auto/slskd_dados:/app -v /home/cmr-auto/Music:/music \
    slskd/slskd:latest
  ```
  Validar de FORA (da VM): `curl -m5 http://100.102.249.9:5030/` tem de
  falhar. `inspect` do container antigo em `cmr-auto:~/backups/slskd-inspect-20261004.json`.
- **Incidente 2026-07-28: `~/slskd_dados` foi deletado na cmr-auto.** O Docker
  recria o bind mount vazio como root:root e o container entra em crash-loop
  ("/app is not readable and/or writable"). Fix: `sudo chown 1000:1000
  ~/slskd_dados` + restart; a config renasce DEFAULT (sem creds Soulseek, sem
  shares) — reconfigurar o yml e restartar. Backup das creds nao existe fora
  do yml: se sumir de novo, e criar conta nova na rede.
- **Copia canonica do `baixar_soulseek_teste.py` e a da VM**
  (`/home/opc/baixar_soulseek_teste.py`) — a da cmr-auto sumiu no mesmo
  incidente; restaurar com `scp` da VM se faltar.
- **Rodar via `uv run --with slskd-api --with mutagen`** — o python3 puro da
  cmr-auto NAO tem `slskd_api`. `uv` fora de `bash -lc` exige caminho absoluto
  (`~/.local/bin/uv`; o PATH do login shell nao cobre ssh nao-interativo).
- **slskd acumula searches persistidas e passa a devolver 409 Conflict** em
  TODA busca nova quando o historico enche (incidente 2026-07-17: 1270
  acumuladas de runs interrompidas → leva inteira varrida em vazio). ANTES de
  qualquer leva grande, limpar via API: `c.searches.get_all()` +
  `c.searches.delete(id)` (auth user/senha slskd/slskd). Restart do container
  NAO limpa (persiste em disco).
- **A rede Soulseek penaliza burst de searches** (centenas em sequencia →
  respostas zeram mesmo com server Connected/LoggedIn; ate busca manual volta
  vazia). Sintoma: "sem candidatos" em faixas onipresentes (Deep Purple, James
  Brown). Diagnostico: 1 busca manual via API com sleep 12s — 0 responses =
  throttled; esperar (dezenas de min/horas) antes de re-rodar com --retry-all.
  Mitigacao futura: pacing/lotes entre buscas.
- **`pkill -f` via ssh se auto-mata** (o pattern casa com a cmdline do proprio
  shell remoto) — usar o truque do colchete: `pkill -f "[b]aixar_soulseek"`.
- **Log fica vazio** (block-buffering do Python redirecionado). Monitorar pela
  fonte de verdade: `~/slskd_dados/downloads/` (completos) + `incomplete/`.
- **`|` no titulo da faixa quebra o CSV** (ex: TA13OO 'TABOO | TA13OO'). O
  `expand_albums.py` sanitiza (corta no `|`); CSV manual idem.
- Download fuzzy as vezes pega live/remix/extended em vez do estudio — revisar
  pontualmente depois, nao refazer a leva.

### Limitacoes conhecidas

- `liked_at` vive em `track_enrichments` (76+ likes reais desde 07/2026;
  a afirmacao antiga "sempre 0" valia pro campo fossil de rustify_tracks).
  O discover.py ainda nao consome likes; behavioral_signals v3 sim.
- Qualidade da curadoria depende de massa de eventos: com < 30 positives
  qualificadas o subagente sinaliza baixa confianca.
- **Perfil de nicho/BR** (rap BR, funk BR): o grafo do ListenBrainz e esparso
  (score satura ~120 vs ~5000 do mainstream). Nesses casos `signal_quality`
  vem `low` e o curador usa o pool so como recall, re-rankeando via MusicBrainz
  rels/tags + WebSearch curado.
- **Metadata suja** na biblioteca (ex: funk BR com `artist` = URL do ripper,
  `www.ftpdjemilio.com`) e filtrada como seed-lixo no `_is_junk_artist`, mas
  o ideal e limpar na fonte (indexer).
- O motor depende de 2 servicos externos em cadeia (MusicBrainz pra MBID +
  ListenBrainz Labs pro grafo). MusicBrainz tem rate limit 1 req/s (gargalo
  real, ~15-25s por run); ListenBrainz Labs nao publica rate limit (serializado
  com folga). Cache de MBID em `~/.cache/rustify-curator/mbid.json`.
- **`resolve_mbid` (discover.py) desempata homonimo por score do MB** (relevancia
  de busca, nao popularidade) — pode pegar o artista errado ('Kanye West' obscuro).
  Afeta os SEEDS de ambos os motores; os similar-artists do LB trazem mbid
  confiavel. Divida tecnica conhecida, nao critica (a curadoria filtra). O eixo
  FAIXA contorna usando `/popularity/recording` (nao resolve artista pro tier).
- **Eixo FAIXA: tier por popularidade do POOL, nao da discografia.** `deep` =
  faixa obscura entre as candidatas, nao necessariamente deep cut da discografia
  do artista. Fonte A (co-listening) e hit-pesada; a fonte B (cauda) tem cota
  reservada (`SOURCE_B_SHARE`) pra nao ser soterrada.

## Aquisicao Bandcamp + SoundCloud (piloto funk BR, 12/10/2026)

Funk BR quase nao existe no Soulseek (e o que ha vem com artista = URL do ripper).
A fonte legitima e Bandcamp (lossless de origem) + SoundCloud (arquivo original do
produtor). Tudo que entra em `~/Music` e ofertado a rede pelo slskd, que compartilha
`/music` — "gerar conteudo pro Soulseek" = montar o acervo limpo. Relatorio e 121
candidatos verificados com URL: `docs/contexto/12102026-piloto-funk-br.md` + `.json`.

- **Bandcamp**: `bandcamp.com` serve um "Client Challenge" (Fastly) a qualquer HTTP
  client sem impressao TLS de navegador. yt-dlp/bandcamp-dl/campdown so pegam o
  stream MP3 128. O que funciona: `uvx --python 3.12 --from free-bandcamp-downloader
  bcdl-free -d <dir> -f FLAC -c Brazil -z 01000 <url>` (NYP/free em FLAC; pago da
  conta do CEO com `--identity "$(cat ~/.secrets/bandcamp-identity.txt)"` na
  cmr-auto). Gate de e-mail: `-e pedrogr1707@gmail.com` (decisao do CEO, nunca o
  descartavel `auto`); o POST passa, a ferramenta quebra na leitura da caixa
  (`'NoneType'... get_email_list`, esperado), o link chega no Gmail em ~20 s e se
  baixa com `BCFreeDownloader._download_file(url, "FLAC")`.
- **SoundCloud (desde a v0.2.87 é in-app pelo Crate, fase 1; os comandos abaixo
  ficam para leva grande por script)**: o arquivo original (WAV/FLAC do produtor) so sai LOGADO:
  `uvx scdl -l <url> --path <dir> --only-original --original-name --auth-token
  "$(cat ~/.secrets/soundcloud-oauth.txt)"` NA cmr-auto. Sem token toda ferramenta
  entrega stream transcodificado (AAC 160/MP3 128), inutil. Filtrar pela API v2
  (`downloadable`/`has_downloads_left`/`purchase_url`), nao pelo titulo "FREE
  DOWNLOAD": metade e gate Hypeddit/ToneDen. Politica: so lossless de verdade (secao
  "Qualidade real do acervo"); MP3 do produtor nao entra, nem 320.
- **Cookies** (`~/.secrets/*.txt`, 0600, so na cmr-auto): extraidos do Chrome com
  `uvx --with secretstorage yt-dlp --cookies-from-browser chrome+gnomekeyring
  --cookies <jar> --skip-download <url>` (precisa de
  `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus`; o yt-dlp do apt cai
  em BASICTEXT e nao decifra v11). Nunca imprimir o valor (a cmdline do scdl o expoe:
  nao `pgrep -a` enquanto roda).
- **Higienizacao** (obrigatoria antes de entrar em `~/Music`):
  `uv run --with mutagen --with numpy scripts/curator/normalize_release.py --src <pasta> --out
  <staging> --artist --release --year [--label] [--title (single)] [--dry-run]`
  — tags da PAGINA do release (nao do arquivo), WAV->FLAC, artista por faixa
  preservado, titulo sem o artista repetido, capa JPEG <=1500 px embutida +
  cover.jpg, nomes sem `: " * ? < > | \ /`. **So entra lossless de verdade (CEO,
  15/10/2026), medido pelo CONTEUDO**: lossy na pasta de origem (mp3/m4a/aac/ogg/opus,
  nem 320) e erro, sem flag de escape (`--allow-lossy` foi removida); cada WAV/FLAC/AIFF
  passa pelo corte espectral (`quality_audit.py` via `lossless_gate.py`) ANTES de
  converter e a faixa com corte de lossy sai como `RECUSADA (lossy por dentro, corte
  X,X kHz)` (todas recusadas = codigo 3; falha da analise nao bloqueia). Testes:
  `uv run --with numpy python3 scripts/curator/test_normalize_release.py`.
- **Depois de mover pra `~/Music`**: `touch` nos FLAC (race do watcher), conferir
  no Qdrant (total, `embedding_status`), rodar o batch de vibe (subagente Opus,
  formato de `data/enrichments/*.json`, upsert com merge em `track_enrichments`)
  e reescanear o slskd (`c.shares.start_scan()` via `slskd_api`; o PUT direto da
  401). O MERT e alcancado pelo app em `https://extractlab.cormorant-alpha.ts.net:8448`
  (nome fixo em `desktop.rs`): se o no da tailnet mudar de nome, tudo que entrar
  fica `failed` em silencio (aconteceu 18/09 a 12/10; divida: apontar pelo IP).
  **Letra (cogmem BGE-M3) e por IP desde a 0.2.89**: `LYRICS_EMBED_DEFAULT` em
  `desktop.rs` = `http://100.64.242.118:3939` (override `RUSTIFY_LYRICS_EMBED_URL`). Ate a
  0.2.88 o default era o IP da VPS DESLIGADA (`100.123.73.128`) e toda letra nova falhava
  em silencio com timeout de 30 s (`lyrics backfill: embed falhou` no log); o backfill do boot
  refaz as pendentes depois do upgrade. Endpoints da VM sem alarme no app = CMR-296.
  **Texto da letra fora do Crate (13/10)**: o app so consulta o lrclib no fluxo do Crate;
  o que entra pelo watcher (Tidal, Bandcamp, copia manual) nasce sem letra. Dois remedios:
  (1) `tidal_mix_dl.py` busca a letra SINCRONIZADA no lrclib logo apos o download e envia o
  `.lrc` junto do FLAC (`fetch_lrc`/`sidecar_for`; o resumo da fila mostra "n com letra");
  (2) `scripts/curator/sync_lyrics.py --apply` roda NA cmr-auto (copia em `~/sync_lyrics.py`,
  deploy por scp) todo dia 08:30 pelo timer `rustify-lyrics.timer` da VM (ssh), antes da
  regua: sidecar para letra sincronizada, `lyrics_text` para letra sem tempo (mesmo
  contrato do sink do Crate), `lyrics_status` synced/plain/instrumental/none. Medido em
  13/10 sobre 729 faixas sem letra: 61 sincronizadas, 36 sem tempo, 12 instrumentais, 620
  sem nada no lrclib (funk BR e eletronica quase nao existem la). O VETOR continua sendo
  gerado pelo backfill do boot do app.

## Aquisicao Tidal (assinatura do CEO desde 12/10/2026)

A Tidal entra como fonte lossless do que Bandcamp/SoundCloud não têm (54 dos 121
candidatos do piloto estão lá; medido por `scripts/curator/tidal_coverage.py`).
**Faixa da Tidal é faixa normal (decisão do CEO, 17/10/2026, reverte a regra de 12/10)**:
mora em `~/Music/<playlist>/<Artista>/<Álbum>/NN Título.flac`, como qualquer outra, e
entra no share do Soulseek. A marca ` [tidal]` no nome da pasta, que a tirava do share,
acabou: o baixador não a cria mais, as 351 faixas em 309 pastas marcadas foram renomeadas
pelo próprio app em 17/10 (`lib_unmark_tidal`, id migrado com vetores, letra, like/vibe e
plays; auditoria externa 351/351) e o filtro `'\[tidal\]'` saiu do `~/slskd_dados/slskd.yml`
(cópia do arquivo antigo em `slskd.yml.bak-cmr297-20261017`, 0600). A origem fica no
COMMENT do FLAC (`source: tidal <tier>; ...`); não reintroduzir marca no caminho.

- **Login = PKCE, não device code.** O OAuth por device code (`login_oauth`) devolve
  `HIGH` (AAC 320) pra toda faixa sem `HIRES_LOSSLESS` em `media_metadata_tags`
  (python-tidal #404); só o PKCE entrega `LOSSLESS` 16/44,1 e `HI_RES_LOSSLESS`, ambos
  em DASH/FLAC. `scripts/curator/tidal_login_pkce.py` NA cmr-auto, em tmux: imprime a
  URL, abre no Chrome logado (Claude in Chrome), "Sim, continuar", a Tidal redireciona
  pra `tidal.com/android/login/auth?code=...` ("Página não encontrada" é o esperado).
  A ponte redige o `code` das URLs: pegar do histórico do Chrome (copiar
  `~/.config/google-chrome/Default/History` e consultar o SQLite) e entregar por
  `tmux send-keys`, sem imprimir. Sessão em `~/.secrets/tidal-pkce.json` (formato do
  tidalapi, 0600, renova sozinha). `tidal-session.json` (OAuth) serve só pra busca.
  streamrip não serve (403 HTML no token).
- **Download**: `scripts/curator/tidal_mix_dl.py <id de mix ou playlist> [--list]`
  (cópia em `~/.cache/tidal-spike/` na cmr-auto, `uv run --with tidalapi --with mutagen --with numpy`).
  Baixa o mix inteiro: pula o que já está no acervo (título+artista soltos, Qdrant local)
  ou no disco, DASH -> `ffmpeg -c:a copy` (sem recodificar), tags da Tidal (ARTIST por
  faixa, ALBUMARTIST, TRACKNUMBER/TOTAL, DATE, ISRC, COMMENT `source: tidal <tier>; mix
  <id>`), capa 1280 embutida + cover.jpg, 2 s entre faixas (~15-20 s/faixa), relatório
  em `mix_<id>.json`, touch nos novos no fim (race do watcher). Álbum único:
  `tidal_dl_spike.py` + `tidal_ingest.sh` (caminho do spike, via normalize_release).
  Link de mix/álbum vem da aba do Chrome (Compartilhar > Copiar link).
- **Rodar NA VM (preferido desde 12/10; envio automático desde 13/10)**: a mesma
  sessão PKCE copiada para `~/.secrets/tidal-pkce.json` da VM (o refresh NÃO rotaciona
  o token, as duas cópias convivem; testado). Na VM (hostname `extractlab`) o script
  reconhece a máquina e NÃO precisa de flag nem de variável: `uv run --with tidalapi
  --with mutagen --with numpy python3 scripts/curator/tidal_mix_dl.py <link> --playlist <pasta>` baixa no
  staging `~/tidal-out` (~3,5 MB/s), abre o túnel 16333 sozinho se estiver caído, lista por
  SSH os FLAC já na cmr-auto (cobre a janela app-fechado em que o Qdrant ainda
  não conhece a faixa) e ABORTA antes de baixar se a cmr-auto não responder. Cada faixa vai
  por rsync (+ capa) para `cmr-auto:~/Music` assim que fica pronta (até 4 tentativas,
  5/20/60 s; o rsync renomeia no fim, o watcher nunca vê arquivo pela metade), a cópia
  local é apagada depois que chegou, e no fim um `touch` remoto acorda o watcher. O que
  não chegou fica no staging, sai como `NÃO ENVIADAS n` e `rc=2`; rodar de novo com o mesmo
  link reenvia (`JÁ BAIXADA, reenviando`). `TIDAL_PUSH=off`/`--no-push` desligam o envio,
  `TIDAL_PUSH=<host:dir>` troca o destino; `TIDAL_MUSIC_ROOT`/`TIDAL_QDRANT` seguem
  valendo por cima do padrão (lógica em `vm_defaults`, teste em `test_tidal_mix_dl.py`,
  rodar via `uv run --with tidalapi --with mutagen --with numpy`). **Portão de qualidade
  (15/10)**: depois do remux e antes do rename final, o corte espectral (`lossless_gate.py`)
  mede a faixa; lossy por dentro = `RECUSADA (lossy por dentro, corte X,X kHz)`, arquivo
  apagado, nada enviado, entra em `recusadas` do `mix_<id>.json` e no cache
  `~/tidal-out/recusadas.json` (chave = id da faixa; `JÁ RECUSADA` nas próximas rodadas; apagar a
  entrada reavalia). Recusada NÃO é falha (rc 0; `rc=2` segue só para "não enviadas"); o resumo
  da fila mostra "n recusadas (lossy por dentro, corte X kHz)". Exceção (26/10): job em que NADA
  chegou e tudo foi recusado termina `recusada` (`tudo_recusado` na fila; chip vermelho na página e no
  app a partir do .deb seguinte à 0.2.96; o 0.2.96 mostra chip vazio + resumo), porque "na cmr-auto"
  em verde fez o CEO procurar no acervo uma faixa que nunca chegou. A página do CEO (fila de links,
  `scripts/curator/tidal_fila.py`, serviço `rustify-tidal-fila` na VM, Funnel :10000, token em
  `~/.secrets/telemetria-token.txt`) chama ESSE script sem flag: cada link colado lá
  termina em `~/Music` da cmr-auto; estado `parcial` = alguma faixa não chegou, colar o
  link de novo reenvia. Única cópia do script é a do repo (as de `~/tidal-out` foram
  removidas em 13/10). Gotcha pago: `pgrep -f` num laço de
  fila casa com a linha de comando do SERVIDOR tmux (que guarda o argv do primeiro
  `new-session`) e a fila nunca dispara; conferir por pid do python, não por padrão.
- **Vigia dos endpoints da VM com e-mail (26/10, `scripts/ops/vm_health_alert.py`)**: timer de usuário
  `rustify-health.timer` (5 min) sonda as URLs que o APP usa (fila `100.64.242.118:8470`, MERT pelo
  Serve `:8448/health`, letra `:3939/api/health`), reconfirma a falha 5 s depois e manda e-mail pelo
  Resend (chave em `~/.secrets/resend-api-key.txt`, a mesma do extractor-lab; remetente
  `no-reply@aidvlabs.com`; destino `RUSTIFY_ALERT_TO`, padrão o Gmail do CEO) SÓ na transição
  caiu/voltou, com o quadro inteiro e o `systemctl --user restart <unit>` de cada um fora. Estado em
  `~/.local/state/rustify-health/state.json` (sem o token). `--status` imprime, `--teste` envia um
  e-mail com o quadro. Gotchas: o Cloudflare do Resend devolve 403 "error code 1010" sem User-Agent
  próprio; a VM inteira fora não gera e-mail (quem avisaria é ela). Testes:
  `python3 -m unittest scripts/ops/test_vm_health_alert.py` (rodar de `scripts/ops`).
- **Fila: como subir e o que ela expõe (desde 0.2.91, 14/10; serviço systemd desde 26/10)**. A
  fila é o serviço de usuário `rustify-tidal-fila.service` (`~/.config/systemd/user/`, enabled,
  `Restart=on-failure`, log em `~/tidal-out/logs/tidal_fila.log`): `systemctl --user restart
  rustify-tidal-fila` para reiniciar. Até 25/10 ela vivia num tmux `telemetria` e morreu no reboot
  da VM de 22/10 (kernel novo) sem ninguém notar: a aba Tidal do Crate ficou 4 dias em "fila
  indisponível" (CMR-296, endpoint da VM sem alarme). Não subir à mão em paralelo (a porta 8470
  fica presa). O `ExecStart` usa `uv run --with tidalapi --with mutagen --with numpy`: com
  `python3` puro a fila sobe, mas a busca responde 503. Rotas sob `/<token>/api/`: `fila`
  (GET; POST `{url, playlist}` ou `{faixas, titulo, origem, playlist}`, máx. 200 ids),
  `fila/<id>/reenviar` (POST, refaz uma seleção parcial/falha), `busca?q=`, `artista/<id>`,
  `previa?ref=` (link ou `mix:`/`playlist:`/`album:`/`faixa:`/`radio-faixa:`). Cache de 5 min;
  rede da Tidal com timeout 5 s (conexão) / 7 s (leitura) e lock com espera máx. de 7 s (503
  "Tidal ocupada"); Tidal sem resposta = 502, login recusado = 503 "sessão expirada". Instância
  de teste: `--port 8471 --bind 127.0.0.1 --out <dir>` (nunca mexer na 8470 para testar).
  O baixador tem o modo seleção `--ids=1,2 --titulo= --origem=` (COMMENT `selecao <origem>`)
  e o `--no-dedup` (exige `--no-push`; baixa o que já está no acervo, para comparar versão).
  **"Já no acervo" tem DUAS cópias que precisam ficar iguais**: `title_key` em
  `tidal_mix_dl.py` e `titleKey` em `src/lib/tidalSearch.ts` (créditos/feat/remaster saem;
  remix, ao vivo, acústico, versão, edit, instrumental distinguem). Mudar uma = mudar a outra.
- **Depois**: os mesmos passos do Bandcamp (Qdrant total/`embedding_status`, vibe em
  batch, reescanear o share do slskd).

## Qualidade real do acervo (corte espectral, 15/10/2026, v0.2.93, CMR-297)

Regra do CEO: **só entra lossless de verdade (FLAC 16/44 ou melhor), medido pelo
CONTEÚDO, não pela etiqueta.** MP3 não entra (nem 320); WAV/FLAC com corte de lossy é
recusado nas quatro portas (Crate Soulseek e SoundCloud, `normalize_release.py`,
Tidal). Nada do acervo antigo é apagado: fica marcado. Relatório com método,
calibração e números: `docs/contexto/15102026-qualidade-soundcloud.md`.

- **Detector, duas cópias que precisam concordar**: `scripts/curator/quality_audit.py`
  (auditoria, e as portas por script via `lossless_gate.py`, que exige numpy:
  `require()` derruba o baixador no início, nunca deixa passar; o portão também
  recusa < 44,1 kHz ou < 16 bit, que o detector não julga) e `library-indexer/src/spectral.rs` (app,
  decodifica com symphonia saltando até as janelas, ~0,3 s/faixa em release, igual
  para 3 min ou 1 h; roda sob `catch_unwind`: arquivo estranho vira erro, nunca
  derruba a thread do indexador ou do Crate). A fixture
  `scripts/curator/fixtures/spectral_cliffs.json` (espectros reais + resultado do
  Python) é lida pelos testes dos dois lados; mudou constante num, mude no outro.
  Método: 3 janelas de 20 s, maior degrau acima de 10 kHz na MEDIANA e no PERCENTIL 10
  dos quadros (a média falha em master no talo: o MP3 saturado espalha ruído acima
  do corte). Classes: `sem_corte`, `provavel_lossy` (19,5-20,6 kHz), `lossy` (< 19,5),
  `hires_de_cd` (> 48 kHz com corte de CD). O corte NÃO dá o bitrate. Escapam MP3 V0 e
  AAC 256 (limite conhecido); 0 falso positivo em 11 lossless de referência.
- **Payload** `quality_class`/`quality_cutoff_hz` em `rustify_tracks`: gravado no
  `build_track_payload` (todo ingest, inclusive watcher) e pelo
  `backfill_missing_quality` do boot (depois do loudness, mesma thread, 200 ms entre
  faixas); medição que falha grava `indeterminado` (o backfill não insiste). Acervo
  semeado em 15/10 com a auditoria (`scripts/curator/quality_seed.py`, só preenche
  ponto sem o campo). O mover copia o payload.
- **Tela**: `src/lib/quality.ts` `qualityBadge` troca o "24/44" do arquivo por "Lossy
  16,1 kHz" (ponto da pílula em âmbar) ou "CD em 24/96" na barra, no selo da capa e na
  ficha do Now Playing; faixa não medida mostra o rótulo do arquivo. S24 ainda não.
- **Profundidade de bits não mede qualidade**: 53 faixas são 24 bit com corte de MP3,
  14 da Tidal (funk vendido como HI_RES). Troca por "versão melhor" (CMR-297) compara a
  classe espectral, nunca `bit_depth`.
- MP3/AAC que ainda passe por `to_flac` sai 16 bit com dither (antes saía 24 bit).
- **Troca por versão limpa na Tidal (CMR-297, 17/10)**: `scripts/curator/upgrade_tidal.py`
  (listar/buscar/lotes/juntar, só leitura no acervo) acha a mesma gravação (ISRC, ou
  `title_key` + artista PRINCIPAL + duração; no funk o MC repete o verso em produção de outro
  DJ) e o `tidal_mix_dl.py --ids ... --no-dedup --no-push` baixa num staging (`--no-dedup`
  recusa envio). Das 167 marcadas, só 25 têm versão sem corte; em 112 a Tidal tem o MESMO
  corte (no funk o MP3 está na distribuidora; nada melhor em streaming). Na faixa de
  20,0-20,6 kHz o detector não separa master de MP3 320 (teste com conversor de taxa e LAME).
  Relatório: `docs/contexto/17102026-troca-lossless-tidal.md`. **Troca feita em 17/10 (opção
  (a) do CEO, mesmo caminho)**: 23 faixas, áudio da Tidal com as tags e a capa ANTIGAS (só o
  áudio muda; sai ReplayGain), id igual, likes/vibe/plays intactos, MERT refeito pelo ingest;
  o vetor de letra sai na regravação do ponto (PUT) e volta no backfill do próximo boot. Antes
  de trocar: mesma gravação por Chromaprint (`ffmpeg -f chromaprint`; mesma >= 0,88, diferente
  ~0,55) e deslocamento por correlação para ajustar `.lrc` alinhado à cópia velha (Rebelião,
  +12,07 s). Originais em `~/quarentena-lossy/<caminho>` na cmr-auto (desfazer = `mv` de volta).
  Help Me (Sonny Boy) e Zip a di dou da (Henri Salvador) esperam o ouvido do CEO
  (`~/cmr297-ouvir/` na cmr-auto): outra transferência/mixagem, similaridade 0,72-0,77.

## Motor de inteligência, Crate e scan (rules por área)

- Motor (sinal v3, régua, proveniência, familiaridade, autoplay, stations, recusa com escopo,
  motivo da escolha, escuta viva, sync do S24): `.claude/rules/motor-radio.md`.
- Crate (Soulseek, SoundCloud e aba Tidal in-app: jobs, fontes, destino, letras junto,
  guard-rails de rede, poll da fila): `.claude/rules/crate-tidal.md`.
- Scan do acervo (o que ele apaga do índice, travas contra disco ausente e erro de leitura,
  acervo em outro disco): `.claude/rules/indexador-scan.md`.
- As três carregam sozinhas ao tocar nos arquivos da área; ao trabalhar no tema sem abrir
  esses arquivos, leia a rule antes.

## Mover para playlist (CMR-298)

Em 26/10/2026 o CEO mesclou "Rap & Trap Brasileiro" (189 faixas) em "Rap & Hip-Hop" pelo
mover do app via ponte (lotes de 10, auditoria `move_audit.py` 189/189): a separação por
gênero segue só como dado (CMR-300, `docs/contexto/14102026-rap-br-*`), não como playlist.
O manifest do S24 foi reexportado em 18/12/2026 e já traz os caminhos e ids atuais.

Playlist = pasta de 1º nível em `~/Music` e o id da faixa é o hash do caminho
(`path_to_id`): um `mv` cru vira Remove + Create no watcher e o ponto novo nasce
sem vetores, com like/vibe (`track_enrichments`) e `play_events` órfãos no id
antigo. NUNCA mover faixa à mão; usar "Mover para playlist…" (menu de contexto
da faixa, botão no cabeçalho de Álbum e Artista).

- Segundo alvo do mesmo mover (17/10, `MoveTarget::UnmarkTidal { playlist }`, comando
  `lib_unmark_tidal(track_ids, playlist)`, sem UI, disparado pela ponte): mesma playlist, a
  pasta do álbum perde o ` [tidal]` (`plan_unmark_tidal`; uma playlist por chamada, faixa de
  outra = falha; sem marca = "já estava lá"). Usado uma vez para as 351 faixas da Tidal;
  fica para alguma pasta marcada que apareça. Auditoria: `move_audit.py verify --dest :sem-tidal`.
  O S24 ficou no manifest de 11/09 (anterior à Tidal) até 18/12/2026, quando foi reexportado
  já com os ids novos dessas 351.
- Backend: `lib_move_tracks(track_ids, dest_playlist)` + `lib_list_playlists`
  (pastas no disco, sem `.`/`_`). Pasta que já existe vai como está; só pasta
  nova passa pelo `sanitize_component` (o frontend mostra o nome final antes),
  e nome novo que colide com uma existente só na caixa é recusado (o storage
  do Android é case-insensitive).
  O trabalho roda na thread do coordinator do indexador
  (`IndexerCommand::MoveTracks`, `library-indexer/src/relocate.rs`),
  serializado com o `run_scan`: move o FLAC (só troca a pasta de 1º nível;
  artista e álbum ficam), o `.lrc` de mesmo stem (um `.lrc` que já
  estava no destino não é adotado) e a capa da pasta (copia enquanto restam
  faixas; na última, apaga a da origem só se a do destino for idêntica),
  grava o ponto novo com o payload e os vetores `mert`/`lyrics` do antigo
  (`path`, `filename`, `genre`, `lrc_path` atualizados; `cover_path` é do cache
  e não muda), SUBSTITUI o enrichment do id novo pelo do antigo, reaponta os
  `play_events` (comparação do `track_id` no CLIENTE: u64 > i64::MAX não
  filtra no índice integer) e só então apaga o ponto antigo. No fim do lote,
  uma segunda passada reaponta plays gravados no id antigo durante o move.
  O scan seguinte vê mtime/tamanho iguais e não reescreve. Só `rename`:
  destino em outro sistema de arquivos é recusado (o scanner anda com
  `same_file_system`). Falha ao gravar o ponto novo devolve o arquivo.
- Queda no meio: `move-journal.json` no data dir é uma LISTA de pendências
  (uma por faixa, chave `old_id`), gravada antes do rename (tmp + `sync_all` +
  rename) e fechada no fim. No boot o coordinator reprocessa todas ANTES do
  primeiro scan (`replay_pending`): sem ponto novo gravado, desfaz as
  operações de disco registradas (FLAC, `.lrc`, capas) e remove só as pastas
  que o próprio move criou (playlist preexistente nunca sai); com ponto novo,
  completa enrichment/plays/ponto antigo. Pendência com aviso fica para o
  próximo boot, sem ser sobrescrita por moves novos.
- Evento: o coordinator emite `IndexerEvent::TracksMoved` sempre; a thread
  `indexer-events` (desktop.rs) troca id e caminho no `PlayerSnapshot` (senão
  o `flush_play_event` gravaria no id apagado) e repassa como
  `lib-tracks-moved`. O frontend (`applyMovedReport`) remapeia a fila, refaz
  o preload gapless se a próxima foi movida e recarrega as views por
  `libraryRevision`. Timeout de 600 s no comando devolve `pending` ("ainda em
  andamento"), não falha.
- **Dívida (sem tabela de apelidos old_id -> new_id):** plays e likes que o S24
  sincronizar com o id ANTIGO, e o que o celular calcula com
  manifest/vetores/taste/`stations.json` exportados antes do move, ficam
  presos ao id apagado PARA SEMPRE: o receiver grava no id que vier e nada os
  reaponta depois. Reexportar o manifest logo após mover reduz a janela, mas
  não recupera o que já foi sincronizado. Também ficam com o id antigo o
  `state.json` da sessão e o anel de recentes do localStorage. A pasta da
  playlist de origem fica mesmo vazia (só artista/álbum vazios saem).
- Teste de integração contra Qdrant real (o da VM, nunca o da cmr-auto):
  `cargo test -p library-indexer --test relocate_qdrant -- --ignored`.
- Auditoria externa (independente do código do app): `scripts/curator/move_audit.py snapshot
  --ids ...|--plan <plano> --out snap.json` ANTES de mover e `verify --snap snap.json [--dest X]`
  DEPOIS (ponto novo por path exato, vetores, enrichment, plays, `.lrc` e FLAC no disco por um
  ssh só; exit != 0 se algo falhou). Lotes de separação por gênero: `funk_split_plan.py --src
  <playlist>` gera `{dest: [ids]}` a partir de uma proposta (linhas `file` > `album_dir` >
  `artist_dir`; destino = origem fica). Propostas: funk (CMR-299, `13102026-funk-*`) e rap
  brasileiro por idioma da letra + país no MusicBrainz, decidido por ARTISTA (CMR-300,
  `14102026-rap-br-*`, `rap_br_classify.py`).
- **Seleção múltipla (v0.2.91)**: nas listas de `TrackRowTable`/`TrackRowList` que recebem
  `contextList` (Álbum, Playlist, Tracks, Recently played, Histórico; Queue/QueueDrawer não).
  Ctrl/Cmd+clique alterna, Shift+clique soma intervalo, Ctrl+A, Esc, Shift+Espaço na linha
  (teclado); clique simples continua tocando. Lógica pura em `lib/selection.ts` (ids SEMPRE
  string), estado em `store/selection.ts`: cada linha reivindica a lista (`claimList`, contagem
  por lista) e a seleção zera quando a última linha da lista em foco desmonta, na troca de aba
  da Library e na troca de rota. `SelectionBar` (App) com Mover / Tocar a seguir / Adicionar à
  fila; o menu de contexto sobre linha selecionada age na seleção. O diálogo de mover tira da
  seleção só o que foi movido ou já estava no destino. Toda mudança de fila
  (`enqueueNext/End[Many]`) passa por `mutateQueueRealign` (realinha o preload gapless) e a
  faixa que está tocando não volta para a fila. Dívida: faixa inserida à mão numa fila de
  rádio é logada como `autoplay` (CMR-301).

## Android (v0 — tocar + registrar, 2026-08-13)

O mesmo repo produz o app Android (S24). O v0 (13/08) era "tocar +
registrar" sem motor; SUPERADO pela Onda 1 do plano de paridade (15/08):
o aparelho TEM motor local em Rust (`mobile_intel.rs` — vetores MERT 768d
em `vectors.bin`, cosine brute-force, `taste.json` = snapshot de
positives/negatives do `derive_behavioral_signals` do desktop,
`stations.json` precomputadas, negativos de sessao, anel de recentes 7d,
cap 2/artista, sorteio ponderado) e o tender de continuidade
(`mobile_continuity.rs`, thread Rust). SEM Qdrant e SEM Crate no aparelho.
O que falta vs desktop (Onda 2 "o motor aprende com o celular"): o gosto e
um SNAPSHOT — o celular nao recalcula sinais dos proprios eventos; so
aprende via sync -> desktop -> `export_manifest.py` -> push, pipeline
manual; sem re-rank de vibe (energy/valence nao exportados). Ver
`docs/contexto/15082026-plano-paridade-mobile.md`. Contexto e decisoes:
`docs/contexto/13082026-rustify-android-v0.md`; contrato IPC pra UI:
`docs/android/ipc-contrato-v0.md`.

### Arquitetura (dispatch por target)

- `src/lib.rs` = raiz fina: mods cross + `#[path]` dispatch pra
  `desktop.rs` (corpo antigo integral) ou `mobile.rs` (shell Android).
  Deps desktop-only (audio-engine/PipeWire, souvlaki, mcp-bridge,
  library-indexer, slskd-client) sao target-gated no Cargo.toml.
- Playback Android = plugin proprio `crates/tauri-plugin-rustify-audio`
  (Kotlin: Media3/ExoPlayer + MediaSessionService, fila NATIVA com
  auto-advance sem JS, EventJournal JSONL com fsync). README do crate =
  contrato. Regra dura: command novo no plugin DEVE ser `async fn` com
  `AppHandle<R>` (State sincrono deadlocka a main thread). Segunda regra
  dura: NUNCA dropar o future de um IPC do plugin sob timeout (o tauri
  faz `send().unwrap()` num oneshot dentro de callback JNI `extern "C"`
  — sem receiver, panic = abort). Teto de tempo = `tauri::async_runtime::
  spawn` do future + `tokio::time::timeout` no JoinHandle (padrao do
  `lib_recent_plays` e do `call` do tender em mobile_continuity.rs).
  Media3 fixo em 1.10.1 (1.11 arrasta kotlin-stdlib 2.2, quebra com o
  KGP 1.9.25 do projeto gerado).
- Biblioteca mobile: manifest exportado do Qdrant da cmr-auto
  (`scripts/android/export_manifest.py`, tunel 16333) com o track_id
  CANONICO do desktop (hash do path de la — o celular nao o deriva);
  resolucao por stem canonico em `mobile_library.rs` (1757/1757 no S24).
  Manifest vive em `/sdcard/Music/.rustify/manifest.json`; apos novo
  sync de acervo, `lib_rescan`.
- Acervo mobile: `scripts/android/phone_sync_encode.py` (FLAC -> Opus 192k
  no staging `~/.cache/phone-sync/Music` da cmr-auto) + `phone_push_retry.sh`
  (adb push --sync). O script e versionado AQUI; a copia da cmr-auto e
  deploy (`scp`). Dois modos de falha ja pagos, ambos com teste em
  `test_phone_sync_encode.py` (10/09):
  - **ffmpeg falha em silencio.** FLAC com lixo entre os metadados e o
    primeiro frame (PADDING com tamanho errado) faz o ffmpeg abortar a
    leitura e **sair com codigo 0**, escrevendo um .opus de 202 bytes; a
    capa re-embutida inflava pra ~471 KB e passava no teste de `size > 0`.
    A faixa ia pro celular com titulo e capa certos e nada pra tocar — e
    so no celular, porque o GStreamer do desktop resincroniza e toca. Dai
    validar por DURACAO (`playable`), com dois limiares: 0.98 dispara o
    resgate via GStreamer, 0.5 aceita o resultado (o resgate perde 5-6% do
    inicio; exigir 0.98 na aceitacao reprova recuperacao boa e some com a
    faixa). NAO unificar os dois.
  - **`:` no nome derruba a leva inteira.** O storage do Android recusa
    `" * : < > ? \ |` ("Operation not permitted"), o adb perde a conexao e
    o retry inteiro morre no mesmo arquivo. `safe_rel()` sanitiza pra `_`;
    e seguro porque `canon_stem` normaliza `_` e `:` igual — o teste
    replica a funcao do Rust pra travar o contrato.
  `purge_orphans()` faz o GC que nunca existiu, mas **so o encode e dono do
  staging**: `.rustify/` (manifest/vetores/taste/stations/covers) E os
  `cover.jpg`/`folder.jpg` por pasta sao do `--deploy` do export. Confundir
  os ~556 cover.jpg com orfao (o gather so espera os 39 que existem no
  acervo) apagava a capa que o export acabou de pôr, e o export seguinte a
  recriava — ciclo sem fim, diagnosticado em 11/09. Orfao REAL e sobra de
  rename/delete no acervo (~15). Toda remocao lista os nomes
  (`report_purge` + `phone-sync.DONE`): contagem sem lista nao responde
  "o que era?" depois.
  Para os orfaos que ja estao NO APARELHO (o push nunca apaga no destino):
  `scripts/android/phone_purge_device.py` — lista por padrao, remove com
  `--apply`, aborta se mais de 30% do aparelho aparecer como orfao. Duas
  armadilhas pagas em 11/09, as duas produzindo "orfao" que NAO era:
  - **O storage do Android e case-insensitive.** Pasta renomeada so na caixa
    no acervo (`Dj GBR` -> `DJ GBR`, `Meant to Be` -> `Meant To Be`) faz o
    push escrever DENTRO da pasta antiga, e o `find` devolver o nome fisico
    com a caixa velha. Comparacao case-sensitive marcava musica legitima como
    orfa; o purge apagava, o push recriava, e isso se repetia pra sempre. Dai
    `orfaos_entre(..., ignorar_caixa=True)` no aparelho (no staging, ext4, a
    caixa continua distinguindo).
  - **`rm -f` num lote engole o erro e produz relatorio falso** ("ainda
    orfaos: 0" com 7 arquivos no aparelho). Usar `rm -v`, contar as
    confirmacoes e reverificar por re-listagem: a fonte da verdade e o estado
    do aparelho, nunca o exit code do lote.
  Resto conhecido: `~8` arquivos voltam em todo push (as pastas de caixa
  divergente), ~18 MB — inofensivo, resolveria alinhando a caixa no acervo.
- Capas mobile (CMR-212, paridade com o desktop): `manifest.cover` =
  `covers/<sha1>.jpg` (relativo a `.rustify/`), UMA capa por álbum-key
  (o mesmo `cover_path` do Qdrant; 1660 tracks → 565 arquivos),
  convertida do cache webp da cmr-auto pelo `--deploy` do export.
  Precedência em `resolve_cover` (`mobile_library.rs`): export (se o
  arquivo existir) > cover.jpg/folder.jpg da pasta > null — manifest ou
  APK antigos caem na pasta. **Gotcha do scope**: `assetProtocol.scope`
  em forma de ARRAY exige o ponto LITERAL no padrão (tauri 2.11):
  `Music/**` NÃO cobre `Music/.rustify/covers/**`, listado à parte em
  `tauri.android.conf.json`. Ordem de operação: release →
  `export_manifest.py --deploy` (túnel 16333) → `phone_push_retry.sh`
  na cmr-auto → `lib_rescan`. O job remoto de capas é idempotente e
  atômico (tmp+rename, "pronto" = jpg > 0 bytes); detalhes na docstring
  do script. `test_export_manifest.py` é gate real: `release_android.sh`
  o roda antes do build.
- Origem por item na fila (26/08, paridade com o `contOrigin` do
  desktop): a faixa ESCOLHIDA leva `manual`; a cauda que auto-avança
  leva `playlist` (linha de playlist, `playFolderFrom`) ou `album_seq`
  (lista/álbum/artista/busca/shelves, `playTrackFrom` — `album_seq` fica
  FORA dos sinais por design). Playlist = continuidade OFF em TODOS os
  caminhos (Play, Shuffle, linha, "Tocar agora", "Tocar a partir daqui").
  Badge: `manual` + contextId = "playlist". `shuffle_upcoming` (CMR-218)
  reordena só a cauda via `replaceMediaItems` — meta por item intacta.
  "Recently played" (CMR-215) = anel `recents.json` com `played_at`
  (conta se >= 20s ou >= 25%; legado sem o campo fica fora da shelf).
- Proveniencia: `device.json` no **dataDir raiz** do app Android
  (`/data/data/dev.cmr.rustifyplayer/device.json` — NAO em `files/`),
  device_id do S24 = `s24`, imutavel. APK carimba `app_version` proprio.
- Sync fase 2: worker Android (60s) drena o journal e POSTa em
  `http://100.102.249.9:19878/sync/events` (override:
  `sync.json` no data dir). Receptor no app DESKTOP
  (`src/sync_receiver.rs`, sobe no setup, bind SO no IP tailscale).
  Ack pos-200; upsert idempotente por UUID (`insert_synced_event` NAO
  re-estampa proveniencia). Payload validado por teste byte a byte
  contra o builder desktop. E2E validado 13/08 (regua mostra
  `s24` no breakdown por device). ureq no Android e SEM TLS —
  WireGuard da tailnet e o canal (rustls/ring exigiria clang do NDK).
- Like no mobile (CMR-220): coracao no cabecalho do Now Playing ->
  `set_like` (plugin, SEM withController) -> linha `like`/`unlike` no
  MESMO journal, com a MESMA forma da linha de play_event
  (`EventJournal.lineOf`, pura e testada; linha invalida travaria o lote
  do sync sem ack) -> sync (payload pelo mesmo builder, proveniencia
  estampada pelo worker) -> receiver desktop roteia por `event_type` pra
  `track_enrichments` (`apply_synced_like`, LWW por `like_updated_at`,
  fallback `liked_at` no legado; `toggle_like` do desktop grava o mesmo
  campo) — like NUNCA vira play_event. Estado no aparelho semeado pelo
  manifest (`liked_at`/`like_updated_at`, `fetch_like_state` no export) +
  override local `kv-mobile-likes` (`src/mobile/likes.ts`, o mais novo
  vence) — **reexportar o manifest apos release** pra fechar o ciclo.
  NAO e origin: a fila nao muda; anel de recentes/tender ignoram.
  Resposta do receiver (`SyncedOutcome`): 5xx/transporte com o Qdrant
  → 503 e o S24 NÃO acka (re-envia o lote inteiro no próximo tick; upsert
  por uuid e LWW tornam o replay seguro); rejeitado por validação
  (proveniência, `timestamp` ausente ou <= 0) OU por 4xx do Qdrant
  (`SyncedFail::from_ureq`: determinístico, `qdrant <code>: <corpo>` no
  log — 503 ali viraria head-of-line do lote) → 200 e ack; no-op por LWW
  conta como aceito. Nunca voltar a responder 200 em erro de transporte:
  o like/play sumia pra sempre.
  ORDEM DE RELEASE: o .deb do desktop entra ANTES do APK, senao o
  receiver antigo grava like como play_event.
- **Widget da tela inicial (publicado na 0.2.109 em 21/12/2026; aprovado pelo
  CEO no S24, nos dois tamanhos)**: `AppWidgetProvider` + `RemoteViews`
  dentro do plugin (`Widget*.kt`, `Likes.kt`, `RustifyWidgetProvider.kt`,
  `res/` com prefixo `rustify_widget_`). Largo 4x2 (capa, título, artista,
  voltar / tocar-pausar / próxima, curtir) e estreito 4x1 (capa, texto,
  tocar-pausar, próxima); desenho aprovado e medidas reais da tela inicial do
  S24 em `docs/design-refs/widget-android/` (o One UI desenha widget de
  terceiros num quadro 20% maior e reduz a 0,8333: 4x2 = 430 x 233 dp de
  layout, 358 x 194 na tela). Regras: **sem atualização periódica**
  (`updatePeriodMillis` 0; muda por evento do player via `WidgetBridge`, nunca
  por temporizador); com o serviço morto tocar e a capa ABREM O APP e
  voltar/próxima ficam desativados (sem retomada com o app fechado, decisão do
  CEO); a regra do que aparece é a função pura `widgetContent`
  (`WidgetModel.kt`, teste JVM); a curtida do widget passa por `Likes.record`,
  o mesmo caminho do `set_like`, e a tela puxa o gesto com
  `widget_take_pending` e devolve o conjunto de curtidas com
  `widget_set_liked` (`syncWidget` em `src/mobile/store.ts`). Detalhe e regras
  duras no README do crate, seção "Widget da tela inicial". Só se confere no
  aparelho: fonte do título (Fraunces em `RemoteViews` não é garantida),
  corte do texto com a fonte em 1,5, tocar pelo widget com o app em segundo
  plano e pausado.

### Build, install e debug

```bash
# Release Android (VM): bun run build + APK debug arm64 SEM debuginfo
# (~50 MB; o universal com DWARF tinha 520 MB) + android-latest.json,
# publicados no release `dev`. Bump em tauri.conf.json ANTES.
./scripts/release_android.sh            # ou --dry-run (sem upload)
# Primeira instalacao (ou troca de keystore) continua via adb:
scp src-tauri/target/android-release/rustify-player_<V>.apk cmr-auto@100.102.249.9:/tmp/ && \
  ssh cmr-auto@100.102.249.9 'adb install -r /tmp/rustify-player_<V>.apk'
# Permissao de acervo (uma vez por install limpo):
ssh cmr-auto@100.102.249.9 'adb shell appops set dev.cmr.rustifyplayer MANAGE_EXTERNAL_STORAGE allow'
```

- **Auto-update (v0.2.76, spec `docs/superpowers/specs/2026-08-24-android-auto-update-design.md`)**:
  o app consulta `android-latest.json` do release `dev` (check no boot com
  throttle de 6h + botão em Settings > Atualização), baixa o APK pelo Kotlin
  (TLS da plataforma — o ureq do Android é sem TLS), confere sha256 e commita
  uma `PackageInstaller.Session`; o sistema pede confirmação (sideload nunca é
  silencioso). Exige o toggle "instalar apps desconhecidos" uma vez. O
  `versionCode` deriva da semver (0.2.74 → 2074): só sobe com bump.
  **Assinatura = debug keystore da VM** (`~/.android/debug.keystore`, backup
  em `cmr-auto:~/backups/rustify-debug.keystore`): trocar o keystore quebra o
  update por cima e obriga reinstalar via adb.
  **O check do boot só mostra um toast** ("Atualização X disponível: veja em
  Ajustes"); nada fica na tela depois. Caso real: o S24 ficou na 0.2.81 de
  08/10 a 18/12/2026 com a 0.2.104 publicada desde 01/11. O mecanismo em si
  funciona (18/12: `updater_check` + `updater_install` por CDP, 45 MB em
  ~5 s, diálogo do Play Protect e depois o do sistema, dados preservados).
  Só sai APK quando alguém roda o `release_android.sh`: entre a 0.2.81 e a
  0.2.104 nenhum foi publicado.
- Testes JVM do plugin Kotlin (JUnit4, `android/src/test/java/`):
  `cd src-tauri/gen/android && ./gradlew :tauri-plugin-rustify-audio:testDebugUnitTest`
  (precisa dos arquivos autogerados do Tauri — existem apos o 1o android build).
  Gotcha: se o daemon do Gradle falhar com `Failed to exec spawn helper`
  (Test Executor nao inicia), e o daemon em estado ruim, nao o codigo:
  `./gradlew --stop` e rodar de novo.
- Log Rust NAO roteia pro logcat — ler via
  `adb shell run-as dev.cmr.rustifyplayer tail logs/rustify-player.log`.
- Smoke test CDP (WebView): `localabstract:webview_devtools_remote_<pid>`,
  `suppress_origin=True`. Scripts em `scripts/android/` (rodam NA cmr-auto
  via `~/.local/bin/uv run --with websocket-client`): `cdp_eval.py "<js>"`
  (avalia JS no WebView), `smoke_mobile.py` (tabbar, playlist=off, origem
  por item, shuffle do restante, like no journal, capas, recents) e
  `e2e_updater.py` (ciclo completo do auto-update). **O aparelho precisa
  estar DESBLOQUEADO**: com keyguard o app fica `procState=TPSL` e o
  `netpolicy` corta a rede do UID (`blocked=APP_BACKGROUND`) — DNS/TCP
  falham so no app enquanto a shell do adb resolve; `svc power stayon usb`
  mantem a tela acesa, mas na lock screen. `run-as <pkg> ping` NAO e
  oraculo de rede (nao herda o grupo `inet`).
  **Segundo bloqueio, distinto do keyguard (27/08)**: app em BACKGROUND sem
  playback (ex. WhatsApp por cima) e congelado pelo App Freezer (Android
  14+) — o socket `webview_devtools_remote_<pid>` aceita a conexao no
  kernel mas nenhuma thread responde; `cdp_eval`/`smoke` penduram (o
  `urlopen` tem `timeout=5` desde 27/08 pra falhar rapido). Checar
  `dumpsys activity activities | grep topResumedActivity` e
  `curl --max-time 5 :9333/json/version` ANTES de rodar script; se preciso,
  `adb shell monkey -p dev.cmr.rustifyplayer -c android.intent.category.LAUNCHER 1`.
  Com playback o MediaSessionService e foreground e nao congela.
  **`pkill -f "[c]dp_eval"` via SSH**: em chamada SSH SEPARADA — se a mesma
  linha remota invoca `cdp_eval.py` adiante, o pkill mata a propria shell
  (exit 255; aconteceu tres vezes em 26-27/08).
- `.cargo/config.toml` alinha o .so a 16KB (`max-page-size=16384`,
  Android 15+). Nao remover.
- UI mobile Solid em `src/mobile/` (dynamic import; desktop intocado),
  montada por deteccao de user agent no `main.tsx`.
- **Bateria no S24 (medida em 20/12/2026, 0.2.108)**: com a tela ligada o app gastava
  ~350 mA tocando e ~240 mA pausado, 87 % disso animação (fundo a 120 quadros e a
  transição de CSS do medidor do mini); com a tela apagada, ~50 mA de CPU, parte deles
  espectro e avisos de posição entregues a uma página que ninguém vê. Consertos e regras
  (relógio de quadros `src/mobile/frameClock.ts`, porta `UiGate` no plugin, `PostBackoff`
  do sync, como medir): `.claude/rules/bateria-s24.md`; relatório em
  `docs/contexto/20122026-bateria-s24.md`. Com os consertos (publicados na 0.2.109
  em 21/12/2026), medido no aparelho: ~201 mA tocando, ~150 pausado, ~20 com a tela
  apagada.
- **O texto do S24 sai 1,5x maior que o CSS** (fonte do sistema do CEO em 1,5;
  o WebView aplica a todo texto, sem mexer em largura/altura/padding). Tela do
  celular se confere nas duas escalas no `scripts/ui-lab-mobile` antes do APK;
  regras (altura mínima, quebra em vez de corte, `lh` e nunca `em` para
  acompanhar a fonte) no `DESIGN.md`, parágrafo "O texto do S24 sai maior que
  os tokens", travadas em `src/mobile/styles/styles.test.ts`. A varredura das
  telas (8 cortes e sobreposições corrigidos) saiu no APK 0.2.108 (20/12/2026),
  conferida só no lab; o aviso flutuante com título longo ficou como estava
  (bloco de 8 linhas em 1,5), decisão do CEO em aberto.
- **Fundo: mesmos dois motores do desktop (v0.2.79)**. `src/gl/*` e
  COMPARTILHADO (cenas, sinal, paleta); o que muda por lado e so a
  origem do sinal e os tokens de cor (`MOBILE_VARS`: `--s-base` /
  `--bg-ink-rgb` / `--accent` / `--accent-dim`). Preferencia em
  `src/mobile/bg/engine.ts` (localStorage, padrao do `beatSetting`),
  UI em Settings > Appearance. O feed de FFT (SpectrumTap + mock)
  vive no SHELL (`MobileApp.tsx`), NAO no motor — trocar de motor nao
  pode derrubar o listener. three entra por `lazy()` tambem aqui.
- **Leva de 31/10 no S24** (APK 0.2.104, publicado em 01/11 e instalado no
  S24 em 18/12/2026): fora do Now Playing o
  fundo WebGL desfoca NA GPU (modo `ambient`, como o desktop; sem filter CSS
  de tela cheia); "reduzir movimento" próprio em `src/mobile/motion.ts`
  (`reducedMotion`, `calmBgKnobs`); folha de ações sem desfoque (`--s-sheet`);
  alvo de toque `--tap-min` 44 px; Curtir à direita do título no Now Playing
  (B34); o shell grava `lang="pt-BR"` no boot (o `index.html` segue `en`). O
  manifest passa a levar `quality_class`/`quality_cutoff_hz` (B15) e
  `radio_never_at`/`radio_off_stations` (B9); o manifest com esses campos foi
  ao S24 em 18/12/2026.
- **Sincronização do S24 de 18/12/2026** (a anterior era de 11/09): 2.214
  faixas, 895 capas, 15 pastas no aparelho, 0 órfãos; encode de 457 faixas
  novas em ~17 min, push de 3,3 GB em 89 s, 30 cópias antigas removidas
  (faixas do funk que mudaram de pasta). Sequência que funcionou, nesta ordem:
  encode na cmr-auto (`nice -n 19 ionice -c3 ~/.local/bin/uv run --with
  mutagen python3 ~/phone_sync_encode.py`; o python3 de lá não tem mutagen),
  `export_manifest.py --deploy` na VM, `~/phone_push_retry.sh` (só existe na
  cmr-auto, não está no repo), `phone_purge_device.py` (lista) e `--apply`,
  reabrir o app. O Qdrant da cmr-auto respondia com o app desktop FECHADO:
  o sidecar ficou órfão do processo de 13/12 (o `Drop` de `qdrant_process.rs`
  não rodou naquela saída; causa não investigada, e o Linear recusou o
  registro por limite do plano gratuito). Pendências do dia:
  o Tailscale do S24 estava desligado havia 89 dias, então o sync de escutas
  não roda desde setembro (282 eventos no journal, de 19/09 a 27/10); a
  cmr-auto estava com 97% de disco (7,3 GB livres, 16 GB são o staging).
  No mesmo dia saíram a 0.2.105 (leva de 08/12) e a 0.2.106 (proporção da
  Riso em pé), .deb e APK; o S24 recebeu as duas por `adb install -r` com
  a tela bloqueada (o atualizador do app, o CDP e o `screencap` da cena
  precisam do aparelho desbloqueado; o `adb install` não), e o boot foi
  conferido pelo log (`manifest=2214`), não pela tela.
  O `smoke_mobile.py` toca faixas de verdade e grava escutas no journal:
  para só provar que uma faixa nova toca, `playFolderFrom` + `get_state` +
  `pause` pelo `cdp_eval.py` basta.
