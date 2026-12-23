// Pure helpers for OS-level Right-Drawer docking of the Gemini (Web) app window.
// VS Code stays untouched; the frameless Chromium app window docks flush to the right edge
// of the current monitor's work area. Strictly window geometry & focus only — never reads,
// scrapes, or controls the web page itself.

export interface DockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/** Computes the right-edge drawer bounds for the Gemini (Web) app window inside a monitor's work area. */
export function computeDrawerRect(workArea: DockRect): DockRect | undefined {
  const { x, y, width, height } = workArea;
  if (width < 600 || height < 400) return undefined;
  const geminiW = clamp(Math.round(width * 0.38), 420, Math.round(width * 0.48));
  return { x: x + (width - geminiW), y, width: geminiW, height };
}

/**
 * Builds a self-contained PowerShell script using Win32 user32.dll to locate the Gemini (Web)
 * Chromium app window, dock it flush to the right edge of VS Code's monitor, and bring it to front.
 * Uses only validated boolean/integer literals — zero user string interpolation.
 */
export function buildWindowsDrawerScript(opts: {
  focusOnly: boolean;
  waitMs?: number;
  /** Ein neues Fenster wurde gerade gestartet: nicht ein älteres Gemini-Fenster andocken. */
  newWindow?: boolean;
}): string {
  const focusOnly = opts.focusOnly ? "$true" : "$false";
  const newWindow = opts.newWindow ? "$true" : "$false";
  const waitMs = Math.max(0, Math.min(8000, Math.round(opts.waitMs ?? (opts.focusOnly ? 0 : 4500))));
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class LevityWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int X, int Y, int cx, int cy, uint flags);

  static string ProcName(uint pid) {
    try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); }
    catch { return ""; }
  }
  static string TitleOf(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 1);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static IntPtr FindWindowBy(string[] procs, string titleNeedle, bool preferForeground) {
    var set = new HashSet<string>(procs, StringComparer.OrdinalIgnoreCase);
    if (preferForeground) {
      var fg = GetForegroundWindow();
      if (fg != IntPtr.Zero && IsWindowVisible(fg)) {
        uint fpid; GetWindowThreadProcessId(fg, out fpid);
        if (set.Contains(ProcName(fpid))) return fg;
      }
    }
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, _) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!set.Contains(ProcName(pid))) return true;
      var t = TitleOf(h);
      if (string.IsNullOrEmpty(t)) return true;
      // App-Fenster tragen nur den Seitentitel; normale Browserfenster enden auf den Browsernamen
      if (titleNeedle != null && System.Text.RegularExpressions.Regex.IsMatch(t, "[-\\u2013\\u2014] (Google Chrome|Microsoft.? Edge|Brave|Chromium|Vivaldi)$")) return true;
      if (titleNeedle == null || t.IndexOf(titleNeedle, StringComparison.OrdinalIgnoreCase) >= 0) {
        found = h;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$browsers = @('chrome','msedge','brave','chromium','vivaldi')
$editors = @('Code','Code - Insiders','Cursor','VSCodium','Windsurf')
$focusOnly = ${focusOnly}
$newWindow = ${newWindow}
$deadline = [DateTime]::UtcNow.AddMilliseconds(${waitMs})
$gem = [IntPtr]::Zero
do {
  $gem = [LevityWin]::FindWindowBy($browsers, 'Gemini', $false)
  # Das neue Fenster liegt ganz vorne; am Ende der Wartezeit gilt das oberste Gemini-Fenster
  if ($gem -ne [IntPtr]::Zero -and (-not $newWindow -or $gem -eq [LevityWin]::GetForegroundWindow())) { break }
  if ($focusOnly -or [DateTime]::UtcNow -ge $deadline) { break }
  Start-Sleep -Milliseconds 200
} while ($true)
if ($gem -eq [IntPtr]::Zero) { Write-Output 'NOT_FOUND'; exit 0 }
if ([LevityWin]::IsIconic($gem)) { [void][LevityWin]::ShowWindow($gem, 9) }
if (-not $focusOnly) {
  $vs = [LevityWin]::FindWindowBy($editors, $null, $true)
  $screen = if ($vs -ne [IntPtr]::Zero) { [System.Windows.Forms.Screen]::FromHandle($vs) } else { [System.Windows.Forms.Screen]::FromHandle($gem) }
  $wa = $screen.WorkingArea
  $gemW = [Math]::Max(420, [Math]::Min([int][Math]::Round($wa.Width * 0.48), [int][Math]::Round($wa.Width * 0.38)))
  [void][LevityWin]::ShowWindow($gem, 9)
  [void][LevityWin]::SetWindowPos($gem, [IntPtr]::Zero, ($wa.X + $wa.Width - $gemW), $wa.Y, $gemW, $wa.Height, 0x0004)
}
[void][LevityWin]::SetForegroundWindow($gem)
Write-Output 'OK'
`.trim();
}

/** Builds a safe AppleScript snippet for macOS right-drawer docking & focus (no user string interpolation). */
export function buildMacDrawerScript(opts: { focusOnly: boolean }): string {
  const focusOnly = opts.focusOnly ? "true" : "false";
  return `
set targetApps to {"Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium", "Vivaldi"}
set focusOnly to ${focusOnly}
tell application "Finder"
  set db to bounds of window of desktop
  set sx to item 1 of db
  set sy to item 2 of db
  set sw to (item 3 of db) - sx
  set sh to (item 4 of db) - sy
end tell
repeat with appName in targetApps
  try
    tell application "System Events"
      if exists process appName then
        tell process appName
          repeat with w in windows
            if name of w contains "Gemini" then
              if not focusOnly then
                set gw to round (sw * 0.38)
                if gw < 420 then set gw to 420
                set position of w to {sx + sw - gw, sy + 25}
                set size of w to {gw, sh - 25}
              end if
              set frontmost to true
              perform action "AXRaise" of w
              return "OK"
            end if
          end repeat
        end tell
      end if
    end tell
  end try
end repeat
return "NOT_FOUND"
`.trim();
}
