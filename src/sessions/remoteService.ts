// Domänen-Service für agy Remote Control (Status, Start, sicherer Stopp mit PID-Identitätsprüfung).
import * as vscode from "vscode";
import path from "node:path";
import type { RemoteControlInfo } from "../shared/protocol";
import type { AgyLocation } from "../agy/locator";
import { daemonPid, parseRemoteStatus, runRemote } from "../agy/remote";
import { REMOTE_CONTROL_URL } from "../shared/links";
import { isAgyProcess } from "../util/security";
import { tr } from "../l10n";

export interface RemoteServiceDeps {
  resolveAgy: (force?: boolean) => Promise<AgyLocation | undefined>;
  currentAgy: () => AgyLocation | undefined;
  needsLogin: () => boolean;
  brainRoot: () => string;
  output: vscode.LogOutputChannel;
  onChange: () => void;
}

export class RemoteControlService {
  private state?: RemoteControlInfo;

  constructor(private readonly deps: RemoteServiceDeps) {}

  get info(): RemoteControlInfo | undefined { return this.state; }

  async refresh(): Promise<void> {
    const agy = this.deps.currentAgy();
    if (!agy || this.deps.needsLogin()) { this.state = undefined; return; }
    try {
      const info = parseRemoteStatus(await runRemote(agy.path, ["status"], 20_000));
      // Mit --session gestartet: status sagt „not registered“, der Dienst läuft aber
      if (info.status !== "running" && daemonPid(path.dirname(this.deps.brainRoot()))) info.status = "running";
      this.state = info;
    } catch (e) {
      this.state = { status: "unknown", error: e instanceof Error ? e.message : String(e) };
    }
    this.deps.onChange();
  }

  async control(action: "start" | "stop"): Promise<void> {
    const agy = await this.deps.resolveAgy();
    if (!agy) return;
    if (action === "start") {
      const ok = tr("Connect");
      const detail = tr("Antigravity starts a background service that connects this computer to Antigravity Remote Control. Then open antigravity.google.com in any browser – also on your phone –, sign in with the same Google account as Antigravity and pick this computer. The service keeps running when you close VS Code, until you click Stop here or sign out of your computer.");
      if (await vscode.window.showInformationMessage(tr("Continue your sessions in the browser?"), { modal: true, detail }, ok) !== ok) return;
    }
    this.state = { ...(this.state ?? { status: "unknown" }), busy: true, error: undefined };
    this.deps.onChange();
    try {
      const out = await runRemote(agy.path, action === "start" ? ["start", "--session"] : ["stop"]);
      this.deps.output.info(`[remote-control] ${action}: ${out}`);
      if (action === "stop") {
        // `stop` meldet nur den registrierten Dienst ab; einen mit --session gestarteten nur nach PID-Identitätsprüfung beenden
        const pid = daemonPid(path.dirname(this.deps.brainRoot()));
        if (pid) {
          if (await isAgyProcess(pid)) {
            try { process.kill(pid); this.deps.output.info(`[remote-control] stopped daemon pid ${pid}`); }
            catch (e) { this.deps.output.warn(`[remote-control] could not stop pid ${pid}: ${e instanceof Error ? e.message : String(e)}`); }
          } else {
            this.deps.output.warn(`[remote-control] refused to kill pid ${pid}: process is not agy`);
          }
        }
      }
    } catch (e) {
      this.state = { ...(this.state ?? { status: "unknown" }), busy: false, error: e instanceof Error ? e.message : String(e) };
      this.deps.onChange();
      return;
    }
    await this.refresh();
    if (action === "start" && this.state?.status === "running") {
      const open = tr("Open antigravity.google.com");
      const msg = tr("Remote Control is on. Open antigravity.google.com, sign in with the same Google account and pick this computer.");
      if (await vscode.window.showInformationMessage(msg, open) === open) await vscode.env.openExternal(vscode.Uri.parse(REMOTE_CONTROL_URL));
    }
  }
}
