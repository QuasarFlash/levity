// Schneller, abhängigkeitsfreier Architektur- und Sicherheits-Linter für CI.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const issues = [];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

const files = [...walk(path.join(root, "src")), ...walk(path.join(root, "webview"))];

for (const file of files) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    const n = idx + 1;
    // Keine ungefilterten Shell-Injektionen via sendText mit agy.path
    if (/sendText\([^)]*agy\.path/.test(line)) {
      issues.push(`${rel}:${n}: unsicheres terminal.sendText mit agy.path (shellPath/shellArgs verwenden)`);
    }
    // Keine unsicheren http:-Links in openExternal
    if (/\/\^https\?:/.test(line) && rel.startsWith("src/views/")) {
      issues.push(`${rel}:${n}: unverschlüsseltes http: in View-Link-Prüfung erlaubt`);
    }
    // Kein aria-hidden="true" auf interaktivem onClick-Element
    if (/aria-hidden="true"/.test(line) && /onClick=/.test(line)) {
      issues.push(`${rel}:${n}: aria-hidden="true" auf interaktivem Element mit onClick`);
    }
  });
}

// package.json Release-Hygiene prüfen
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (pkg.private === true) issues.push("package.json: \"private\": true blockiert Veröffentlichungen");
if (Array.isArray(pkg.categories) && pkg.categories.includes("Other")) {
  issues.push("package.json: Kategorie \"Other\" verwässert die Marketplace-Einordnung");
}
if (!pkg.engines?.node) issues.push("package.json: engines.node fehlt");

if (issues.length) {
  console.error("Lint-Fehler gefunden:");
  for (const i of issues) console.error(`  ✗ ${i}`);
  process.exit(1);
}
console.log(`✓ Lint OK (${files.length} Dateien geprüft).`);
