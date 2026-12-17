import { verifyMacHelper } from "./mac-helper.mjs";
import {
  WifiError,
  defaultRunner,
  validateInterfaceName,
  validateSsid,
} from "./validate.mjs";

const REDACTED_MARKER = "<redacted>";

export function parseMacHardwarePorts(output) {
  const ports = [];
  const blocks = String(output || "").split(/\n\s*\n/);
  for (const block of blocks) {
    const portMatch = block.match(/Hardware Port:\s*(.+)/);
    const deviceMatch = block.match(/Device:\s*(\S+)/);
    const macMatch = block.match(/Ethernet Address:\s*(\S+)/);
    if (portMatch && deviceMatch) {
      ports.push({
        hardwarePort: portMatch[1].trim(),
        device: deviceMatch[1].trim(),
        macAddress: macMatch ? macMatch[1].trim() : null,
      });
    }
  }
  return ports;
}

export function parseMacIpconfigSummary(output) {
  const text = String(output || "");
  const getSimple = (key) => {
    const match = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
    return match ? match[1].trim() : null;
  };

  const linkStatusRaw = getSimple("LinkStatusActive");
  const connected = linkStatusRaw?.toUpperCase() === "TRUE" ? true : linkStatusRaw?.toUpperCase() === "FALSE" ? false : null;
  const rawSsid = getSimple("SSID");
  const rawBssid = getSimple("BSSID");
  const security = getSimple("Security");
  const interfaceType = getSimple("InterfaceType");

  let ipv4 = null;
  const ipv4Block = text.match(/IPv4\s*:\s*<array>[\s\S]*?Addresses\s*:\s*<array>\s*\{\s*0\s*:\s*([0-9.]+)/);
  if (ipv4Block) {
    ipv4 = ipv4Block[1].trim();
  }

  let router = null;
  const routerMatch = text.match(/\bsiaddr\s*=\s*([0-9.]+)/);
  if (routerMatch && routerMatch[1] !== "0.0.0.0") {
    router = routerMatch[1].trim();
  }

  let ipv6 = null;
  const ipv6Match = text.match(/StatefulAddress\s*:\s*([0-9a-fA-F:]+)/);
  if (ipv6Match) {
    ipv6 = ipv6Match[1].trim();
  }

  const ssidRedacted = rawSsid === REDACTED_MARKER;
  const bssidRedacted = rawBssid === REDACTED_MARKER;

  return {
    connected,
    interfaceType,
    ssid: rawSsid && !ssidRedacted ? rawSsid : null,
    ssidRedacted,
    bssid: rawBssid && !bssidRedacted ? rawBssid : null,
    bssidRedacted,
    security: security || null,
    ipv4,
    router,
    ipv6,
  };
}

function parseChannelInfo(rawChannel) {
  if (!rawChannel || typeof rawChannel !== "string") {
    return { channel: null, band: null, width: null, raw: null };
  }
  const numMatch = rawChannel.match(/^(\d+)/);
  const bandMatch = rawChannel.match(/\(([^,)]+)/);
  const widthMatch = rawChannel.match(/,\s*([^)]+)\)/);
  return {
    channel: numMatch ? Number(numMatch[1]) : null,
    band: bandMatch ? bandMatch[1].trim() : null,
    width: widthMatch ? widthMatch[1].trim() : null,
    raw: rawChannel.trim(),
  };
}

function normalizeSecurityMode(raw) {
  if (!raw || typeof raw !== "string") return null;
  return raw
    .replace(/^spairport_security_mode_/, "")
    .replace(/^pairport_security_mode_/, "")
    .toUpperCase();
}

export function parseMacAirPortData(jsonText, ifaceName) {
  let parsed;
  try {
    parsed = typeof jsonText === "string" ? JSON.parse(jsonText) : jsonText;
  } catch {
    throw new WifiError("PROFILER_INVALID_OUTPUT", "macOS Wi-Fi profiler returned invalid JSON.");
  }

  const root = parsed?.SPAirPortDataType?.[0];
  const interfaces = root?.spairport_airport_interfaces;
  if (!Array.isArray(interfaces)) {
    throw new WifiError("PROFILER_INVALID_OUTPUT", "macOS Wi-Fi profiler did not report an interface list.");
  }
  const target = ifaceName ? interfaces.find((item) => item._name === ifaceName) : interfaces[0];
  if (!target) {
    throw new WifiError("PROFILER_INTERFACE_MISSING", "macOS Wi-Fi profiler did not report the requested interface.");
  }

  const cur = target.spairport_current_network_information || null;
  let current = null;
  if (cur) {
    const channelInfo = parseChannelInfo(cur.spairport_network_channel);
    const signalNoise = typeof cur.spairport_signal_noise === "string"
      ? cur.spairport_signal_noise.match(/(-?\d+)\s*dBm\s*\/\s*(-?\d+)\s*dBm/)
      : null;
    const rawName = cur._name || null;
    const redacted = rawName === REDACTED_MARKER;
    current = {
      ssid: rawName && !redacted ? rawName : null,
      ssidRedacted: redacted,
      channel: channelInfo.channel,
      band: channelInfo.band,
      width: channelInfo.width,
      phyMode: cur.spairport_network_phymode || null,
      security: normalizeSecurityMode(cur.spairport_security_mode),
      rssiDbm: signalNoise ? Number(signalNoise[1]) : null,
      noiseDbm: signalNoise ? Number(signalNoise[2]) : null,
      transmitRateMbps: cur.spairport_network_rate ? Number(cur.spairport_network_rate) : null,
    };
  }

  const rawNearby = target.spairport_airport_other_local_wireless_networks;
  const scanAvailable = Array.isArray(rawNearby);
  const nearby = (scanAvailable ? rawNearby : []).map((net) => {
    const channelInfo = parseChannelInfo(net.spairport_network_channel);
    const rawName = net._name || null;
    const redacted = !rawName || rawName === REDACTED_MARKER;
    const signalNoise = typeof net.spairport_signal_noise === "string"
      ? net.spairport_signal_noise.match(/(-?\d+)\s*dBm/)
      : null;
    return {
      ssid: redacted ? null : rawName,
      redacted,
      channel: channelInfo.channel,
      band: channelInfo.band,
      width: channelInfo.width,
      phyMode: net.spairport_network_phymode || null,
      security: normalizeSecurityMode(net.spairport_security_mode),
      rssiDbm: signalNoise ? Number(signalNoise[1]) : null,
    };
  });

  return { current, nearby, scanAvailable };
}

export function parseMacPreferredNetworks(output, expectedInterface) {
  const lines = String(output || "").split(/\r?\n/);
  while (lines.at(-1) === "") lines.pop();
  const header = lines.shift() ?? "";
  const match = header.match(/^Preferred networks on ([\w.-]+):$/i);
  const empty = header.match(/^There are no preferred networks on ([\w.-]+)\.$/i);
  if (empty && !lines.length && (!expectedInterface || empty[1] === expectedInterface)) return [];
  if (!match || (expectedInterface && match[1] !== expectedInterface) ||
      lines.some(line => !line.startsWith("\t") || !line.slice(1) || /[\x00-\x1f\x7f]/.test(line.slice(1)))) {
    throw new WifiError("PROFILE_UNVERIFIED", "macOS preferred-network inventory could not be verified.");
  }
  // Strip only the documented list indentation; SSID spaces are significant.
  return lines.map(line => line.slice(1));
}

async function resolveMacWifiPort(requestedInterface, runner) {
  const validated = validateInterfaceName(requestedInterface);
  const { stdout } = await runner("networksetup", ["-listallhardwareports"]);
  const ports = parseMacHardwarePorts(stdout);

  if (validated) {
    const found = ports.find((p) => p.device === validated && /wi-fi|airport/i.test(p.hardwarePort));
    if (!found) throw new WifiError("NO_WIFI_INTERFACE", `No Wi-Fi interface named "${validated}".`);
    return found;
  }

  const wifiPort = ports.find((p) => /wi-fi|airport/i.test(p.hardwarePort));
  if (!wifiPort) {
    throw new WifiError("NO_WIFI_INTERFACE", "No Wi-Fi hardware interface found on this macOS host.");
  }
  return wifiPort;
}

export async function getMacStatus(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  const port = await resolveMacWifiPort(options.interface, runner);

  const powerRes = await runner("networksetup", ["-getairportpower", port.device]);
  const powerMatch = powerRes.stdout.match(/:\s*(On|Off)/i);
  const power = powerMatch ? powerMatch[1].toLowerCase() : "unknown";

  let summary = {
    connected: null,
    ssid: null,
    ssidRedacted: false,
    bssid: null,
    bssidRedacted: false,
    security: null,
    ipv4: null,
    router: null,
    ipv6: null,
  };
  try {
    const summaryRes = await runner("ipconfig", ["getsummary", port.device]);
    summary = parseMacIpconfigSummary(summaryRes.stdout);
  } catch {
    // Interface may be powered off or have no active summary.
  }

  let profilerCurrent = null;
  if (options.includeProfiler !== false) {
    try {
      const profRes = await runner("system_profiler", ["SPAirPortDataType", "-json"], {
        timeoutMs: options.timeoutMs ?? 15000,
      });
      profilerCurrent = parseMacAirPortData(profRes.stdout, port.device).current;
    } catch {
      // Profiler is optional enrichment; ipconfig + networksetup remain authoritative.
    }
  }

  const ssid = summary.ssid ?? profilerCurrent?.ssid ?? null;
  const ssidRedacted = Boolean(
    summary.ssidRedacted || (!ssid && profilerCurrent?.ssidRedacted)
  );

  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    hardwarePort: port.hardwarePort,
    macAddress: port.macAddress,
    power,
    connected: power === "off" ? false : summary.connected,
    ssid,
    ssidRedacted,
    bssid: summary.bssid,
    bssidRedacted: summary.bssidRedacted,
    security: summary.security ?? profilerCurrent?.security ?? null,
    channel: profilerCurrent?.channel ?? null,
    band: profilerCurrent?.band ?? null,
    width: profilerCurrent?.width ?? null,
    phyMode: profilerCurrent?.phyMode ?? null,
    rssiDbm: profilerCurrent?.rssiDbm ?? null,
    noiseDbm: profilerCurrent?.noiseDbm ?? null,
    transmitRateMbps: profilerCurrent?.transmitRateMbps ?? null,
    ipv4: summary.ipv4,
    router: summary.router,
    ipv6: summary.ipv6,
    privacyNote: ssidRedacted
      ? "macOS Location Services redacted SSID/BSSID for this terminal; link state and IP remain live."
      : null,
    observedAt,
  };
}

export async function scanMacNetworks(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  const port = await resolveMacWifiPort(options.interface, runner);

  const profRes = await runner("system_profiler", ["SPAirPortDataType", "-json"], {
    timeoutMs: options.timeoutMs ?? 25000,
  });
  const { nearby, scanAvailable } = parseMacAirPortData(profRes.stdout, port.device);
  if (!scanAvailable) {
    throw new WifiError("SCAN_UNAVAILABLE", "macOS Wi-Fi profiler did not provide nearby network observations.");
  }
  const redactedCount = nearby.filter((n) => n.redacted).length;

  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    count: nearby.length,
    redactedCount,
    networks: nearby,
    privacyNote:
      redactedCount > 0
        ? "macOS Location Services redacted nearby SSID names; channels, bands, PHY modes, and security modes remain live."
        : null,
    observedAt,
  };
}

export async function listMacPreferred(options = {}) {
  const runner = options.runner || defaultRunner;
  const observedAt = new Date().toISOString();
  const port = await resolveMacWifiPort(options.interface, runner);

  const res = await runner("networksetup", ["-listpreferredwirelessnetworks", port.device]);
  const preferred = parseMacPreferredNetworks(res.stdout, port.device);

  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    count: preferred.length,
    preferred,
    observedAt,
  };
}

export async function setMacPower(state, options = {}) {
  if (state !== "on" && state !== "off") {
    throw new WifiError("INVALID_STATE", `Power state must be "on" or "off", got "${state}".`);
  }
  const runner = options.runner || defaultRunner;
  const port = await resolveMacWifiPort(options.interface, runner);
  await runner("networksetup", ["-setairportpower", port.device, state]);
  const result = await runner("networksetup", ["-getairportpower", port.device]);
  const observed = String(result.stdout).match(/:\s*(On|Off)\s*$/i)?.[1]?.toLowerCase() ?? "unknown";
  if (observed !== state) {
    throw new WifiError("POWER_UNVERIFIED", "macOS Wi-Fi radio change was requested but the target state was not verified.");
  }
  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    scope: "interface",
    verification: "radio-readback",
    power: observed,
    observedAt: new Date().toISOString(),
  };
}

export async function connectMacNetwork(ssid, passphrase, options = {}) {
  const safeSsid = validateSsid(ssid);
  const runner = options.runner || defaultRunner;
  const port = await resolveMacWifiPort(options.interface, runner);
  const helper = verifyMacHelper(options.nativeHelper).path;
  try {
    const res = await runner(helper, [port.device], {
      input: JSON.stringify({ ssid: safeSsid, passphrase: passphrase || null }),
      timeoutMs: options.timeoutMs ?? 25000,
    });
    if (res.stdout.trim() !== "ASSOCIATED") {
      throw new WifiError("CONNECT_UNVERIFIED", "The native helper did not verify association with the requested network.");
    }
  } catch (err) {
    if (err instanceof WifiError) throw err;
    if (err.code === "ENOENT") throw new WifiError("NATIVE_HELPER_MISSING", "The packaged CoreWLAN helper is missing. Install the verified macOS Wi-Fi plugin build.");
    throw new WifiError("CONNECT_FAILED", "CoreWLAN association failed or permission is unavailable; no credential output is exposed.");
  }
  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    ssid: safeSsid,
    action: "connect",
    verification: "native-association",
    observedAt: new Date().toISOString(),
  };
}

export async function forgetMacNetwork(ssid, options = {}) {
  const safeSsid = validateSsid(ssid);
  const runner = options.runner || defaultRunner;
  const port = await resolveMacWifiPort(options.interface, runner);
  const readPreferred = async () => {
    try {
      return parseMacPreferredNetworks((await runner("networksetup",
        ["-listpreferredwirelessnetworks", port.device])).stdout, port.device);
    } catch {
      throw new WifiError("PROFILE_UNVERIFIED", "macOS preferred-network inventory could not be verified.");
    }
  };
  const before = await readPreferred();
  const matches = before.filter(name => name === safeSsid).length;
  if (!matches) throw new WifiError("PROFILE_NOT_FOUND", "No exact matching preferred Wi-Fi network was observed.");
  if (matches !== 1) throw new WifiError("PROFILE_AMBIGUOUS", "Multiple exact preferred-network entries were observed.");
  const status = await getMacStatus({ interface: port.device, runner, includeProfiler: false });
  if (status.power !== "off") {
    if (status.connected !== false && (status.connected !== true || status.ssidRedacted || !status.ssid)) {
      throw new WifiError("PROFILE_UNVERIFIED", "Current association identity is unknown; refusing preferred-network removal.");
    }
    if (status.connected === true && status.ssid.trim() === safeSsid.trim()) {
      throw new WifiError("PROFILE_ACTIVE", "Refusing to remove an active or indistinguishable Wi-Fi profile.");
    }
  }
  try {
    await runner("networksetup", ["-removepreferredwirelessnetwork", port.device, safeSsid]);
  } catch {
    throw new WifiError("FORGET_FAILED", "macOS could not remove the verified preferred network.");
  }
  if ((await readPreferred()).includes(safeSsid)) {
    throw new WifiError("FORGET_UNVERIFIED", "The preferred network remains after the deletion command.");
  }
  return {
    ok: true,
    platform: "darwin",
    interface: port.device,
    ssid: safeSsid,
    action: "forget",
    verification: "profile-absent",
    observedAt: new Date().toISOString(),
  };
}
