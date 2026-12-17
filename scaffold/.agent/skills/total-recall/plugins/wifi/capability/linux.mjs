import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import path from "node:path";
import { runLinuxRollbackDrill } from "./linux-checkpoint.mjs";
import {
  WifiError,
  defaultRunner,
  validateInterfaceName,
  validateSsid,
} from "./validate.mjs";

function splitNmcliTerseLine(line) {
  const fields = [];
  let current = "";
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === ":") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseNmcliDeviceStatus(output) {
  const devices = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [device, type, state, connection] = splitNmcliTerseLine(line);
    devices.push({
      device,
      type,
      state,
      connection: connection && connection !== "--" ? connection : null,
    });
  }
  return devices;
}

export function parseNmcliWifiList(output) {
  const networks = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [inUse, ssid, bssid, chan, freq, rate, signal, security] = splitNmcliTerseLine(line);
    const freqNum = freq ? Number(String(freq).replace(/[^0-9.]/g, "")) : null;
    const band = freqNum ? (freqNum >= 5925 ? "6GHz" : freqNum >= 4900 ? "5GHz" : "2GHz") : null;
    networks.push({
      inUse: inUse === "*",
      ssid: ssid || null,
      redacted: false,
      bssid: bssid || null,
      channel: chan ? Number(chan) : null,
      band,
      width: null,
      phyMode: null,
      transmitRateMbps: rate ? Number(String(rate).replace(/[^0-9.]/g, "")) : null,
      signalPercent: signal ? Number(signal) : null,
      security: security && security !== "--" ? security : "OPEN",
    });
  }
  return networks;
}

export function parseNmcliConnections(output) {
  const saved = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, type] = splitNmcliTerseLine(line);
    if (type === "802-11-wireless" && name) {
      saved.push(name);
    }
  }
  return saved;
}

async function runNmcli(args, runner, options = {}) {
  try {
    return await runner("nmcli", args, options);
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new WifiError(
        "NMCLI_MISSING",
        "nmcli is not installed on this Linux host. Install NetworkManager to manage Wi-Fi."
      );
    }
    throw err;
  }
}

async function resolveLinuxInterface(requested, runner, options = {}) {
  const validated = validateInterfaceName(requested);
  const res = await runNmcli(["-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "device", "status"], runner, options);
  const devices = parseNmcliDeviceStatus(res.stdout);
  if (validated) {
    const device = devices.find((d) => d.device === validated && d.type === "wifi");
    if (!device) throw new WifiError("NO_WIFI_INTERFACE", `No Wi-Fi interface named "${validated}".`);
    return device;
  }
  const wifi = devices.find((d) => d.type === "wifi");
  if (!wifi) {
    throw new WifiError("NO_WIFI_INTERFACE", "No Wi-Fi interface found via nmcli.");
  }
  return wifi;
}

// Only assert absence of registered wireless devices in a readable kernel view.
export async function linuxWirelessInventory({ root = "/sys/class", io = fs } = {}) {
  try {
    const net = path.join(root, "net"), phy = path.join(root, "ieee80211");
    const names = (await io.readdir(net)).sort();
    if (!names.length || !names.includes("lo")) return "unknown";
    if ((await io.readdir(phy)).length) return "present";
    for (const name of names) {
      const entries = await io.readdir(path.join(net, name));
      if (entries.includes("wireless") || entries.includes("phy80211")) return "present";
    }
    if (JSON.stringify((await io.readdir(net)).sort()) !== JSON.stringify(names) ||
        (await io.readdir(phy)).length) return "unknown";
    return "not-observed";
  } catch { return "unknown"; }
}

export async function getLinuxStatus(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  let radioRes, iface;
  try {
    radioRes = await runNmcli(["radio", "wifi"], runner);
    iface = await resolveLinuxInterface(options.interface, runner);
  } catch (error) {
    if (!options.interface && ["NMCLI_MISSING", "NO_WIFI_INTERFACE"].includes(error.code) &&
        await linuxWirelessInventory(options.wirelessInventory) === "not-observed") {
      throw new WifiError("WIFI_NOT_APPLICABLE", "No registered Wi-Fi device was observed in the current Linux kernel view.");
    }
    throw error;
  }
  const power = parseLinuxRadioPower(radioRes.stdout);
  const connected = iface.state === "connected";

  let ipv4 = null;
  let router = null;
  let macAddress = null;
  try {
    const showRes = await runNmcli(
      ["-t", "-f", "GENERAL.HWADDR,IP4.ADDRESS,IP4.GATEWAY", "device", "show", iface.device],
      runner
    );
    for (const line of showRes.stdout.split(/\r?\n/)) {
      const [key, ...rest] = splitNmcliTerseLine(line);
      const val = rest.join(":").trim();
      if (key === "GENERAL.HWADDR" && val) macAddress = val;
      if (key?.startsWith("IP4.ADDRESS") && val && !ipv4) ipv4 = val.split("/")[0];
      if (key === "IP4.GATEWAY" && val && val !== "--") router = val;
    }
  } catch {
    // Non-fatal if interface has no IP yet.
  }

  let activeNet = null;
  if (connected) {
    try {
      const listRes = await runNmcli(
        [
          "-t",
          "-f",
          "IN-USE,SSID,BSSID,CHAN,FREQ,RATE,SIGNAL,SECURITY",
          "device",
          "wifi",
          "list",
          "ifname",
          iface.device,
          "--rescan",
          "no",
        ],
        runner
      );
      activeNet = parseNmcliWifiList(listRes.stdout).find((n) => n.inUse) || null;
    } catch {
      // Optional enrichment.
    }
  }

  return {
    ok: true,
    platform: "linux",
    interface: iface.device,
    hardwarePort: "Wi-Fi",
    macAddress,
    power,
    connected,
    ssid: activeNet?.ssid ?? null,
    connectionProfile: iface.connection ?? null,
    ssidRedacted: false,
    bssid: activeNet?.bssid ?? null,
    bssidRedacted: false,
    security: activeNet?.security ?? null,
    channel: activeNet?.channel ?? null,
    band: activeNet?.band ?? null,
    width: null,
    phyMode: null,
    rssiDbm: null,
    signalPercent: activeNet?.signalPercent ?? null,
    noiseDbm: null,
    transmitRateMbps: activeNet?.transmitRateMbps ?? null,
    ipv4,
    router,
    ipv6: null,
    privacyNote: null,
    observedAt,
  };
}

export async function scanLinuxNetworks(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  const iface = await resolveLinuxInterface(options.interface, runner);
  const listRes = await runNmcli(
    [
      "-t",
      "-f",
      "IN-USE,SSID,BSSID,CHAN,FREQ,RATE,SIGNAL,SECURITY",
      "device",
      "wifi",
      "list",
      "ifname",
      iface.device,
      "--rescan",
      "yes",
    ],
    runner,
    { timeoutMs: options.timeoutMs ?? 25000 }
  );
  const networks = parseNmcliWifiList(listRes.stdout);
  return {
    ok: true,
    platform: "linux",
    interface: iface.device,
    count: networks.length,
    redactedCount: 0,
    networks,
    privacyNote: null,
    observedAt,
  };
}

export async function listLinuxPreferred(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  const iface = await resolveLinuxInterface(options.interface, runner);
  const res = await runNmcli(["-t", "-f", "NAME,TYPE", "connection", "show"], runner);
  const preferred = parseNmcliConnections(res.stdout);
  return {
    ok: true,
    platform: "linux",
    interface: iface.device,
    count: preferred.length,
    preferred,
    observedAt,
  };
}

function parseLinuxRadioPower(output) {
  const value = String(output).trim().toLowerCase();
  return value === "enabled" ? "on" : value === "disabled" ? "off" : "unknown";
}

export async function setLinuxPower(state, options = {}) {
  if (state !== "on" && state !== "off") {
    throw new WifiError("INVALID_STATE", `Power state must be "on" or "off", got "${state}".`);
  }
  const runner = options.runner || defaultRunner;
  if (options.interface != null) {
    throw new WifiError("RADIO_SCOPE_MISMATCH", "Linux Wi-Fi radio power applies to all interfaces; omit --interface only if that scope is intended.");
  }
  await runNmcli(["radio", "wifi", state], runner);
  const observed = parseLinuxRadioPower((await runNmcli(["radio", "wifi"], runner)).stdout);
  if (observed !== state) {
    throw new WifiError("POWER_UNVERIFIED", "Linux Wi-Fi radio change was requested but the target state was not verified.");
  }
  return {
    ok: true,
    platform: "linux",
    interface: null,
    scope: "all-wifi-radios",
    verification: "radio-readback",
    power: observed,
    observedAt: new Date().toISOString(),
  };
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const activateHelper = fileURLToPath(new URL("./nmcli-activate.py", import.meta.url));

async function wifiProfiles(runner, options = {}) {
  const res = await runNmcli(["-t", "-f", "UUID,TYPE,DEVICE", "connection", "show"], runner, options);
  return String(res.stdout).split(/\r?\n/).filter(Boolean).map(line => {
    const [uuid, type, device] = splitNmcliTerseLine(line);
    return { uuid, type, device: device && device !== "--" ? device : null };
  }).filter(p => ["802-11-wireless", "wifi"].includes(p.type) && UUID_RE.test(p.uuid));
}

async function resolveWifiProfile(ssid, iface, runner) {
  const matches = [];
  for (const profile of await wifiProfiles(runner)) {
    const result = await runNmcli(["--escape", "no", "--get-values",
      "802-11-wireless.ssid,connection.interface-name,802-11-wireless-security.key-mgmt",
      "connection", "show", "uuid", profile.uuid], runner);
    const fields = String(result.stdout).replace(/\r?\n$/, "").split(/\r?\n/);
    if (fields.length !== 3) throw new WifiError("PROFILE_UNVERIFIED", "Cannot verify Wi-Fi profile settings.");
    const [actualSsid, boundInterface, keyMgmt] = fields;
    if (actualSsid === ssid && (!boundInterface || boundInterface === "--" || boundInterface === iface)) {
      matches.push({ ...profile, keyMgmt, boundInterface });
    }
  }
  if (!matches.length) throw new WifiError("PROFILE_NOT_FOUND", "No matching saved Wi-Fi profile on this interface; provision it locally first.");
  if (matches.length !== 1) throw new WifiError("PROFILE_AMBIGUOUS", "Multiple saved profiles match the SSID; resolve ambiguity before changing Wi-Fi.");
  return matches[0];
}

export async function connectLinuxNetwork(ssid, passphrase, options = {}) {
  if (options.recoveryDrill === true && !validateInterfaceName(options.interface)) {
    throw new WifiError("RECOVERY_SCOPE_INVALID", "Rollback drills require an explicit Wi-Fi interface.");
  }
  const safeSsid = validateSsid(ssid);
  const runner = options.runner || defaultRunner;
  const iface = await resolveLinuxInterface(options.interface, runner);
  const profile = await resolveWifiProfile(safeSsid, iface.device, runner);
  if (passphrase && (!["wpa-psk", "sae"].includes(profile.keyMgmt) || /[\r\n\x00]/.test(passphrase))) {
    throw new WifiError("UNSUPPORTED_CREDENTIAL", "Only single-line WPA personal credentials are supported for saved profiles.");
  }
  if (!passphrase && profile.keyMgmt && profile.keyMgmt !== "--") {
    throw new WifiError("CREDENTIAL_REQUIRED", "A saved secured profile requires an Auth or stdin credential for unattended activation.");
  }
  const activate = async () => {
    // A drill has a short activation window; NetworkManager retains its own longer timeout.
    const timeoutMs = options.recoveryDrill === true ? 25000 : options.timeoutMs ?? 25000;
    if (passphrase) {
      // Python creates a real anonymous OS pipe for nmcli's documented passwd-file reader.
      // Node child pipes can be sockets on Linux and are not reliably reopenable as /dev/stdin.
      await runner("python3", [activateHelper, profile.uuid, iface.device], {
        input: passphrase, timeoutMs,
      });
    } else {
      await runNmcli([...(options.recoveryDrill === true ? ["--wait", "20"] : []),
        "connection", "up", "uuid", profile.uuid, "ifname", iface.device], runner, { timeoutMs });
    }
  };
  if (options.recoveryDrill === true) {
    return runLinuxRollbackDrill({
      interface: iface.device, runner, expectedProfile: profile.uuid, activate,
      observeProfile: async () => {
        const active = (await wifiProfiles(runner, { timeoutMs: 3000 })).filter(p => p.device === iface.device);
        const observed = await resolveLinuxInterface(iface.device, runner, { timeoutMs: 3000 });
        return observed.state === "connected" && active.length === 1 ? active[0].uuid : null;
      }
    });
  }
  try { await activate(); } catch {
    throw new WifiError("CONNECT_FAILED", "NetworkManager activation failed or the secure helper is unavailable; no credential output is exposed.");
  }
  const active = (await wifiProfiles(runner)).find(p => p.uuid === profile.uuid && p.device === iface.device);
  if (!active) throw new WifiError("CONNECT_UNVERIFIED", "Activation returned but the requested profile was not observed on the interface.");
  return { ok: true, platform: "linux", interface: iface.device, ssid: safeSsid,
    action: "connect", verification: "active-profile", observedAt: new Date().toISOString() };
}

export async function forgetLinuxNetwork(ssid, options = {}) {
  const safeSsid = validateSsid(ssid);
  const runner = options.runner || defaultRunner;
  const iface = await resolveLinuxInterface(options.interface, runner);
  const profile = await resolveWifiProfile(safeSsid, iface.device, runner);
  if (profile.device) throw new WifiError("PROFILE_ACTIVE", "Refusing to remove an active Wi-Fi profile.");
  try {
    await runNmcli(["connection", "delete", "uuid", profile.uuid], runner);
  } catch {
    throw new WifiError("FORGET_FAILED", "NetworkManager could not remove the verified Wi-Fi profile.");
  }
  if ((await wifiProfiles(runner)).some(p => p.uuid === profile.uuid)) {
    throw new WifiError("FORGET_UNVERIFIED", "The profile remains after the deletion command.");
  }
  return { ok: true, platform: "linux", interface: iface.device, ssid: safeSsid,
    action: "forget", verification: "profile-absent", observedAt: new Date().toISOString() };
}
