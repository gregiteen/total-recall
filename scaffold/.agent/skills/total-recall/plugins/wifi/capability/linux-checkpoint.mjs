import { WifiError, defaultRunner, validateInterfaceName } from "./validate.mjs";

const nm = "org.freedesktop.NetworkManager";
const nmPath = "/org/freedesktop/NetworkManager";
const devicePath = /^\/org\/freedesktop\/NetworkManager\/Devices\/\d+$/;
const checkpointPath = /^\/org\/freedesktop\/NetworkManager\/Checkpoint\/\d+$/;
const timeoutSeconds = 90;

async function call(runner, destination, object, iface, method, ...args) {
  const res = await runner("busctl", ["--system", "--no-ask-password", "--timeout=5s",
    "call", destination, object, iface, method, ...args], { timeoutMs: 6500 });
  return String(res.stdout).trim();
}

function readPath(text, regex) {
  const value = /^o "([^"]+)"$/.exec(text)?.[1];
  if (!value || !regex.test(value)) throw new Error("Invalid D-Bus object path");
  return value;
}

async function owner(runner) {
  const value = await call(runner, "org.freedesktop.DBus", "/org/freedesktop/DBus",
    "org.freedesktop.DBus", "GetNameOwner", "s", nm);
  const name = /^s "(:\d+\.\d+)"$/.exec(value)?.[1];
  if (!name) throw new Error("NetworkManager owner could not be verified");
  return name;
}

// A rollback-only drill for a single already-resolved Wi-Fi device. Never destroys
// a checkpoint, commits a change, or grants remote mutation authority.
export async function runLinuxRollbackDrill({ interface: iface, runner = defaultRunner,
  observeProfile, activate, expectedProfile, clock = () => performance.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const name = validateInterfaceName(iface);
  if (!name || typeof observeProfile !== "function" || typeof activate !== "function" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(expectedProfile)) {
    throw new WifiError("RECOVERY_SCOPE_INVALID", "Rollback drill requires one Wi-Fi interface and exact saved profile.");
  }
  let before, destination, device, checkpoint;
  const start = clock();
  try {
    before = await observeProfile();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(before) || before === expectedProfile) {
      throw new Error("An active, distinct baseline profile is required");
    }
    destination = await owner(runner);
    device = readPath(await call(runner, destination, nmPath, nm, "GetDeviceByIpIface", "s", name), devicePath);
    // Exactly one device, nonzero daemon timeout, zero flags: refuse overlapping checkpoints.
    checkpoint = readPath(await call(runner, destination, nmPath, nm, "CheckpointCreate",
      "aouu", "1", device, String(timeoutSeconds), "0"), checkpointPath);
  } catch {
    throw new WifiError("CHECKPOINT_UNAVAILABLE", "Could not establish a scoped, timed NetworkManager checkpoint. No activation attempted.");
  }
  let changed = false;
  try {
    if (clock() - start < 15000 && await owner(runner) === destination &&
        await observeProfile() === before && clock() - start < 25000) {
      await activate();
      changed = await observeProfile() === expectedProfile;
    }
  } catch {
    // Do not leak credentials or OS diagnostics. Rollback runs on every path.
  }
  let nativeRollback = false;
  try {
    const reply = await call(runner, destination, nmPath, nm, "CheckpointRollback", "o", checkpoint);
    nativeRollback = reply === 'a{su} 1 "' + device + '" 0';
  } catch {
    // A daemon-owned automatic rollback remains armed if the call did not arrive.
  }
  let restored = false;
  if (nativeRollback) {
    try {
      for (let i = 0; i < 6; i++) {
        if (await owner(runner) !== destination) break;
        if (await observeProfile() === before) { restored = true; break; }
        if (i < 5) await sleep(500);
      }
    } catch { /* fail closed */ }
  }
  if (!nativeRollback || !restored) throw new WifiError("ROLLBACK_UNVERIFIED",
    "Native rollback or baseline association was not verified; automatic recovery may still be pending.");
  if (!changed) throw new WifiError("DRILL_CHANGE_UNVERIFIED",
    "Baseline profile restored, but the requested test association was not verified.");
  return { ok: true, platform: "linux", interface: name, action: "recovery-drill",
    verification: "checkpoint-rollback-and-profile-readback", restored: true,
    automaticRollbackSeconds: timeoutSeconds, independentRecovery: "unverified",
    remoteDisruptiveAllowed: false, observedAt: new Date().toISOString() };
}
