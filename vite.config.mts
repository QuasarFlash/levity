// Baut die Webview-Oberflächen mit festen Dateinamen und sauberen Vendor-Chunks,
// damit der Extension-Host sie ohne Manifest einbinden kann.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "dist/webview",
    emptyOutDir: true,
    sourcemap: true,
    cssCodeSplit: true,
    rollupOptions: {
      input: {
        sidebar: "webview/sidebar/main.tsx",
        chat: "webview/chat/main.tsx",
        agents: "webview/agents/main.tsx",
        catalog: "webview/catalog/main.tsx",
        studio: "webview/studio/main.tsx",
        analytics: "webview/analytics/main.tsx",
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name].js",
        assetFileNames: "[name][extname]",
        manualChunks(id) {
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) return "vendor-react";
          if (id.includes("node_modules/markdown-it") || id.includes("node_modules/linkify-it") || id.includes("node_modules/mdurl") || id.includes("node_modules/uc.micro") || id.includes("node_modules/entities")) {
            return "vendor-markdown";
          }
          return undefined;
        },
      },
    },
  },
});
