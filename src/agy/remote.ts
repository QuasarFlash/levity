// agy remote-control: Sitzungen dieses Rechners am Handy oder im Web weiterführen.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RemoteControlInfo } from "../shared/protocol";

/** Wertet die Ausgabe von `agy remote-control status` aus. */
export function parseRemoteStatus(text: string): RemoteControlInfo {
  const status = /Daemon status:\s*(.+)/i.exec(text)?.[1].trim().toLowerCase() ?? "";
  // „km-pc-hidden-vapor (find it at https://antigravity.google.com)“ → nur der Name
  const instance = /Instance name:\s*(.+)/i.exec(text)?.[1].replace(/\s*\(.*\)\s*$/, "").trim();
  const state: RemoteControlInfo["status"] = /not registered|unregistered/.test(status) ? "unregistered"
    : /stopped|inactive|not (?:running|active|started|connected)|disconnected/.test(status) ? "stopped"
    : /running|active|started|connected/.test(status) ? "running" : "unknown";
  return { status: state, instance: instance && !/not assigned/i.test(instance) ? instance : undefined, text: text.trim() };
}

export function runRemote(agyPath: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(agyPath, ["remote-control", ...args], {
      timeout: timeoutMs, windowsHide: true, env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", NO_COLOR: "1" },
    }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`.trim();
      if (err) reject(new Error(out || err.message)); else resolve(out);
    });
  });
}

/** PID-Datei des Hintergrunddienstes (liegt im agy-Datenordner neben brain/). */
export const daemonPidFile = (appDir: string) => path.join(appDir, "antigravity-cli-daemon.pid");

/**
 * Läuft der Dienst? `status` kennt nur den beim Systemstart registrierten Dienst und meldet einen mit
 * `start --session` gestarteten als „not registered“ – deshalb zusätzlich PID-Datei und Prozess prüfen.
 */
export function daemonPid(appDir: string, alive: (pid: number) => boolean = processAlive): number | undefined {
  try {
    const pid = Number(fs.readFileSync(daemonPidFile(appDir), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined;
  } catch { return undefined; }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}
