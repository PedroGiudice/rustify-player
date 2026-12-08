# Leva de acabamento de 08/12/2026 (Impeccable `polish`)

Pedido do CEO: "mais um mega /impeccable run. Muito especialmente: acabamento, polish e
refinamento", com um print do Now Playing como referência do nível de defeito: um corte reto
dentro de uma mancha da cena Riso, e o título da faixa branco sobre a mancha branca.

## Estado

- **No código (`main` local, sem push):** tudo abaixo. 19 commits de trabalho sobre `a7844fb`
  (0.2.104), 88 arquivos, nenhum em `src-tauri/` (Rust intocado).
- **Publicado / instalado na cmr-auto / no S24:** nada. O app do CEO segue na 0.2.104.
- **Gates no conjunto final:** `npm run typecheck` limpo; `npx vitest run` 1.760 testes passando;
  `npm run build` ok; detector do Impeccable sem achado nos arquivos alterados; mock do ui-lab
  cobrindo os 129 comandos IPC do desktop.
- **Conferido em tela:** tudo no ui-lab (WebKitGTK 2.52 da VM, fixtures). **Não conferido no app
  real:** custo por quadro das cenas na GPU da cmr-auto, o grão novo da Riso (a hachura do print só
  aparece na GPU de lá), anel de foco de teclado (a janela do lab nunca tem foco), um pixel claro
  solto no medidor L/R (pode ser só do renderizador por software).

## Como foi feito

Oito agentes em worktrees (fundo, laboratório, Now Playing, barra, Início/Stations, Biblioteca,
Crate, sistema), em duas fases: (1) correção pelo código; (2) conferência na tela renderizada pelo
ui-lab e ajuste. A fase 2 derrubou ou refez várias mudanças da fase 1 (coração da barra, largura
fixa da pílula, `scrollbar-gutter`, véu do herói, véu por card): polir sem ver a tela produz
defeito. O ui-lab passa a ser o caminho de conferência antes de qualquer release de UI
(`scripts/ui-lab/README.md`, `.claude/rules/impeccable.md`).

## O que mudou (por área)

### Fundo WebGL (`src/gl/`)

- **Riso sem corte.** Causa: a "pele" de 31/10 cortava o campo do par na linha de pesos iguais
  (vale em V, quase uma reta) e riscava uma costura por cima. A pele saiu do shader e foi para a
  dinâmica: a mancha que acabou de se soltar ganha um teto de tamanho (nasce no tamanho do quadro,
  desce em 2 s, segura até 6 s, solta até 12 s) e não reinfla com o grave. O shader é soma pura de
  metaballs, sem `uSkin`, sem costura. No replay `fft-real-2609` (cfg de 30/10): refusões em até 2 s
  tocando 0; blob único tocando 58,3 % (pele antiga 55,3 %, sem pele 60,4 %; o número antigo contava
  como dois pedaços manchas separadas só pela costura); parado igual à cena sem pele. Custo esperado
  ~3,3-3,5 ms sempre (era 6,6-6,8 ms com pele ativa): **medir no gl-bench da cmr-auto**.
- **Brilho fixo na Riso e teto na Tinta.** A capa decide matiz e croma, não o brilho. Riso: mancha
  em L 0,47 e miolo em L 0,59 (OKLab), miolo impresso por cima. Tinta: camadas claras até L 0,55
  (commit separado `be14122`, reversível sozinho). Orçamento de toda cena, em qualquer paleta:
  luminância de área (box blur de 48 px) <= 0,22 e média do quadro <= 0,14. Medido: Riso 0,79 → 0,19
  na paleta do print; Tinta 0,52 → 0,22 no quadro. Relevo, Órbitas, Nébula, Lorem e Mandala já
  cabiam. A Poeira estoura só com paleta lima, por uma partícula colada na câmera (proposta B).
- **Grão da Riso sem hachura:** hash sem seno (o de seno com a coordenada do pixel perde precisão
  em float de 32 bits e vira listra diagonal na GPU da cmr-auto). Regra nova: nada de hash de seno
  alimentado com `gl_FragCoord`.
- **Mandala:** zoom e giro dão a volta no próprio período (depois de horas os anéis de 1 px
  tremiam por perda de precisão).

### Now Playing

- **Herói legível sempre** (`src/lib/heroInk.ts`, testado): escala de tinta própria `--np-fg-*` e
  uma zona de leitura atrás do bloco de texto (`.np__reading::before`): véu elíptico na cor do
  canvas (preto a 0,28 no WebGL; canvas do tema no 2D), que passa 200 px além do texto e cai numa
  curva de 11 passos, sem aresta. Pior fundo considerado: área de luminância 0,22. Contraste no pior
  ponto: título 6,0:1, artista 5,4, rótulos da ficha 4,9, álbum 4,5. Tema claro + WebGL deixou de
  pintar título escuro sobre o canvas preto; os botões do canto viram contorno com ícone claro.
- **Card de letra:** sem a faixa escura do cabeçalho; esmaecimento de 18 px em cima (a primeira
  linha não corta mais ao meio); linha ativa no meio da faixa legível, com cópia invisível em 600
  reservando a largura; alça de redimensionar em L; fio interno a 8 %; `--lyrics-smoke-rgb` e
  `--shadow-float`. Os números 18 px e 0,78 da máscara existem em duas cópias (`RAIL_FADE_*` no
  `NowPlaying.tsx` e no CSS), como `LYRICS_TINT` e `--lyrics-smoke-rgb`: mudar uma = mudar a outra.
- Ficha técnica: "44,1 kHz" (era "44"), campo sem dado não deixa vão; base do texto alinhada à base
  da capa; capa encolhe a 160 px abaixo de 760 px de largura.

### Barra do player, fila, menus, avisos

- Coração e "Mais opções" logo depois de um bloco de texto de 260 px (não andam na troca de faixa).
- Linha do artista com altura fixa (o selo de rádio não faz mais o texto subir 1 px).
- Perfil do seek em pixel inteiro; thumb no volume (hover/foco) e roda do mouse em passos de 5; a
  capa da barra abre o Now Playing.
- Medidor L/R com trilho em carbono 8 (era `--line-2`, 1,1:1 no Really Dark).
- **Menu de contexto abria fora do lugar com zoom** (posição multiplicada pelo zoom do `<html>`):
  corrigido em `TrackContextMenu.tsx` (`rootZoom`, `placeMenu`).
- **Diálogo Mover caía inteiro quando a leitura das pastas falhava:** agora mostra o erro com
  [Tentar de novo]. Toast sai por opacidade (`createPresence`). Fila vazia pelo `EmptyState`.

### Início e Stations

- Destaque com três caras (faixa do player; "Continuar" com a última do histórico; aleatório em
  card largo). O card "Me surpreenda" saiu: era um segundo `shuffleAll` ao lado do aleatório.
- Botão de tocar do hero no canto superior direito (ficava no fluxo, no pé do card).
- Station tocando marcada ("Tocando agora"/"Pausada", borda no acento), "Abrindo…" sem clique
  duplo, erro de leitura em banner. Álbuns da Início, cabeçalho "Todas as stations" e "Fora do
  rádio" sobre vidro.

### Biblioteca

- Tabela: traço de 2 px da atual/selecionada na linha (contínuo em intervalo), coluna do número
  com a caixa guardando lugar, texto secundário em `--fg-4` (o `--fg-5` media 4,24:1 sobre o vidro).
- **Grades de Álbuns, Artistas e Playlists sobre a folha de vidro** (`.card-grid`, `.pl-grid`), como
  a tabela de faixas. Véu por card foi tentado e descartado: com `filter: blur()` criava uma camada
  de composição por card e deixava um quadrado preto no canto da Início no WebKitGTK 2.52; por
  degradê, a emenda entre vizinhos aparecia. Rótulo solto sobre o fundo (`.lib-onbg`: dia do
  Histórico, título de seção, contagem do filtro) usa véu por degradê, sem filter.
- LibHero com título em 3 linhas; "Atualizando…" na linha dos números; filtro da Playlists pelo
  `FilterField`; Biblioteca carregando mantém cabeçalho e abas; índice fora mostra erro, não "vazio".

### Crate

- Coluna de ações de 160 px (nada cobre duração/destino); colunas fixas na Tidal; cartão do
  SoundCloud e painel de fontes alinhados à lista; progresso linear em 1 s com largura reservada.
- "baixando"/"em uso"/"fila N" em tinta neutra (âmbar só para "travou" e "pede ação").
- **Fila com erro de leitura mostrava "Fila vazia":** agora "Não consegui ler a fila de
  downloads." com [Tentar de novo]. Caixa de marcar da prévia da Tidal desenhada (era a nativa,
  branca). Texto solto sobre o fundo ("fontes ok", títulos de seção, avisos da Tidal) sobre vidro.

### Sistema e moldura

- Tokens novos no `:root`: escala `--z-*` (tip 10, popover 20, selbar 45, panel 50, notice 60,
  scrim 90, drawer 95, palette 100, toast 120, menu 300, hud 900), `--shadow-raised`,
  `--shadow-float`, `--dur-ambient`, `--dur-pulse`, `--on-scrim-ink`, `--lyrics-smoke-rgb`,
  `--ring-focus-inset`, `--sig-{ok,warn,err}-{wash,line}`.
- **A vista usa `overflow-y: scroll`:** o WebKitGTK 2.52 aceita `scrollbar-gutter: stable` e não
  reserva a faixa; o cabeçalho da Biblioteca pulava 11 px entre abas. Receita única de barra de
  rolagem (polegar de 4 px).
- Fader do EQ com o polegar dentro do trilho; interruptor simétrico; "carregando" em faixa de
  vidro; `.empty-block--compact` sem moldura; paleta devolve o foco; Signal com campos alinhados e
  falha de importação pelo toast; Settings "Playlists" (era "Gêneros"); bloco ÚNICO de movimento
  reduzido (não resta bloco local); `src/styles/system.test.ts` trava curva em toda transição,
  ordem dos `--z-*` e raio da escala.

### ui-lab (`scripts/ui-lab/`)

Página que instala um `window.__TAURI__` falso (129 comandos, eventos `player-state` e `audio-fft`
em replay) e importa o `src/main.tsx` real; `capture.py` fotografa em `Gtk.OffscreenWindow` sob
Xvfb. Fixtures sintéticas versionadas e reais não versionadas (`fetch_fixtures.py`, só leitura por
SSH/túnel). Configuração padrão = a do CEO lida do localStorage dele: **zoom 1,1** (os documentos
diziam 1,15), Baumans/Righteous, barra lateral só ícones, WebGL Riso, janela 1866x1048. Limites:
sem áudio real, WebGL por software (imagem vale, fps não), janela sem foco de sistema.

## Propostas que esperam o CEO (não implementadas)

1. Separação por disco no Álbum (precisa do nº do disco vindo do backend).
2. Cabeçalho do dia colado ao rolar no Histórico.
3. Indicador de carregando no lugar do play (o store já tem `isTransitioning`).
4. Tempo flutuante sobre o seek no hover.
5. Origem da fila no cabeçalho da gaveta.
6. "Mais tocadas" da Início lendo a familiaridade em vez do `play_count` fóssil.
7. Início sem recarga visível ao voltar (cache em memória).
8. Banners do Buscar: um só, por prioridade.
9. Linha do Crate que cresce de 54 para ~81 px ao começar a baixar.
10. Rolagem restaurada ao voltar (Alt+←).
11. Caixas nativas do GTK no Signal (salvar/renomear preset) trocadas por campo no cartão.
12. Ponto verde "Saída bit-perfect" da marca: sempre verde, não mede nada (ligar a estado real ou tirar).
13. Âncoras do Tweaks marcando a seção visível.
14. Poeira: apagar a partícula colada na câmera.
15. Card de letra limitado à largura útil em janela estreita.
16. Véu do herói proporcional à capa (hoje fixo para o pior caso).

## Para o olho do CEO (entrou, pode vetar)

- Riso e Tinta mais escuras (brilho fixo).
- Véu atrás do texto do Now Playing; penumbra perceptível com título de 3 linhas.
- Grades da Biblioteca sobre folha de vidro; faixa de vidro no cabeçalho "Todas as stations" e
  atrás do "fontes ok" do Crate.
- Teto de 260 px no título da barra do player.
- A capa da barra abre o Now Playing; roda do mouse no volume.

## Depois do release

1. `gl-bench` na cmr-auto (1857x1048): Riso e Tinta, custo por quadro; conferir o grão da Riso.
2. Captura no app real pela ponte (com autorização do CEO): Now Playing com capa clara, Início,
   Biblioteca, foco de teclado, medidor L/R.
3. S24: `src/gl/` é compartilhado, então Riso, Tinta e Mandala mudam lá também no próximo APK; a
   UI mobile não foi tocada nesta leva.
