import { WifiError } from "./validate.mjs";

const states = {
  radio: ["ok", "blocked", "unknown"],
  association: ["ok", "blocked", "unknown"],
  ip: ["ok", "unknown"],
  gateway: ["observed", "unknown"],
  dns: ["untested"], internet: ["untested"], mesh: ["untested"]
};
const schema = "wifi.health.v1";

// Project an owner observation into a strict allowlist; never return host or network identity.
export function sanitizeHealth(report, now = Date.now()) {
  if (report?.ok !== true || report.schema !== schema ||
      !["linux", "darwin"].includes(report.platform) ||
      typeof report.observedAt !== "string" || !Number.isFinite(Date.parse(report.observedAt)) ||
      !["strong", "moderate", "weak", "unknown"].includes(report.signal)) {
    throw new WifiError("HEALTH_UNVERIFIED", "Wi-Fi health evidence could not be verified.");
  }
  const layers = {};
  for (const [key, allowed] of Object.entries(states)) {
    const value = report.layers?.[key];
    if (!allowed.includes(value)) throw new WifiError("HEALTH_UNVERIFIED", "Wi-Fi health evidence could not be verified.");
    layers[key] = value;
  }
  const age = now - Date.parse(report.observedAt);
  const freshness = age < -5000 ? "unknown" : age > 60000 ? "stale" : "fresh";
  const state = freshness !== "fresh" ? "unknown" :
    layers.radio === "blocked" || layers.association === "blocked" ? "blocked" :
    layers.radio === "ok" && layers.association === "ok" && layers.ip === "ok" &&
      layers.gateway === "observed" ? "link-observed" : "unknown";
  return { ok: true, schema, platform: report.platform, observedAt: new Date(report.observedAt).toISOString(),
    scope: "passive", freshness, state, layers, signal: report.signal,
    reachabilityVerified: false, presenceInferred: false, mutationAuthorized: false };
}

export function projectHealth(status, now = Date.now()) {
  if (status?.ok !== true) throw new WifiError("HEALTH_UNVERIFIED", "Wi-Fi health evidence could not be verified.");
  const rssi = status.rssiDbm;
  const percent = status.signalPercent;
  const signal = Number.isFinite(rssi) && rssi >= -120 && rssi <= 0 ?
    rssi >= -60 ? "strong" : rssi >= -75 ? "moderate" : "weak" :
    Number.isFinite(percent) && percent >= 0 && percent <= 100 ?
      percent >= 70 ? "strong" : percent >= 40 ? "moderate" : "weak" : "unknown";
  return sanitizeHealth({ ok: true, schema, platform: status.platform, observedAt: status.observedAt, signal,
    layers: {
      radio: status.power === "on" ? "ok" : status.power === "off" ? "blocked" : "unknown",
      association: status.connected === true ? "ok" : status.connected === false ? "blocked" : "unknown",
      ip: status.ipv4 || status.ipv6 ? "ok" : "unknown", gateway: status.router ? "observed" : "unknown",
      dns: "untested", internet: "untested", mesh: "untested"
    }
  }, now);
}
