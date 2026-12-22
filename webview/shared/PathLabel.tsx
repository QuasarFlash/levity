// Pfad so zeigen, dass der Dateiname immer lesbar bleibt: Name zuerst, Ordner gedämpft dahinter.
export function PathLabel({ path }: { path: string }) {
  const p = path.replace(/\\/g, "/");
  const cut = p.lastIndexOf("/");
  return <span className="lv-path"><span className="lv-path-name">{p.slice(cut + 1)}</span>{cut > 0 && <span className="lv-path-dir">{p.slice(0, cut)}</span>}</span>;
}
