# Widget da tela inicial (Android): desenho aprovado

Mock aprovado pelo CEO em 20/12/2026 ("como no mock"; tocar com o app fechado
abre o app). Implementação: `src-tauri/crates/tauri-plugin-rustify-audio`
(README do crate, seção "Widget da tela inicial").

- `mock-tela-inicial.png`: largo (4x2) e estreito (4x1) na tela inicial do S24,
  fonte do sistema em 1,5.
- `mock-estados.png`: pausado, capa escura, app fechado, sem capa, e a
  comparação com a fonte em 1.
- `widget.html` + `shot.mjs`: fonte do mock (`node shot.mjs` nesta pasta, com o
  `npm ci` feito; usa o Chromium da VM). Capas `c1..c4.jpg` são do acervo.

## Medidas lidas do S24 (adb, 20/12/2026)

Android 16, One UI 8.5, tela 1080x2340 a 420 dpi (411 x 891 dp), fonte do
sistema 1,5, modo escuro. `adb shell dumpsys appwidget` nos widgets já
colocados:

| Widget | Layout (dp) | Na tela (dp) |
|---|---|---|
| Samsung 4x2 | 358 x 194 | 358 x 194 |
| Samsung 4x1 | 358 x 77 | 358 x 77 |
| Terceiros 4x1 (`hsResizeRatio` 0,8333) | 430 x 103 | 358 x 86 |
| Terceiros 2x2 | 201 x 233 | 168 x 194 |

O One UI Home desenha widget de terceiros num quadro maior e reduz a 0,8333.
O mock usa 430 x 233 (4x2) e 430 x 103 (4x1) reduzidos por esse fator.

## O que o mock supõe e só o aparelho confirma

- Tamanho do texto: o mock aplica a tabela não linear do Android 14+ para a
  fonte em 1,5 (16 sp vira ~23 dp, 14 sp ~22, 13 sp ~20, 12 sp ~18).
- Letra do título (Fraunces): fonte própria em `RemoteViews` não é garantida
  pela documentação; pode sair na fonte do sistema.
- Raio dos cantos: é o do sistema (`system_app_widget_background_radius`); o
  mock usa 26 dp de layout.
