import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { resolve } from "node:path";

// サーバーを使わない版：画面のファイルだけを dist/ に出力する。
// どのアドレス（例：https://example.github.io/through-pass/）に置いても動くように、相対パスにする。
const root = import.meta.dirname;

export default defineConfig({
  base: "./",
  plugins: [preact()],
  build: {
    outDir: "dist",
    rollupOptions: {
      input: {
        index: resolve(root, "index.html"),
        scan: resolve(root, "scan.html"),
        admin: resolve(root, "admin.html"),
      },
    },
  },
});
