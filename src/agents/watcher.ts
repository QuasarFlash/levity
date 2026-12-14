// Beobachtet den Agenten-Baum einer Sitzung (fs.watch + gedrosseltes Fallback-Polling mit Hysterese).
import fs from "node:fs";
import path from "node:path";
import type { AgentNode, AgentSupport, SwarmState } from "../shared/protocol";
import { agentSupport, checkLayout } from "./brainCompat";
import { BrainReader } from "./brain";
import { readSwarm, swarmKey } from "./swarm";
import type { AgentDefinitions } from "./definitions";

const FAST_MS = 1000;
const SLOW_MS = 5000;
const IDLE_MS = 12_000;
const UNKNOWN_HYSTERESIS = 3;

export class AgentWatcher {
  private timer?: NodeJS.Timeout;
  private pokeTimer?: NodeJS.Timeout;
  private fsWatcher?: fs.FSWatcher;
  private last = "";
  private nodes: AgentNode[] = [];
  private swarm: SwarmState | null = null;
  private lastSwarm = "";
  private readErrors = 0;
  private unknownStreak = 0;
  private idleTicks = 0;
  private support?: AgentSupport;
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly reader: BrainReader,
    private readonly defs: AgentDefinitions,
    private readonly status: () => { busy: boolean; title: string },
    private readonly onChange: (nodes: AgentNode[]) => void,
    private readonly log: (s: string) => void,
    private readonly decorate: (nodes: AgentNode[]) => void = () => {},
    private readonly onSwarm: (swarm: SwarmState | null) => void = () => {},
    private readonly agyVersion: () => string | undefined = () => undefined,
    private readonly onSupport: (support: AgentSupport) => void = () => {},
  ) {
    this.attachFsWatch();
    this.tick();
  }

  get current(): AgentNode[] { return this.nodes; }
  get runningSubagents(): number { return this.nodes.filter((n) => n.parentId && n.state === "running").length; }
  get currentSwarm(): SwarmState | null { return this.swarm; }
  get currentSupport(): AgentSupport | undefined { return this.support; }

  private attachFsWatch(): void {
    if (this.disposed || this.fsWatcher) return;
    const sysDir = path.join(this.reader.root, this.sessionId, ".system_generated");
    if (!fs.existsSync(sysDir)) return;
    try {
      this.fsWatcher = fs.watch(sysDir, { recursive: process.platform === "win32" || process.platform === "darwin" }, () => {
        if (this.disposed || this.pokeTimer) return;
        this.pokeTimer = setTimeout(() => {
          this.pokeTimer = undefined;
          this.poke();
        }, 250);
      });
      this.fsWatcher.on("error", () => {
        try { this.fsWatcher?.close(); } catch { /* ignore */ }
        this.fsWatcher = undefined;
      });
    } catch {
      this.fsWatcher = undefined;
    }
  }

  private setSupport(s: AgentSupport): void {
    if (this.support && this.support.status === s.status && this.support.reason === s.reason && this.support.agyVersion === s.agyVersion) return;
    this.support = s;
    if (s.status === "unavailable") this.log(`[agents] brain folder not usable with agy ${s.agyVersion ?? "?"}: ${s.reason ?? ""}`);
    this.onSupport(s);
  }

  /** Sofort neu lesen (z. B. nach einem invoke_subagent-Aufruf). */
  poke(): void {
    if (this.disposed) return;
    this.idleTicks = 0;
    if (this.timer) clearTimeout(this.timer);
    this.tick();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.pokeTimer) clearTimeout(this.pokeTimer);
    try { this.fsWatcher?.close(); } catch { /* ignore */ }
    this.fsWatcher = undefined;
    // Gecachte Transcripts und Nachrichten für diese Sitzung + Unteragenten freigeben
    const ids = new Set<string>([this.sessionId, ...this.nodes.map((n) => n.id)]);
    this.reader.evict(ids);
  }

  private tick(): void {
    if (this.disposed) return;
    if (!this.fsWatcher) this.attachFsWatch();
    const { busy, title } = this.status();
    // Undokumentierte Struktur: erst prüfen, mit Hysterese gegen flackernde Teil-Writes.
    let layout: { layout: string; reason?: string; transient?: boolean };
    try { layout = checkLayout(this.reader.root, this.sessionId); } catch (e) { layout = { layout: "unknown", reason: String(e) }; }
    if (layout.layout === "unknown") {
      this.unknownStreak++;
    } else if (!layout.transient) {
      this.unknownStreak = 0;
    }
    const effectiveLayout = layout.layout === "unknown" && this.unknownStreak < UNKNOWN_HYSTERESIS
      ? { layout: "ok" }
      : layout;
    const nextSupport = agentSupport(this.agyVersion(), effectiveLayout, this.readErrors);
    this.setSupport(nextSupport);
    if (effectiveLayout.layout === "unknown") {
      if (this.nodes.length) { this.nodes = []; this.last = ""; this.onChange([]); }
      if (this.swarm) { this.swarm = null; this.lastSwarm = ""; this.onSwarm(null); }
      this.timer = setTimeout(() => this.tick(), SLOW_MS);
      return;
    }
    let changed = false;
    try {
      const nodes = this.reader.readTree(this.sessionId, { rootBusy: busy, rootTitle: title });
      for (const n of nodes) n.definition = this.defs.definitionFor(n.typeName);
      this.decorate(nodes);
      const key = JSON.stringify(nodes.map((n) => [n.id, n.state, n.stepCount, n.messages.length, n.tokens.output, n.role, n.model, n.replacedBy?.id]));
      this.nodes = nodes;
      if (this.reader.lastReadErrors > 0) this.readErrors++;
      else {
        const hadErrors = this.readErrors >= 3;
        this.readErrors = 0;
        if (hadErrors) this.setSupport(agentSupport(this.agyVersion(), effectiveLayout, 0));
      }
      if (key !== this.last) {
        this.last = key;
        changed = true;
        this.onChange(nodes);
      }
    } catch (e) {
      this.readErrors++;
      this.log(`[agents] ${String(e)}`);
    }
    try {
      const swarm = readSwarm(this.reader.root, this.sessionId);
      const key = swarmKey(swarm);
      this.swarm = swarm;
      if (key !== this.lastSwarm) {
        this.lastSwarm = key;
        changed = true;
        this.onSwarm(swarm);
      }
    } catch (e) {
      this.readErrors++;
      this.log(`[swarm] ${String(e)}`);
    }
    const active = busy || this.nodes.some((n) => n.parentId && n.state === "running") || !!this.swarm?.members.some((m) => m.activity === "working");
    if (active || changed) this.idleTicks = 0;
    else this.idleTicks++;
    const nextDelay = active ? FAST_MS : this.idleTicks >= 3 ? IDLE_MS : SLOW_MS;
    this.timer = setTimeout(() => this.tick(), nextDelay);
  }
}
