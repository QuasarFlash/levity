import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fmtNumber, fmtPct, fmtTokens, fmtUsd } from "../webview/shared/format";
import { PathLabel } from "../webview/shared/PathLabel";
import * as drafts from "../webview/studio/drafts";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("Zahlen folgen der Sprache der Oberfläche", () => {
  assert.equal(fmtTokens(5200, "en"), "5,200");
  assert.equal(fmtTokens(12345, "en"), "12.3k");
  assert.equal(fmtTokens(12345, "de"), "12,3k");
  assert.equal(fmtTokens(48_800_000, "en"), "48.8M");
  assert.match(fmtTokens(48_800_000, "de"), /^48,8\sMio\.$/);
  assert.equal(fmtTokens(undefined, "en"), "0");
  assert.equal(fmtTokens(Number.NaN, "en"), "0");
  assert.equal(fmtPct(0.04, "en"), "<0.1%");
  assert.equal(fmtPct(0, "en"), "0%");
  assert.equal(fmtPct(34.56, "en"), "34.6%");
  assert.match(fmtPct(34.56, "de"), /^34,6\s%$/);
  assert.equal(fmtUsd(1.5, "en"), "$1.50");
  assert.equal(fmtNumber(1234.56, 1, "de"), "1.234,6");
});

test("Dateiname steht vor dem Ordner und bleibt lesbar", () => {
  const html = renderToStaticMarkup(React.createElement(PathLabel, { path: "src\\views\\chatPanel.ts" }));
  assert.match(html, /lv-path-name">chatPanel\.ts<.*lv-path-dir">src\/views</);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(PathLabel, { path: "README.md" })), /lv-path-dir/);
});

test("Einstellungen sind gruppiert, jede genau einmal, mit passenden Beschriftungen", () => {
  const groups = pkg.contributes.configuration as { title: string; properties: Record<string, { enum?: string[]; enumItemLabels?: string[]; enumDescriptions?: string[] }> }[];
  assert.equal(groups.length, 5);
  const ids = groups.flatMap((g) => Object.keys(g.properties));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 31);
  for (const g of groups) for (const [id, p] of Object.entries(g.properties)) {
    if (p.enumItemLabels) assert.equal(p.enumItemLabels.length, p.enum!.length, id);
    if (p.enumDescriptions) assert.equal(p.enumDescriptions.length, p.enum!.length, id);
  }
  const nls = JSON.parse(fs.readFileSync(path.join(root, "package.nls.json"), "utf8"));
  const used = [...JSON.stringify(pkg).matchAll(/"%([\w.-]+)%"/g)].map((m) => m[1]);
  assert.deepEqual(used.filter((k) => !(k in nls)), []);
});

type A = { path?: string; name: string };
const file = (name: string, p = `/${name}.md`): drafts.Draft<A> => ({ key: p, path: p, value: { path: p, name }, base: JSON.stringify({ path: p, name }) });

test("Studio: Wechseln behält ungespeicherte Änderungen", () => {
  let s: drafts.DraftState<A> = drafts.openDraft({ cur: null, kept: [] }, file("a"));
  s = { ...s, cur: { ...s.cur!, value: { ...s.cur!.value, name: "geändert" } } };
  s = drafts.openDraft(s, file("b"));
  assert.equal(s.cur!.value.name, "b");
  assert.equal(s.kept.length, 1);
  s = drafts.openDraft(s, file("a"));
  assert.equal(s.cur!.value.name, "geändert");
  assert.equal(s.kept.length, 0, "unverändertes b wird nicht aufgehoben");
});

test("Studio: Speichern und neue Liste vom Host verlieren nichts", () => {
  const neu: drafts.Draft<A> = { key: "new:1", value: { name: "x" }, base: "" };
  let s: drafts.DraftState<A> = drafts.openDraft({ cur: neu, kept: [] }, file("b"));
  assert.equal(s.kept.length, 1);
  s = drafts.markSaved(s, "new:1", "/x.md", { name: "x" });
  assert.equal(s.kept.length, 0, "gespeichert, also kein Entwurf mehr");
  s = drafts.syncDrafts(s, [{ path: "/b.md", name: "b neu" }]);
  assert.equal(s.cur!.value.name, "b neu", "unverändert: neuer Stand von der Platte");
  s = { cur: { ...s.cur!, value: { path: "/b.md", name: "mein Text" } }, kept: [] };
  s = drafts.syncDrafts(s, [{ path: "/b.md", name: "von außen" }]);
  assert.equal(s.cur!.value.name, "mein Text", "eigene Änderung bleibt");
  assert.equal(drafts.syncDrafts(s, []).cur, null, "gelöschte Datei fällt weg");
});
