---
paths:
  - "src/**/*.tsx"
  - "src/**/*.css"
  - "PRODUCT.md"
  - "DESIGN.md"
  - ".impeccable/**"
  - "scripts/ui-lab/**"
---

# Impeccable neste repo: avaliar no app real

Contexto do Impeccable: `PRODUCT.md` (produto, confirmado pelo CEO em 25/10/2026),
`DESIGN.md` + `.impeccable/design.json` (sistema visual, gerado pelo `document` em 26/10/2026
a partir do `:root`, dos tokens do S24, do tema `really-dark` e de capturas do app real; North
Star, fonte do desktop e doutrina dos controles confirmados pelo CEO) e `.impeccable/config.json`
(gancho do detector ligado; Instrument Sans, Inter e Fraunces ignorados pelo `overused-font` por
decisão do CEO). Mudou token, componente ou regra: regenerar o sidecar junto com o DESIGN.md.

## Antes do release: o ui-lab na VM (sem autorização)

Conferência visual de mudança de UI se faz no **ui-lab**, ANTES do release, na VM,
sobre o código do checkout: não toca no app do CEO e não precisa de autorização.

```bash
npm ci                                                          # uma vez por checkout
python3 scripts/ui-lab/capture.py --build --shots now-playing   # uma tela, ~5 s
python3 scripts/ui-lab/capture.py --shots all                   # 29 cenas, ~2 min
python3 scripts/ui-lab/capture.py --shots home,library,crate --state vazio,erro,carregando
```

PNGs em `.impeccable/captures/lab/` (abrir com Read; `contact_sheet.py` junta 4 por
imagem). Opções (tema, fundo `--bg 2d|webgl:<cena>`, faixa `--track long|white|...`,
`--js`, `--settle`) e o que é fiel: `scripts/ui-lab/README.md`. Limites: dados de
fixture (sintéticas versionadas; as reais saem de `fetch_fixtures.py`), sem áudio (FFT
gravado em replay), WebGL por software (llvmpipe): a IMAGEM vale, custo de quadro e
fps não. `--build` sempre que o `src/` mudou. A linha `[ATENÇÃO]` (erro de console,
imagem que não carregou, IPC sem resposta no mock) é para ler, não para ignorar.

Depois do release, a conferência no app REAL continua sendo a ponte, com as regras de
autorização abaixo intactas: o lab não substitui a medição de fps nem a tela do CEO.

### Celular (S24): o ui-lab-mobile, com a fonte do sistema em 1 e em 1,5

A interface do celular (`src/mobile/`) tem laboratório próprio, no Chromium da VM (o WebView
do Android é Chromium). O S24 do CEO roda com a fonte do sistema em 1,5 e o WebView aplica
isso a todo texto, sem mexer em largura nem altura; o lab fotografa cada tela nas duas
escalas e lista o que apareceu na maior (corte, vazamento, sobreposição, rolagem lateral,
reticências novas, alvo de toque que encolheu). Sem autorização: não toca no aparelho.

```bash
node scripts/ui-lab-mobile/capture.mjs --build --shots home      # 1 e 1,5 lado a lado
node scripts/ui-lab-mobile/capture.mjs --shots all               # 28 cenas, ~5 min
node scripts/ui-lab-mobile/compare.mjs <antes> <depois> --fs 1   # o conserto mexeu na fonte 1?
node scripts/ui-lab-mobile/coverage.mjs                          # o mock responde a todo comando?
```

Saída em `.impeccable/captures/mobile/`: ler o `relatorio.md`, depois abrir os `par--*.png`.
Mudou tela do celular: rodar nas duas escalas ANTES do APK, com `--state vazio,erro,carregando`
e `--track long` nas telas tocadas. Opções, cenas e o que o lab não garante igual ao aparelho
(unidades `em`, altura útil da tela, fundo animado): `scripts/ui-lab-mobile/README.md`. A tela
do S24 segue sendo a prova final, depois do APK instalado.

## Depois do release: app da cmr-auto pela ponte

O caminho padrão do Impeccable para app desktop (`detect --cdp`) não existe aqui: Tauri
sobre WebKitGTK não expõe CDP, e a interface não abre num navegador comum (precisa do
`window.__TAURI__`). O que funciona, testado em 25/10/2026 na 0.2.96:

```bash
scripts/impeccable/app_eval.sh capture   # PNG real do WebKitGTK em .impeccable/captures/
scripts/impeccable/app_eval.sh detect    # detector do navegador injetado no app, JSON em .impeccable/captures/
scripts/impeccable/app_eval.sh js 'return location.pathname'
```

- **A ponte tem cadeado (29/10/2026).** O app nasce com a ponte desligada e recusa todo
  comando até o CEO ligar Tweaks > Controle remoto > Ponte MCP; `capture`/`detect`/`js`
  falham com "ponte desligada no app; ligue em Tweaks > Controle remoto". Pedir que ele
  ligue (e desligue depois) é parte da autorização; a sessão nunca liga por ele.
- **O app é do CEO.** Cada rodada pela ponte precisa de autorização escrita dele NA
  sessão que vai rodar, valendo só para aquela rodada (um "app aberto, pode testar" não
  autoriza amostrador em laço nem rodadas de horas depois). Sem autorização: nenhuma
  chamada à ponte, nem leitura "passiva". Incidente de 28/10/2026: uma sessão navegou
  telas, abriu o Tweaks e trocou a cena enquanto ele usava o app; ele parou tudo
  ("o app é MEU"). Avisar no chat não substitui a autorização.
- Com autorização, `capture` e `detect` leem a tela em que o app ESTÁ. Navegar, abrir
  painel, trocar cena ou tema muda o que o CEO vê: só se ele pediu isso explicitamente
  naquela rodada, e o app volta ao estado anterior no fim. O script acha a porta da ponte
  (9223 ou 9224) e abre o túnel; o detector roda sem overlay.
- A captura vem do comando `debug_capture_webview` (`src-tauri/src/capture.rs`): pixels
  do próprio WebKit, com capas, fonte e fundo animado. As outras três vias falham: o
  screenshot da ponte não existe no Linux, a reconstrução do DOM perde capa e fonte, e o
  print do sistema pega a janela que estiver na frente.
- Na `critique`/`audit`, a avaliação B é `app_eval.sh detect` + `impeccable detect` no
  código; a A olha as capturas. A janela é uma só: as duas avaliações se revezam, nas
  mesmas condições de autorização acima.
- **Tocar faixa pela ponte grava escuta de verdade.** Faixa que chega ao fim vira
  `track_ended` no `play_events` (familiaridade, sinal positivo do motor) mesmo com o
  volume do app em 0. Pausar antes do fim e listar no relatório o que foi gravado
  (31/10/2026: 3 eventos de teste). O medidor e o espectro leem o monitor do sink, DEPOIS
  do volume: volume 0 = medidor e fundo parados, não é defeito. Para ver a reação sem som,
  emitir `audio-fft` sintético pelo `window.__TAURI__.event.emit` (com os `level_*`).
- O detector roda por `setTimeout` no `app_eval.mjs` (microtarefa estourava o corte de 5 s
  da ponte no Now Playing). O `:focus`/`:focus-within` não casa com a janela sem foco do
  sistema: alça ou botão "invisível ao focar" num teste remoto não é defeito.

## Leitura dos achados

- O detector mede tamanho em px de CSS, antes do `zoom` que o Tweaks aplica no `<html>`
  (o JSON traz o zoom): 10,5 px com zoom 1,1 aparecem com ~11,5 px.
- Ponto cego: contraste de texto sobre capa ou sobre o fundo animado. O detector só mede
  texto sobre fundo sólido. Esse caso se mede nos pixels da captura, no pior ponto.
- S24: o WebView do Android tem CDP, então `impeccable detect --cdp` via `adb forward`
  deve funcionar. Ainda não testado.
