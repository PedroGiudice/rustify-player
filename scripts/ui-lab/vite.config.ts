// Build do laboratório de tela: NÃO faz parte do build do app.
//   npx vite build --config scripts/ui-lab/vite.config.ts
// Sai em scripts/ui-lab/dist/ (ignorado pelo .gitignore da raiz, padrão
// `dist`). O capture.py serve esse diretório e as fixtures em /lab/.
// publicDir = o public/ do app (sprite de ícones em assets/icons.svg e os
// scripts da ponte que o index do app carrega).
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here("."),
  base: "./",
  publicDir: here("../../public"),
  plugins: [solid()],
  build: {
    target: "esnext",
    outDir: here("dist"),
    emptyOutDir: true,
    // Mapas ajudam a ler a pilha de um erro capturado.
    sourcemap: true,
  },
  server: { fs: { allow: [here("../..")] } },
});
