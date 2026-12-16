import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { resolve } from "node:path";

// 画面（クライアント）だけを vite でビルドし、dist/ に出力する。
// Worker（API）は wrangler がビルドして、dist/ を静的ファイルとして配信する。
const root = import.meta.dirname;

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir: "dist",
    rollupOptions: {
      input: {
        index: resolve(root, "index.html"),
        join: resolve(root, "join.html"),
        scan: resolve(root, "scan.html"),
        admin: resolve(root, "admin.html"),
        staff: resolve(root, "staff.html"),
      },
    },
  },
});
