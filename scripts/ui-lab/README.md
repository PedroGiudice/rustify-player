# ui-lab: a tela do app renderizada na VM, sem o app do CEO

Fotografa a interface desktop no mesmo motor do app (WebKitGTK 2.52, WebKit2 4.1),
sobre o código DESTE checkout, antes de qualquer release e sem autorização de
ninguém. Uma página de laboratório instala um `window.__TAURI__` falso com dados de
fixture e depois importa o `src/main.tsx` de verdade; o `capture.py` abre essa página
numa `Gtk.OffscreenWindow` sob Xvfb e grava os pixels.

## Rodar

```bash
npm ci                                                    # uma vez por checkout
python3 scripts/ui-lab/capture.py --build --shots now-playing   # 1 tela (~5 s; o build ~4-15 s)
python3 scripts/ui-lab/capture.py --shots all                   # as 29 cenas (~2 min 10 s)
python3 scripts/ui-lab/capture.py --shots home,library,crate --state vazio,erro,carregando
python3 scripts/ui-lab/capture.py --shots now-playing --bg 2d,webgl:riso --track long --settle 8
python3 scripts/ui-lab/capture.py --shots home --js 'document.querySelector(".pb-play")?.focus()'
python3 scripts/ui-lab/capture.py --list                        # nomes das cenas
python3 scripts/ui-lab/contact_sheet.py .impeccable/captures/lab/*.png   # 4 telas por imagem
```

`--build` refaz o bundle do lab (sempre que o `src/` mudou). Saída em
`.impeccable/captures/lab/<cena>--<estado>--<tema>[--extras].png` (ignorado pelo git) e
um `last-run.json`. Por captura sai a linha `[ok|ATENÇÃO|TIMEOUT] arquivo tempo rota`
com os erros de console, as imagens que não carregaram e os comandos IPC sem resposta
no mock (`__LAB_MISSING__`); código de saída 1 se alguma captura teve algum deles. No
estado `erro`, o erro de leitura que o app registra é esperado e não conta; tela que
caiu no ErrorBoundary conta.

| opção | valores |
|---|---|
| `--shots` | `all` ou lista: home, now-playing, library, library-albums, library-artists, library-liked, library-playlists, albums, artists, tracks, album, artist, playlists, playlist, history, queue, stations, crate, crate-queue, crate-tidal, signal, settings, e overlays: tweaks, queue-drawer, palette, context-menu, move-dialog, selection (3 linhas), toast |
| `--state` | `normal`, `vazio` (acervo e filas vazios), `erro` (toda leitura rejeita), `carregando` (toda leitura fica pendente) |
| `--theme` | `really-dark` (padrão; o do CEO), `none` (sem tema: o `:root` claro), ou outro JSON das fixtures |
| `--bg` | `2d` ou `webgl:<cena>` (dust, relief, orbits, nebula, paint, riso, lorem, mandala, lava); sem a opção vale o preset do CEO, `webgl:riso` |
| `--track` | apelido da fixture: default, long (título com 80+ caracteres), white (capa branca), dark, saturated, plain-lyrics (letra sem tempo), no-lyrics, lossy, hires; ou um id; `none` = sem sessão |
| `--play` | `playing` (padrão; posição andando e FFT real em replay) ou `paused` |
| `--fx` | `synth` (padrão, versionada) ou `real` (depois do `fetch_fixtures.py`) |
| `--tweaks` | `ceo` (padrão: zoom 1,1, Baumans/Righteous, barra lateral só ícones, Riso) ou `default` |
| `--size` | padrão `1866x1048`, a janela real do CEO (monitor 1920x1080) |
| `--settle` | segundos de página pronta antes da foto (padrão 2,5) |
| `--js` | corpo de função `async` rodado antes da foto (pode `await`; `return` vai para o log) |
| `--route` | rota crua no lugar da cena (ex.: `/album/X?artista=Y`) |
| `--extra` | parâmetros da página: `fftAt=<s>` (ponto da gravação de FFT), `scale=1.15` |

Na página, `window.__lab` tem a fixture (`data`), o mock e `store(nome)`, que devolve
o módulo do store do app (o mesmo que o app usa), para o `--js` mexer no estado:

```bash
python3 scripts/ui-lab/capture.py --shots home --js \
  'const t = await __lab.store("toast"); t.showToast({message: "Fila limpa", duration: 60000});'
```

## Fixtures

- **Sintéticas** (`fixtures/synth/`, versionadas, regeradas por `python3
  scripts/ui-lab/gen_fixtures.py`): 59 faixas inventadas em 8 álbuns, 5 artistas, 3
  playlists; capas procedurais (uma branca acromática, uma quase preta, saturadas);
  letra sincronizada, sem tempo e ausente; título de 103 caracteres; qualidade lossy,
  CD em 24/96, provável lossy e sem medição; fila de rádio; Crate com jobs em 8 estados
  e fila da Tidal em 6; stations, "fora do rádio", sync do S24. Tempos ficam relativos a
  "agora" (o mock desloca).
- **Tema**: `fixtures/themes/really-dark.json` é o mapa de vars que o `load_theme`
  devolve para o tema do CEO, gerado por `theme_vars.py` (réplica do
  `validate.py` + porte do `ensure_bg_ink_contrast`). Outro tema:
  `python3 scripts/ui-lab/theme_vars.py <tema.yaml> --out scripts/ui-lab/fixtures/themes`.
- **Reais** (`fixtures-real/`, no `.gitignore`): `python3
  scripts/ui-lab/fetch_fixtures.py` lê da cmr-auto, só por SSH/scp e pelo túnel do
  Qdrant (abre o túnel se faltar), ~200 faixas em álbuns inteiros (os mais tocados) +
  a fila da sessão, capas do cache, .lrc, os 12 temas, stations, jobs do Crate e uma
  cópia do localStorage do app (Tweaks do CEO). Nada fala com o processo do app. Com a
  cmr-auto fora, o script avisa e o lab segue com as sintéticas.

`node scripts/ui-lab/coverage.mjs` confere que o mock responde a todo `invoke("…")` do
desktop (129 em 08/12/2026). Comando novo no app = responder em `lab/mock.ts`.

## O que é fiel e o que não é

Fiel: o motor (WebKitGTK 2.52 da VM, o mesmo minor do app), todo o código de `src/`
(CSS, componentes, stores, cenas WebGL e 2D), o tema e os Tweaks do CEO, a fonte
(Baumans e Righteous copiadas para `~/.local/share/fonts` da VM), o tamanho da janela,
os eventos (`player-state`, `audio-fft` do replay real com níveis sintetizados).

Não é fiel:
- dados: fixtures, não o acervo (as reais são uma amostra);
- sem áudio: o FFT é a gravação de 26/09 em replay e os `magnitudes`/`level_*` são
  sintetizados das três bandas;
- WebGL por software (llvmpipe): a IMAGEM vale, o custo de quadro e o fps do Tweaks
  não valem (o fps que aparece no painel é o da VM);
- foco: a janela offscreen nunca tem foco do sistema, `:focus-visible` por teclado só
  aparece se o `--js` focar o elemento;
- respostas do backend que dependem do mundo (busca no Soulseek, prévia da Tidal,
  rádio) são fixas ou vazias;
- a captura vem de `Gtk.OffscreenWindow.get_pixbuf()` (os pixels compostos da janela),
  não do `get_snapshot` do WebKit que o app usa (o PyGObject da VM não tem pycairo).
