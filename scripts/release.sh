#!/usr/bin/env bash
# Build .deb on the VM and publish as a rolling GH release tagged "dev".
# The cmr-auto pulls with:
#   gh release download -R PedroGiudice/rustify-player -p '*.deb' -D /tmp --clobber
#   sudo dpkg -i /tmp/rustify-player_*_amd64.deb

set -euo pipefail

cd "$(dirname "$0")/.."

REPO="PedroGiudice/rustify-player"
TAG="dev"

# Read version from tauri.conf.json so release script stays in sync.
VERSION="$(python3 -c "import json; print(json.load(open('src-tauri/tauri.conf.json'))['version'])")"
DEB="src-tauri/target/release/bundle/deb/rustify-player_${VERSION}_amd64.deb"

COMMIT="$(git rev-parse --short HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
NOTES="v${VERSION}  ·  Branch: $BRANCH  ·  Commit: $COMMIT  ·  $(date -u +%Y-%m-%dT%H:%M:%SZ)"

# A ferramenta de build tem de ser da mesma minor do crate `tauri` travado no
# Cargo.lock. Em 20/12/2026 o cargo-tauri global da VM foi trocado para a 2.13
# com main em 2.11 e nada avisava: o release sairia com outra ferramenta.
CLI_VER="$(cargo tauri --version 2>/dev/null | awk '{print $2}' || true)"
CRATE_VER="$(awk '/^name = "tauri"$/{getline; gsub(/version = |"/,""); print; exit}' src-tauri/Cargo.lock)"
if [[ -z "$CLI_VER" || "${CLI_VER%.*}" != "${CRATE_VER%.*}" ]]; then
  echo "[release] tauri-cli '${CLI_VER}' não é da mesma minor do crate tauri ${CRATE_VER} (Cargo.lock) — release abortado"
  echo "[release] ponha na frente do PATH a pasta bin de um tauri-cli da minor certa (ver CLAUDE.md, ambiente de build)"
  exit 1
fi
echo "[release] tauri-cli ${CLI_VER}, crate tauri ${CRATE_VER}"

# Write the build metadata into a file the .deb bundles to /usr/share, so
# the installed app can report which commit it is (matches the format used
# by rustify-update's remote latest_version: "0.2.0 · <sha>"). Must exist
# BEFORE `cargo tauri build` runs — the bundler reads it during packaging.
mkdir -p src-tauri/build-metadata
echo "$VERSION · $COMMIT" > src-tauri/build-metadata/VERSION

# Ensure Qdrant sidecar binary exists
QDRANT_BIN="src-tauri/binaries/qdrant-x86_64-unknown-linux-gnu"
if [ ! -f "$QDRANT_BIN" ]; then
  echo "[release] downloading Qdrant sidecar binary..."
  mkdir -p src-tauri/binaries
  curl -sL "https://github.com/qdrant/qdrant/releases/latest/download/qdrant-x86_64-unknown-linux-gnu.tar.gz" \
    | tar xz -C src-tauri/binaries
  mv src-tauri/binaries/qdrant "$QDRANT_BIN"
fi

# Gate da régua (mesmo padrão do test_export_manifest.py no release_android.sh):
# a régua roda sozinha todo dia pelo timer e não tem outro teste automático.
# A fixture de familiaridade é a mesma do teste Rust; mudar a definição de
# aceite/pulo/nunca-termina num lado só quebra aqui antes do build.
echo "[release] gate: scripts/metrics/test_autoplay_regua.py"
if ! GATE_OUT="$(python3 scripts/metrics/test_autoplay_regua.py 2>&1)"; then
  printf '%s\n' "$GATE_OUT"
  echo "[release] gate FALHOU: test_autoplay_regua.py — release abortado"; exit 1
fi
echo "[release] gate ok: $(printf '%s\n' "$GATE_OUT" | tail -n 1)"

echo "[release] building frontend"
bun run build

echo "[release] build v${VERSION}"
cargo tauri build --bundles deb >/dev/null

test -f "$DEB" || { echo "[release] missing $DEB"; exit 1; }

if gh release view "$TAG" -R "$REPO" >/dev/null 2>&1; then
  echo "[release] updating existing tag $TAG"
  gh release upload "$TAG" "$DEB" -R "$REPO" --clobber
  gh release edit "$TAG" -R "$REPO" --notes "$NOTES" >/dev/null
else
  echo "[release] creating tag $TAG"
  gh release create "$TAG" "$DEB" -R "$REPO" --title "dev" --notes "$NOTES"
fi

echo "[release] done"
echo "[release] cmr-auto: gh release download -R $REPO -p '*.deb' -D /tmp --clobber && sudo dpkg -i /tmp/rustify-player_${VERSION}_amd64.deb"
