// Build do laboratório de telas do CELULAR: NÃO faz parte do build do app.
//   npx vite build --config scripts/ui-lab-mobile/vite.config.ts
// Sai em scripts/ui-lab-mobile/dist/ (ignorado pelo .gitignore da raiz, padrão
// `dist`). O capture.mjs serve esse diretório e as fixtures do lab do desktop
// (scripts/ui-lab/fixtures) em /lab/fx/.
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here("."),
  base: "./",
  publicDir: false,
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
