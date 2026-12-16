import { defineConfig } from "vitest/config";

// 単体テストは Node で実行する（vite.config.ts の Cloudflare プラグインは読み込まない）
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
