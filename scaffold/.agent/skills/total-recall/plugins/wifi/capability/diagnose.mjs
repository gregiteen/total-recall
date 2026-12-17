import { WifiError, validateInterfaceName } from "./validate.mjs";

// Validate current CLI receipts separately from the historical observation projection.
export function verifyDiagnosticReceipt(report, { interface: expectedInterface, now = Date.now() } = {}) {
  const fail = () => { throw new WifiError("DIAGNOSIS_UNVERIFIED", "Current passive Wi-Fi diagnosis could not be verified."); };
  if (report?.ok !== true || report.scope !== "passive" || !["darwin","linux"].includes(report.platform) ||
      typeof report.interface !== "string" || !report.interface ||
      (expectedInterface && report.interface !== expectedInterface) ||
      typeof report.observedAt !== "string" || !Number.isFinite(Date.parse(report.observedAt))) fail();
  try { validateInterfaceName(report.interface); } catch { fail(); }
  const age = now - Date.parse(report.observedAt);
  if (age > 60000 || age < -5000) fail();
  const allowed = {
    radio: {ok:"RADIO_ON",blocked:"RADIO_OFF",unknown:"RADIO_UNOBSERVED"},
    association: {ok:"ASSOCIATED",blocked:"NOT_ASSOCIATED",unknown:"LINK_UNOBSERVED"},
    ip: {ok:"ADDRESS_REPORTED",unknown:"ADDRESS_NOT_OBSERVED"},
    gateway: {observed:"GATEWAY_REPORTED",unknown:"GATEWAY_NOT_OBSERVED"},
    dns:{untested:"NO_ACTIVE_PROBE"}, internet:{untested:"NO_ACTIVE_PROBE"}, mesh:{untested:"NO_ACTIVE_PROBE"}
  };
  for (const [key, states] of Object.entries(allowed)) {
    const layer = report.layers?.[key];
    if (!layer || !Object.hasOwn(states,layer.state) || states[layer.state] !== layer.reason) fail();
  }
  return report;
}

// Passive, privacy-minimized interpretation of existing owner observations.
export function diagnoseStatus(status) {
  const layer = (state, reason) => ({ state, reason });
  const radio = status.power === "on" ? layer("ok", "RADIO_ON")
    : status.power === "off" ? layer("blocked", "RADIO_OFF") : layer("unknown", "RADIO_UNOBSERVED");
  const association = status.connected === true ? layer("ok", "ASSOCIATED")
    : status.connected === false ? layer("blocked", "NOT_ASSOCIATED") : layer("unknown", "LINK_UNOBSERVED");
  const configured = Boolean(status.ipv4 || status.ipv6);
  const ip = configured ? layer("ok", "ADDRESS_REPORTED") : layer("unknown", "ADDRESS_NOT_OBSERVED");
  const gateway = status.router ? layer("observed", "GATEWAY_REPORTED") : layer("unknown", "GATEWAY_NOT_OBSERVED");
  const untested = () => layer("untested", "NO_ACTIVE_PROBE");
  const layers = { radio, association, ip, gateway, dns: untested(), internet: untested(), mesh: untested() };
  const numeric = (value) => Number.isFinite(value) ? value : null;
  const rssiDbm = numeric(status.rssiDbm);
  const noiseDbm = numeric(status.noiseDbm);
  const findings = [];
  if (radio.state === "blocked") findings.push({ code: "RADIO_OFF", next: "Review radio power and obtain authorization before changing it." });
  else if (association.state === "blocked") findings.push({ code: "NOT_ASSOCIATED", next: "Inspect nearby networks and saved profiles." });
  else if (radio.state === "unknown" || association.state === "unknown") findings.push({ code: "LINK_UNKNOWN", next: "Refresh status and inspect adapter availability." });
  else if (!configured) findings.push({ code: "IP_UNOBSERVED", next: "Inspect address configuration; do not assume DHCP failure." });
  else if (!status.router) findings.push({ code: "GATEWAY_UNOBSERVED", next: "Inspect routing; no gateway reachability test was performed." });
  if (status.ssidRedacted) findings.push({ code: "SSID_REDACTED", next: "SSID is private; redaction alone is not a connectivity fault." });
  return {
    ok: true, platform: status.platform, interface: status.interface, observedAt: status.observedAt,
    scope: "passive", layers, findings,
    rf: { rssiDbm, noiseDbm, snrDb: rssiDbm !== null && noiseDbm !== null ? rssiDbm - noiseDbm : null,
      signalPercent: numeric(status.signalPercent), channel: numeric(status.channel),
      phyRateMbps: numeric(status.transmitRateMbps) },
  };
}
