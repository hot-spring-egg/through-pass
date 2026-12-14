import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import { resolve, relative, join } from "node:path";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

// サーバーを使わない版：画面のファイルだけを dist/ に出力する。
// どのアドレス（例：https://example.github.io/through-pass/）に置いても動くように、相対パスにする。
const root = import.meta.dirname;

/** dist/ の中のファイルの一覧（Service Worker が端末に保存する） */
function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? listFiles(p) : [p];
  });
}

/** ビルドの後、sw.js に保存するファイルの一覧と版を書き込む（通信のない場所でも画面を開けるように） */
function precache() {
  return {
    name: "through-pass-precache",
    apply: "build" as const,
    closeBundle() {
      const out = resolve(root, "dist");
      const files = listFiles(out)
        .map((p) => relative(out, p).split("\\").join("/"))
        .filter((f) => f !== "sw.js" && f !== "admin-offline.html")
        .sort();
      const hash = createHash("sha256");
      for (const f of files) hash.update(f).update(readFileSync(join(out, f)));
      const swPath = join(out, "sw.js");
      const sw = readFileSync(swPath, "utf8")
        .replace('"__PRECACHE__"', JSON.stringify(files))
        .replace('"__VERSION__"', JSON.stringify(hash.digest("hex").slice(0, 12)));
      writeFileSync(swPath, sw);
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [preact(), precache()],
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
