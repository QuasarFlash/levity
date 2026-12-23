// Baut den Extension-Host (Node/CommonJS) mit esbuild.
// Mit --replay: die Replay-Oberfläche als EINE Datei (IIFE + CSS) – so lässt sie sich in einen HTML-Export einbetten.
import * as esbuild from "esbuild";
import fs from "node:fs";

const watch = process.argv.includes("--watch");
const replay = process.argv.includes("--replay");

const options = replay ? {
  entryPoints: { replay: "webview/replay/main.tsx" },
  bundle: true,
  outdir: "dist/webview",
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  sourcemap: false,
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".png": "dataurl" },
  logLevel: "info",
} : {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  minify: !watch,
  sourcemap: true,
  logLevel: "info",
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
// Ladebildschirm: Der Host setzt beides direkt in die Chat-Seite (läuft nach Vite, das den Ordner leert)
if (replay) for (const f of ["loader.css", "logo.png"]) fs.copyFileSync(`webview/shared/${f}`, `dist/webview/${f}`);
