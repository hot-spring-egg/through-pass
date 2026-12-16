import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { resolve } from "node:path";

// 校務用パソコンに保存して使う管理画面（1つのHTMLファイル）を作るためのビルド。
// できたファイルはインターネットにつながなくても動く（scripts/inline-offline.mjs で1ファイルにまとめる）。
const root = import.meta.dirname;

export default defineConfig({
  base: "./",
  plugins: [preact()],
  publicDir: false,
  build: {
    outDir: "dist-offline",
    emptyOutDir: true,
    cssCodeSplit: false,
    modulePreload: false,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      input: { admin: resolve(root, "admin.html") },
      output: { inlineDynamicImports: true },
    },
  },
});
