---
paths:
  - "src-tauri/crates/library-indexer/src/scan.rs"
  - "src-tauri/crates/library-indexer/src/pipeline.rs"
  - "src-tauri/crates/library-indexer/src/watch.rs"
---

# Scan do acervo: o que ele apaga e as travas

O scan (`run_scan`, `pipeline.rs`) roda no boot, a cada evento do watcher e no `Rescan`.
Compara o disco com o índice (`rustify_tracks`) pelo CAMINHO exato do arquivo:

- arquivo no disco sem ponto no índice: indexa;
- `mtime` (em segundos) ou tamanho diferente do gravado: re-ingest. O ponto é regravado com
  o vetor MERT zerado até o embed voltar da VM, e o vetor de letra sai até o backfill do boot;
- ponto no índice sem arquivo no disco: apaga o ponto.

O id da faixa é o hash do caminho (`path_to_id`). Like, vibe e plays ficam em outras
collections, presos a esse id.

## Travas (24/12/2026, publicadas na 0.2.110)

"Não achei no disco" nem sempre é "foi apagada". `plan_deletions` decide o que sai:

- **Acervo indisponível**: índice com 20 faixas ou mais (`WIPE_GUARD_MIN_TRACKS`) e menos
  de 1% delas no disco = `IndexerError::LibraryUnavailable`. O scan para antes de apagar ou
  gravar. É o disco do acervo não montado: a pasta aparece vazia e sem erro de leitura. O
  corte é 1% e não zero porque um download que cai na pasta vazia é indexado sem passar pelo
  scan (`IngestPaths`) e desarmaria a trava.
- **Leitura falhou**: o que a varredura não leu vai em `Walk::failures` (`scan.rs`); faixa do
  índice sob um desses caminhos fica. Erro sem caminho vale para a árvore inteira.
- `~/Music` inexistente (atalho quebrado) devolve erro antes de qualquer remoção.

Limites conhecidos:

- Trocar o acervo inteiro de propósito cai na primeira trava e o índice velho fica. Saída:
  devolver os arquivos ou apagar a collection.
- Remoção parcial em massa sem erro de leitura (cópia incompleta do acervo, com 1% ou mais
  presente) passa: conferir a cópia antes de trocar de disco.
- Scan recusado só aparece no log (`initial scan failed`, `rescan failed`); a tela não avisa.
- Raiz ausente no boot deixa o watcher desligado até reabrir o app.

## Acervo em outro disco

Conferido por leitura do código em 24/12/2026, não rodado com o acervo real.

O caminho tem de continuar `/home/cmr-auto/Music/...`: caminho novo é id novo, com like,
plays e vetores órfãos. `~/Music` vira atalho (symlink) para a pasta do outro disco: a
walkdir 2.5 segue atalho na raiz (`follow_root_links`) e o watcher (notify 6) também.
Montar o disco direto sobre `~/Music` deixa pasta vazia quando ele falta; com atalho, o
atalho quebra e o scan nem começa.

A cópia preserva `mtime` (`rsync -a`); sem isso o acervo inteiro é reprocessado, e com a VM
fora de alcance fica sem vetor. O slskd enxerga a pasta antiga até o container reiniciar
(o bind do Docker é pelo inode).
