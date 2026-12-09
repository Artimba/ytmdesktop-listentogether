import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import electronSquirrelStartup from "electron-squirrel-startup";

/**
 * Handles Windows Squirrel installer/updater lifecycle events and configures
 * Windows Firewall rules for the bundled `tailcat.exe` binary.
 * Returns `true` when Squirrel startup handled the launch and called `app.exit()`.
 */
export function handleSquirrelStartup(): boolean {
  if (!electronSquirrelStartup) {
    return false;
  }

  if (
    process.platform === "win32" &&
    (process.argv.includes("--squirrel-install") ||
      process.argv.includes("--squirrel-updated"))
  ) {
    try {
      const tailcatExe = path.join(process.resourcesPath ?? "", "tailcat.exe");
      if (fs.existsSync(tailcatExe)) {
        const escapedPath = tailcatExe.replace(/'/g, "''");
        const innerScript = [
          `Unblock-File -LiteralPath '${escapedPath}' -ErrorAction SilentlyContinue`,
          `Remove-NetFirewallRule -DisplayName 'YTMD Tailcat (In)','YTMD Tailcat (Out)' -ErrorAction SilentlyContinue`,
          `New-NetFirewallRule -DisplayName 'YTMD Tailcat (In)' -Direction Inbound -Program '${escapedPath}' -Action Allow -Profile Any -ErrorAction SilentlyContinue | Out-Null`,
          `New-NetFirewallRule -DisplayName 'YTMD Tailcat (Out)' -Direction Outbound -Program '${escapedPath}' -Action Allow -Profile Any -ErrorAction SilentlyContinue | Out-Null`,
        ].join("; ");
        const encoded = Buffer.from(innerScript, "utf16le").toString("base64");
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'`,
          ],
          { timeout: 30_000, windowsHide: true, stdio: "ignore" },
        );
      }
    } catch {
      // User cancelled UAC prompt or elevation unavailable; continue setup cleanly.
    }
  }

  app.exit();
  return true;
}
