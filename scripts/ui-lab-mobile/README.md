# ui-lab-mobile: as telas do celular na VM, com a fonte do sistema em 1 e em 1,5

O S24 do dono roda com a fonte do sistema em 1,5 e o WebView do Android aplica
isso a todo texto, sem mexer em largura, altura nem padding. Tela desenhada para
a fonte 1 pode cortar, sobrepor ou estourar em 1,5. Este laboratório fotografa
cada tela do app do celular nas duas escalas, no Chromium da VM, e aponta o que
mudou. Não toca no celular nem na cmr-auto e não precisa de autorização.

É o irmão do `scripts/ui-lab` (desktop, WebKitGTK). Reaproveita dele o barramento
do `window.__TAURI__` (`lab/bus.ts`) e as fixtures sintéticas
(`fixtures/synth/data.json`); o resto é próprio, porque o celular fala com outro
conjunto de comandos (contrato em `docs/android/ipc-contrato-v0.md`).

## Uso

```bash
npm ci                                                      # uma vez por checkout
node scripts/ui-lab-mobile/capture.mjs --build --shots home # uma tela, 1 e 1,5
node scripts/ui-lab-mobile/capture.mjs --shots all          # 28 cenas x 2 escalas, ~5 min
node scripts/ui-lab-mobile/capture.mjs --list               # as cenas, com a descrição
```

`--build` sempre que `src/` ou `scripts/ui-lab-mobile/lab/` mudou (o build fica em
`scripts/ui-lab-mobile/dist`, ignorado pelo git). A primeira captura de cada
execução leva ~30 s (partida fria do Chromium); as outras, 3 a 6 s.

Saída em `.impeccable/captures/mobile/` (ignorada pelo git):

| arquivo | o que é |
|---|---|
| `<cena>--<estado>--f100\|f150[--extras][--pN].png` | a foto (1079x2339, a tela do S24) |
| `<cena>--<estado>--f…[--extras].json` | a auditoria da tela: achados, textos e alvos de toque |
| `par--<cena>--<estado>[--extras][--pN].png` | fonte 1 e fonte 1,5 lado a lado (abrir com Read) |
| `relatorio[--tag].md` | o que apareceu em 1,5 e não existia em 1 |

Comece pelo `relatorio.md`, depois olhe os pares: a auditoria acha corte,
vazamento, sobreposição, rolagem lateral, reticências novas, alvo de toque que
encolheu e texto que passou a ocupar 3 linhas ou mais, mas não julga se a tela
ficou feia.

### Opções

| opção | padrão | para quê |
|---|---|---|
| `--shots a,b` | `all` | cenas (`--list`) |
| `--state` | `normal` | `normal`, `vazio`, `erro`, `carregando` (aceita lista) |
| `--fs` | `1,1.5` | escalas de fonte; o par e o relatório comparam a menor com a maior |
| `--fsmode` | `all` | `all` = todo texto, como o WebView; `tokens` = só os sete `--fs-*` |
| `--track` | (a da fixture) | `long` (título de 103 caracteres), `lossy`, `plain-lyrics`, `no-lyrics`, `none`, ou um id |
| `--play` | `playing` | `paused` |
| `--origin` | `playlist` | origem da fila: `manual`, `album_seq`, `station`, `radio`… (muda o selo) |
| `--extra k=v&k=v` | | parâmetros da cena: `upd=` (atualização), `q=` (busca), `row=` (linha da folha), `fail=cmd`, `pend=cmd` |
| `--js "<corpo>"` | | roda na página antes da foto (preparar um caso ou medir); o `return` sai no log |
| `--size` / `--dpr` | `411x891` / `2.625` | tela; `--size 360x780 --dpr 3` confere a largura do protótipo |
| `--tag` | | sufixo dos arquivos e do relatório (sem ele, a rodada seguinte sobrescreve o `relatorio.md`) |
| `--out` | `.impeccable/captures/mobile` | pasta de saída |
| `--settle`, `--timeout`, `--pages`, `--no-pairs` | 1.2, 30, 6 | espera antes da foto, teto por captura, páginas de rolagem |

Exemplos que cobrem o que a rodada `all` não cobre:

```bash
node scripts/ui-lab-mobile/capture.mjs --shots home,library,folder,album,artist,queue,stations,np,settings --state vazio,erro,carregando --tag estados
node scripts/ui-lab-mobile/capture.mjs --shots home,np,sheet-faixa,sheet-info,toast,queue,album --track long --tag longa
node scripts/ui-lab-mobile/capture.mjs --shots np --track lossy --tag lossy
node scripts/ui-lab-mobile/capture.mjs --shots settings-atualizacao --extra upd=confirmando --tag upd-confirmando
node scripts/ui-lab-mobile/capture.mjs --shots stations --extra fail=lib_list_stations --tag falha
```

### O conserto mexeu na fonte 1?

```bash
cp -r .impeccable/captures/mobile .impeccable/captures/mobile-antes
# ...muda o CSS...
node scripts/ui-lab-mobile/capture.mjs --build --shots all
node scripts/ui-lab-mobile/compare.mjs .impeccable/captures/mobile-antes .impeccable/captures/mobile --fs 1
```

O `compare.mjs` confronta posição, tamanho e número de linhas de cada texto e o
tamanho de cada alvo de toque, cena por cena. Zero diferenças em `--fs 1` é a
prova de que a tela desenhada não mudou; em `--fs 1.5` a lista é o efeito do
conserto, e `--pairs` grava a foto de antes e a de depois lado a lado
(`antes-depois--<cena>.png`) para cada cena que mudou. Não contam como mudança a
tela rolada até outro ponto nem número que muda sozinho (fps medido).

Limite: a fixture tem nomes curtos. Regra que só age quando o texto não cabe
(quebra de linha, reticências) passa em branco na fonte 1; confira também com
`--track long` e, para um texto específico, com `--js`.

### O mock responde a tudo?

```bash
node scripts/ui-lab-mobile/coverage.mjs
```

Confere os `invoke` de `src/mobile` contra as respostas de `lab/mock.ts`. Comando
novo no app sem resposta no mock não quebra a foto: fica pendurado, a tela sai em
"carregando" e parece defeito do app. A captura também acusa (`IPC sem resposta`).

## Como a fonte maior é emulada

O Android passa a escala de fonte do sistema ao WebView como zoom de texto
(`textZoom` = 100 x a escala), que no Blink multiplica o tamanho de fonte
COMPUTADO de todo texto. O Chrome de desktop não expõe esse zoom. Tentativa
medida em 20/12/2026 (Chrome for Testing 156): `Emulation.setEmulatedOSTextScale`
não altera texto com tamanho em px; só muda o tamanho padrão em página com
`<meta name="text-scale" content="scale">`, que o app não tem.

Por isso o lab reescreve os tamanhos (`lab/textzoom.ts`), antes de o app montar:

- **`all` (padrão)**: os sete tokens `--fs-*`, todo `font-size` literal em px, o
  atalho `font` com px, estilo inline (com observador para o que nascer depois) e
  os padrões do navegador (16 px do documento, 13,33 px dos controles). É o que o
  WebView faz.
- **`tokens`**: só os sete tokens. É o método mais simples, o mesmo que reproduziu
  a foto do aparelho no caso do cartão "Tudo em aleatório".

Validação de um contra o outro (20/12/2026, 28 cenas em 1,5, `compare.mjs` entre
as duas rodadas): em todo texto regido por token os dois modos dão o mesmo
tamanho de fonte. Divergem em 16 seletores com tamanho em px literal, que o modo
`tokens` deixa no tamanho da fonte 1 e o WebView aumenta junto com o resto: 13
declarações `font-size` (12, 12,5, 13, 14 e 15 px: título de álbum e de faixa,
rótulo e título de painel de Ajustes, letra, vazio, links do Now Playing), o
atalho `font` do `.selbtn` e o `12.5px` inline de `Album.tsx`. Por isso a
geometria difere nas 28 cenas e o padrão é `all`: o modo `tokens` SUBESTIMA o
aparelho. Exemplo medido: a linha "Versão disponível" de Ajustes sai com rótulo
de 13 px numa linha e botão de 93 px no modo `tokens`; no `all`, rótulo de
19,5 px em duas linhas, explicação em cinco e botão de 139 px, que é o defeito
que a varredura consertou. Texto novo no celular deve usar um dos sete tokens.

O que essa emulação NÃO garante igual ao aparelho:

- **Unidades relativas à fonte.** No Blink, `em` e `rem` são resolvidos contra o
  tamanho ESPECIFICADO, sem o zoom de texto; `lh` sai da fonte real, com o zoom.
  No lab a fonte é reescrita, então `em` também cresce. O CSS do celular só usa
  `em` em `letter-spacing` (rótulos em caixa-alta saem um pouco mais largos no lab
  que no aparelho: o erro é para o lado seguro). Não dimensione caixa em
  `em`/`rem` no celular; se precisar acompanhar a fonte, `lh`. `ch` não serve no
  Inter 400/500: a face latin-ext, sem o "0", fica por cima da latin e o
  navegador usa meio tamanho de fonte no lugar (medido aqui: 10ch = 80 px, dez
  zeros = 101 px); se esse valor reserva segue o zoom de texto do aparelho, o lab
  não tem como dizer.
- **Altura da tela.** 411x891 é a tela inteira do S24; a área do WebView desconta
  as barras do sistema (`--safe-t`, `--safe-b`), que aqui valem 0.
- **Fundo animado.** Roda com FFT de mentira e não é determinístico: a foto vale
  pelo texto e pelo layout, não pelo fundo. Por isso a comparação é por
  geometria, não por pixel.
- **Dados.** Fixtures sintéticas (59 faixas, 4 pastas, 4 stations). Nome real mais
  comprido que os da fixture só aparece com `--track long` ou `--js`.

O aparelho continua sendo a prova final: o lab acha e conserta sem autorização,
mas "está certo no S24" só depois do APK instalado e da tela vista lá.

## Cenas

`--list` imprime a lista com a descrição. Resumo: `home`, `mini-vazio`, `search`,
`search-recentes`, `search-resultados`, `search-nada`, `library`,
`library-albuns`, `library-artistas`, `library-faixas`, `folder`, `folder-vazia`,
`album`, `artist`, `queue`, `stations`, `settings`, `settings-webgl`,
`settings-webgl-falha`, `settings-atualizacao`, `np`, `np-letra`,
`np-letra-solta`, `np-vazio`, `sheet-faixa`, `sheet-info`, `sheet-np`, `toast`.

Cena nova entra em dois lugares: `lab/catalog.json` (nome e descrição, na ordem
da rodada `all`; é o que o `capture.mjs` lê) e `lab/shots.ts` (rota, o que gravar
antes do boot em `pre`, o gesto em `act`). O typecheck do lab
(`npx tsc --noEmit -p scripts/ui-lab-mobile`) acusa cena que esteja num e falte
no outro. Rolagem de cena se faz na
`.view` (`scrollTop`), nunca com `scrollIntoView`: a moldura tem
`overflow: hidden` e mesmo assim rola por script, e a foto sai com o Now Playing
aparecendo embaixo.

## Arquivos

| arquivo | papel |
|---|---|
| `capture.mjs` | serve o build, abre o Chromium sem janela, conversa por CDP (WebSocket do Node 22, sem dependência), fotografa, monta os pares e o relatório |
| `compare.mjs` | geometria de duas rodadas, na mesma escala |
| `pair.mjs` | duas fotos lado a lado (`sharp`, que já é dependência de desenvolvimento do repo) |
| `lab/catalog.json` | nome e descrição de cada cena, na ordem da rodada `all` |
| `coverage.mjs` | comandos chamados em `src/mobile` x respostas do mock |
| `lab/main.ts` | entrada: zoom de texto, fontes, mock, monta o app do celular, roda o gesto da cena |
| `lab/mock.ts` | respostas dos comandos do celular e a fila nativa de mentira (eventos por `Channel`) |
| `lab/textzoom.ts` | a emulação da fonte do sistema |
| `lab/audit.ts` | auditoria da tela (corte, vazamento, sobreposição, reticências, alvos) |
| `lab/shots.ts` | catálogo de cenas |

O user agent é de WebView do Android (`src/main.tsx` monta o celular por
`/Android/` no user agent). O Chromium é o `~/.local/bin/chromium` (ou a variável
`CHROMIUM`).
