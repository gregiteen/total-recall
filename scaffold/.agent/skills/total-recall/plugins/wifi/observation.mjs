// Only explicit observation requests enter the canonical SSSS event service.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { diagnoseStatus } from "./capability/diagnose.mjs";
import { WifiError } from "./capability/validate.mjs";

export function observationPayload(status) {
  if (status?.ok !== true || !["darwin", "linux"].includes(status.platform) ||
      typeof status.observedAt !== "string" || !Number.isFinite(Date.parse(status.observedAt))) {
    throw new WifiError("OBSERVATION_INVALID", "A successful timestamped native Wi-Fi observation is required.");
  }
  const assessment = diagnoseStatus(status);
  const layers = Object.fromEntries(Object.entries(assessment.layers).map(([key, layer]) => [key, layer.state]));
  const signal = assessment.rf.rssiDbm;
  return {
    schema: "wifi.observation.v1",
    observedAt: new Date(status.observedAt).toISOString(),
    platform: status.platform,
    scope: "passive",
    layers,
    signal: signal === null || signal > 0 || signal < -120 ? "unknown" :
      signal >= -60 ? "strong" : signal >= -75 ? "moderate" : "weak",
  };
}

// Resolve the host's actual package, never a separate signing implementation.
async function hostCore(name) {
  const root = process.env.TR_PACKAGE_ROOT;
  if (!root) return import(`total-recall-brain/src/core/${name}.mjs`);
  if (!path.isAbsolute(root)) throw new Error("Invalid Total Recall host root");
  return import(pathToFileURL(path.join(root, "src", "core", name + ".mjs")).href);
}

async function signingHost(load = hostCore) {
  let policy, appendVfsEvent, globalBrainDir;
  try {
    ({ ssssEventSigningPolicy: policy } = await load("ssss-event-signing"));
    ({ appendVfsEvent } = await load("ssss-operation-service"));
    ({ globalBrainDir } = await load("local-config"));
    if (typeof policy !== "function" || typeof appendVfsEvent !== "function" ||
        typeof globalBrainDir !== "string" || !path.isAbsolute(globalBrainDir)) throw new Error();
  } catch {
    throw new WifiError("SIGNING_HOST_UNSUPPORTED", "The installed Total Recall host lacks the required signed event contract. Upgrade to a qualified compatible host.");
  }
  let configured;
  try { configured = policy(); }
  catch { throw new WifiError("SIGNING_POLICY_INVALID", "The host strict SSSS signing policy is invalid."); }
  if (!configured) throw new WifiError("SIGNING_REQUIRED", "Strict SSSS signing must be configured before persisting Wi-Fi evidence.");
  return { appendVfsEvent, globalBrainDir };
}

// Policy readiness does not read a private key, write an event or attest Auth custody.
export async function observationReadiness({ load = hostCore } = {}) {
  try {
    await signingHost(load);
    return { ok: true, policy: "configured", writer: "available", signingVerified: false,
      persistenceVerified: false, scope: "read-only-policy" };
  } catch (err) {
    return { ok: true, policy: err.code === "SIGNING_REQUIRED" ? "missing" :
      err.code === "SIGNING_POLICY_INVALID" ? "invalid" : "unknown",
      writer: err.code === "SIGNING_HOST_UNSUPPORTED" ? "unsupported" : "available",
      signingVerified: false, persistenceVerified: false, scope: "read-only-policy",
      finding: { code: err.code, message: err.message } };
  }
}

async function resolveWriter() {
  const { appendVfsEvent, globalBrainDir } = await signingHost();
  const vaultRoot = path.join(globalBrainDir, "config", "wifi", "evidence");
  return (payload) => appendVfsEvent("events/wifi-observation.json", payload, {
    vaultRoot, workspaceId: "wifi", actorRole: "system",
    principal: { id: "plugin:wifi", kind: "service", workspaceIds: ["wifi"],
      capabilities: ["write:event"], authentication: { provider: "native-plugin-host", assurance: "verified" } },
    intent: "Explicit local passive Wi-Fi observation",
  });
}

export async function recordObservation(status, { writerFactory = resolveWriter } = {}) {
  const payload = observationPayload(status);
  try {
    const write = await writerFactory();
    const receipt = await write(payload);
    if (receipt?.success !== true || receipt.dry_run !== false || typeof receipt.event_id !== "string" ||
        !receipt.event_id || receipt.type !== "event" ||
        typeof receipt.committed_at !== "string" || !Number.isFinite(Date.parse(receipt.committed_at))) {
      throw new WifiError("OBSERVATION_UNVERIFIED", "SSSS did not return a committed event receipt.");
    }
    return { ok: true, observation: payload, eventId: receipt.event_id, committedAt: receipt.committed_at };
  } catch (error) {
    if (error instanceof WifiError) throw error;
    throw new WifiError("OBSERVATION_WRITE_FAILED", "Canonical signed Wi-Fi observation could not be committed.");
  }
}
