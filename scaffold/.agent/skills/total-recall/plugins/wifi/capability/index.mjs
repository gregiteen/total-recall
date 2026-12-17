import {
  WifiError,
  redactSecret,
  validateInterfaceName,
  validateNodeName,
  validateSsid,
} from "./validate.mjs";
import {
  connectMacNetwork,
  forgetMacNetwork,
  getMacStatus,
  listMacPreferred,
  parseMacAirPortData,
  parseMacHardwarePorts,
  parseMacIpconfigSummary,
  parseMacPreferredNetworks,
  scanMacNetworks,
  setMacPower,
} from "./macos.mjs";
import {
  connectLinuxNetwork,
  forgetLinuxNetwork,
  getLinuxStatus,
  listLinuxPreferred,
  parseNmcliConnections,
  parseNmcliDeviceStatus,
  parseNmcliWifiList,
  scanLinuxNetworks,
  setLinuxPower,
} from "./linux.mjs";

export { diagnoseStatus } from "./diagnose.mjs";
export { assessRecovery } from "./recovery.mjs";
export { projectHealth, sanitizeHealth } from "./health.mjs";

function resolvePlatform(options) {
  const platform = options?.platform || process.platform;
  if (platform === "darwin" || platform === "linux") {
    return platform;
  }
  throw new WifiError(
    "UNSUPPORTED_PLATFORM",
    `Wi-Fi management is supported on macOS (darwin) and Linux, not "${platform}".`
  );
}

export async function getStatus(options = {}) {
  const platform = resolvePlatform(options);
  return platform === "darwin" ? getMacStatus(options) : getLinuxStatus(options);
}

export async function scanNetworks(options = {}) {
  const platform = resolvePlatform(options);
  return platform === "darwin" ? scanMacNetworks(options) : scanLinuxNetworks(options);
}

export async function listPreferred(options = {}) {
  const platform = resolvePlatform(options);
  return platform === "darwin" ? listMacPreferred(options) : listLinuxPreferred(options);
}

export async function setPower(state, options = {}) {
  const platform = resolvePlatform(options);
  return platform === "darwin" ? setMacPower(state, options) : setLinuxPower(state, options);
}

export async function connectNetwork(ssid, passphrase, options = {}) {
  const platform = resolvePlatform(options);
  if (options.recoveryDrill === true && platform !== "linux") {
    throw new WifiError("RECOVERY_UNSUPPORTED", "Rollback drills are not supported on this platform.");
  }
  return platform === "darwin"
    ? connectMacNetwork(ssid, passphrase, options)
    : connectLinuxNetwork(ssid, passphrase, options);
}

export async function forgetNetwork(ssid, options = {}) {
  const platform = resolvePlatform(options);
  return platform === "darwin"
    ? forgetMacNetwork(ssid, options)
    : forgetLinuxNetwork(ssid, options);
}

export {
  WifiError,
  validateInterfaceName,
  validateSsid,
  validateNodeName,
  redactSecret,
  parseMacHardwarePorts,
  parseMacIpconfigSummary,
  parseMacAirPortData,
  parseMacPreferredNetworks,
  parseNmcliDeviceStatus,
  parseNmcliWifiList,
  parseNmcliConnections,
};
