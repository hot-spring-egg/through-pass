// dist-offline/admin.html と、そのスクリプト・スタイルを1つのHTMLにまとめて dist/admin-offline.html に出力する。
// file:// で開いても動くように、外部ファイルを読み込まない形にする。
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const src = resolve(root, "dist-offline");
let html = readFileSync(resolve(src, "admin.html"), "utf8");

const scripts = [];
html = html.replace(/<script type="module"[^>]*src="\.\/([^"]+)"[^>]*><\/script>\s*/g, (_, file) => {
  scripts.push(readFileSync(resolve(src, file), "utf8"));
  return "";
});
const styles = [];
html = html.replace(/<link rel="stylesheet"[^>]*href="\.\/([^"]+)"[^>]*>\s*/g, (_, file) => {
  styles.push(readFileSync(resolve(src, file), "utf8"));
  return "";
});
if (scripts.length !== 1) throw new Error(`script が1つではありません（${scripts.length}）`);
if (/<(script|link)[^>]+(src|href)="\.\/assets\//.test(html)) throw new Error("まとめきれていないファイルがあります");

// アイコン・マニフェストは使わない（ファイルが無いため）
html = html.replace(/\s*<link rel="(manifest|apple-touch-icon|icon)"[^>]*>/g, "");
html = html.replace(/<title>[^<]*<\/title>/, "<title>来校パス 管理（校務用パソコン）</title>");
const safe = (s) => s.replace(/<\/script/gi, "<\\/script");
// 置き換え文字列の $ を特別扱いさせないため、関数で渡す
html = html.replace("</head>", () => `<style>${styles.join("\n")}</style>\n</head>`);
html = html.replace("</body>", () => `<script type="module">${safe(scripts[0])}</script>\n</body>`);

mkdirSync(resolve(root, "dist"), { recursive: true });
writeFileSync(resolve(root, "dist", "admin-offline.html"), html);
rmSync(src, { recursive: true, force: true });
console.log(`dist/admin-offline.html (${Math.round(html.length / 1024)} KB)`);
