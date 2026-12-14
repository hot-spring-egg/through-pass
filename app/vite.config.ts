import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import preact from "@preact/preset-vite";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [preact(), cloudflare()],
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
        join: resolve(__dirname, "join.html"),
        scan: resolve(__dirname, "scan.html"),
        admin: resolve(__dirname, "admin.html"),
        staff: resolve(__dirname, "staff.html"),
      },
    },
  },
});
