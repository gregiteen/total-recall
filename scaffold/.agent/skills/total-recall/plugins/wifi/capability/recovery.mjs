import { defaultRunner } from "./validate.mjs";

// A read-only capability check is not proof that a disconnected host recovers.
export async function assessRecovery(status, { runner = defaultRunner } = {}) {
  const report = {
    ok: true, platform: status.platform, interface: status.interface,
    observedAt: new Date().toISOString(),
    independentRecovery: "unverified",
    remoteDisruptiveAllowed: false,
    checkpoint: { state: "unsupported", permission: "unknown", scope: null },
    required: ["operation-bound recovery proof", "target-local rollback independent of the management connection", "verified native recovery drill"],
  };
  if (status.platform !== "linux") {
    report.reason = "No verified macOS independent rollback provider is configured.";
    return report;
  }
  report.checkpoint.scope = "selected-networkmanager-devices";
  report.checkpoint.state = "unknown";
  try {
    const version = await runner("nmcli", ["--version"], { timeoutMs: 5000 });
    const match = String(version.stdout).match(/\bversion\s+(\d+\.\d+(?:\.\d+)?)/i);
    if (match) report.checkpoint.networkManagerVersion = match[1];
    // NetworkManager reports permission to create and roll back checkpoints.
    // Neither a yes permission nor an installed version proves rollback works.
    const result = await runner("nmcli", ["-t", "-f", "PERMISSION,VALUE", "general", "permissions"], { timeoutMs: 5000 });
    const rows = String(result.stdout).split(/\r?\n/).filter(line =>
      /^org\.freedesktop\.NetworkManager\.checkpoint-rollback:/.test(line));
    const permission = rows.length === 1 ? rows[0].split(":").at(-1).trim() : "unknown";
    report.checkpoint.permission = ["yes", "auth", "no"].includes(permission) ? permission : "unknown";
    report.checkpoint.state = permission === "yes" ? "candidate" :
      permission === "auth" ? "authorization-required" : permission === "no" ? "denied" : "unknown";
    report.reason = "NetworkManager checkpoint permission is not an independent recovery proof; radio-off and profile deletion are not authorized.";
  } catch {
    report.reason = "NetworkManager checkpoint prerequisites could not be verified.";
  }
  return report;
}
