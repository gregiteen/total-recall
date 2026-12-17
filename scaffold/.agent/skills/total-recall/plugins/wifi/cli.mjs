#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { networkInterfaces } from "node:os";
import {
  WifiError,
  assessRecovery,
  connectNetwork,
  diagnoseStatus,
  forgetNetwork,
  getStatus,
  listPreferred,
  redactSecret,
  scanNetworks,
  setPower,
  validateInterfaceName,
  validateNodeName,
  validateSsid,
} from "./capability/index.mjs";
import { defaultRunner } from "./capability/validate.mjs";
import { verifyDiagnosticReceipt } from "./capability/diagnose.mjs";
import { recordObservation, observationReadiness } from "./observation.mjs";
import { projectHealth, sanitizeHealth } from "./capability/health.mjs";
import { buildMacHelper, verifyMacHelper } from "./capability/mac-helper.mjs";

const SECRET_KEY_RE = /^[A-Z0-9][A-Z0-9_]{1,63}$/;
const FLEET_CONCURRENCY = 4;

function requiredValue(args, index, flag) {
  const value = args[index];
  if (typeof value !== "string" || !value.trim() || value.startsWith("--")) {
    throw new WifiError("MISSING_OPTION_VALUE", `${flag} requires a value.`);
  }
  return value;
}

export function formatHelp() {
  return [
    "Wi-Fi — OS-level Wi-Fi status, scans, saved profiles, and connections",
    "",
    "Usage: total-recall wifi <subcommand> [options]",
    "",
    "Subcommands:",
    "  status      Inspect radio power, link state, IPv4/gateway, security, and channel",
    "  diagnose    Assess passive connectivity evidence without network probes",
    "  recovery    Check independent recovery prerequisites without changing network state",
    "  observe     Explicitly record a signed, minimized local observation (requires strict SSSS signing)",
    "  evidence-status  Inspect local signed observation policy without reading keys or writing events",
    "  health      Read privacy-minimized passive link health for authorized consumers",
    "  helper-status  Inspect target-local native association helper readiness",
    "  helper-build   Explicitly build and verify the native macOS helper locally; no association",
    "  scan        Scan nearby wireless networks",
    "  preferred   List saved preferred Wi-Fi profiles",
    "  fleet       Inspect Wi-Fi link status across known mesh nodes",
    "  power       Turn the Wi-Fi radio on or off (--state on|off)",
    "  connect     Join a Wi-Fi network (--ssid <name>, passphrase via --secret-key or stdin)",
    "  forget      Remove a saved preferred Wi-Fi profile (--ssid <name>)",
    "",
    "Options:",
    "  --interface <dev>     Target Wi-Fi interface (e.g. en1, wlan0)",
    "  --node <name>         Run on a remote mesh node via total-recall mesh exec",
    "  --confirm-remote      Operator confirmation (disruptive remote changes require verified independent recovery)",
    "  --state <on|off>      Radio power state (for power)",
    "  --ssid <name>         Network SSID (for connect, forget)",
    "  --secret-key <KEY>    Auth secret key resolved through total-recall auth secret",
    "  --timeout <ms>        Timeout in milliseconds (default 15000)",
    "  --json                Emit structured JSON",
    "  --help, -h            Show this help",
  ].join("\n");
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const flags = {
    help: false,
    confirmRemote: false,
    json: false,
    interface: null,
    node: null,
    state: null,
    ssid: null,
    secretKey: null,
    timeout: null,
  };
  let subcommand = null;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === "--help" || token === "-h") {
      flags.help = true;
    } else if (token === "--confirm-remote") {
      flags.confirmRemote = true;
    } else if (token === "--json") {
      flags.json = true;
    } else if (token === "--interface") {
      flags.interface = requiredValue(args, ++i, "--interface");
    } else if (token === "--node") {
      flags.node = requiredValue(args, ++i, "--node");
    } else if (token === "--state") {
      flags.state = requiredValue(args, ++i, "--state");
    } else if (token === "--ssid") {
      flags.ssid = requiredValue(args, ++i, "--ssid");
    } else if (token === "--secret-key") {
      flags.secretKey = requiredValue(args, ++i, "--secret-key");
    } else if (token === "--timeout") {
      const raw = Number(args[++i]);
      if (!Number.isFinite(raw) || raw < 500 || raw > 600000) {
        throw new WifiError("INVALID_TIMEOUT", "Timeout must be between 500 and 600000 ms.");
      }
      flags.timeout = raw;
    } else if (token.startsWith("--")) {
      throw new WifiError("UNKNOWN_FLAG", `Unknown option: ${token}`);
    } else if (!subcommand) {
      subcommand = token;
    } else {
      throw new WifiError("UNEXPECTED_ARG", `Unexpected argument: ${token}`);
    }
  }

  return { subcommand, flags };
}

function getTrBinary(options) {
  return options?.trBin || process.env.TOTAL_RECALL_BIN || "total-recall";
}

export async function resolveAuthSecret(secretKey, options = {}) {
  if (!SECRET_KEY_RE.test(secretKey)) {
    throw new WifiError(
      "INVALID_SECRET_KEY",
      "Secret key must be uppercase letters, digits, and underscores."
    );
  }
  const runner = options.runner || defaultRunner;
  const trBin = getTrBinary(options);
  try {
    const res = await runner(trBin, ["auth", "secret", "get", secretKey, "--raw"], {
      timeoutMs: 15000,
    });
    const value = res.stdout.replace(/\r?\n$/, "");
    if (!value) {
      throw new WifiError("SECRET_EMPTY", `Auth secret "${secretKey}" returned an empty value.`);
    }
    return value;
  } catch (err) {
    if (err instanceof WifiError) throw err;
    throw new WifiError(
      "SECRET_UNAVAILABLE",
      `Unable to resolve Auth secret "${secretKey}". Store it with total-recall auth secret set ${secretKey}.`
    );
  }
}

export async function readStdinPassphrase(stream = process.stdin) {
  if (!stream || stream.isTTY) {
    return null;
  }
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  return value.length > 0 ? value : null;
}

export function parseMeshNodesOutput(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : parsed.nodes || [];
      return list
        .map((item) => ({
          name: item.name || item.hostname || item.givenName || null,
          ip: item.ip || item.ipAddresses?.[0] || null,
          login: item.access?.ssh_user || item.login || item.user || null,
          hasLogin: item.access_state === "not-configured" ? false :
            typeof item.hasLogin === "boolean" ? item.hasLogin :
            item.access_state === "configured" || Boolean(item.access?.ssh_user || item.login || item.user) && !String(item.login || item.user || "").includes("(unknown user)"),
          self: item.self === true,
          vaultOnly: item.vault_only === true,
          networkState: ["online", "offline", "unobserved"].includes(item.network_state) ? item.network_state : null,
          os: typeof item.os === "string" ? item.os.toLowerCase() : null,
        }))
        .filter((item) => item.name);
    } catch {
      // Fall through to text parser.
    }
  }

  const nodes = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const match = line.match(/^\s*\d+\s+(.+?)\s+(\d+\.\d+\.\d+\.\d+)\s+(.+)$/);
    if (match) {
      const login = match[3].trim();
      nodes.push({
        name: match[1].trim(),
        ip: match[2].trim(),
        login,
        hasLogin: !login.includes("(unknown user)"),
      });
    }
  }
  return nodes;
}

function parseRemoteReceipt(output, depth = 0) {
  const raw = String(output || "").trim();
  for (const candidate of [raw, ...raw.split(/\r?\n/).map(line => line.trim())]) {
    try {
      const receipt = JSON.parse(candidate);
      if (receipt && typeof receipt.ok === "boolean") return receipt;
      if (depth === 0 && receipt && typeof receipt.success === "boolean" && Number.isInteger(receipt.exitCode)) {
        const inner = parseRemoteReceipt(receipt.stdout, 1) || parseRemoteReceipt(receipt.stderr, 1);
        if (inner && (inner.ok ? receipt.success && receipt.exitCode === 0 : true)) return inner;
      }
    } catch { /* Non-JSON diagnostics are not receipts. */ }
  }
  return null;
}

async function runOnMeshNode(nodeName, subcommand, flags, options = {}) {
  const safeNode = validateNodeName(nodeName);
  const runner = options.runner || defaultRunner;
  const trBin = getTrBinary(options);
  const timeoutSec = Math.max(5, Math.min(590, Math.ceil((flags.timeout ?? 20000) / 1000)));
  const remoteArgs = ["total-recall", "wifi", subcommand, "--json"];
  if (flags.interface) {
    remoteArgs.push("--interface", validateInterfaceName(flags.interface));
  }
  if (flags.state) {
    remoteArgs.push("--state", flags.state);
  }
  if (flags.ssid) {
    remoteArgs.push("--ssid", validateSsid(flags.ssid));
  }
  if (flags.secretKey) {
    remoteArgs.push("--secret-key", flags.secretKey);
  }

  try {
    const res = await runner(
      trBin,
      ["mesh", "exec", safeNode, "--timeout", String(timeoutSec), remoteArgs.map(arg => "'" + String(arg).replaceAll("'", "'\\''") + "'").join(" "), "--json"],
      { timeoutMs: (timeoutSec + 5) * 1000 }
    );
    const parsed = parseRemoteReceipt(res.stdout);
    if (!parsed) {
      throw new WifiError(
        "REMOTE_INVALID_OUTPUT",
        `Node "${safeNode}" returned non-JSON output for wifi ${subcommand}.`
      );
    }
    return { ...parsed, node: safeNode };
  } catch (err) {
    if (err instanceof WifiError) throw err;
    const receipt = parseRemoteReceipt(err.stdout) || parseRemoteReceipt(err.stderr);
    if (receipt?.ok === false) return { ...receipt, node: safeNode };
    // A failed process is not evidence that the remote device is offline.
    throw new WifiError("MESH_EXEC_FAILED", `Remote execution on "${safeNode}" could not be verified.`, {
      node: safeNode,
    });
  }
}

export async function runFleet(flags, options = {}) {
  const runner = options.runner || defaultRunner;
  const trBin = getTrBinary(options);
  const observedAt = new Date().toISOString();

  let nodesRes;
  try {
    nodesRes = await runner(trBin, ["mesh", "nodes", "--json"], { timeoutMs: 15000 });
  } catch (err) {
    throw new WifiError(
      "MESH_UNAVAILABLE",
      `Could not list mesh nodes via total-recall mesh nodes: ${(err.stderr || err.message).trim()}`
    );
  }

  const discovered = parseMeshNodesOutput(nodesRes.stdout);
  // An exact address assigned to this machine identifies self without SSH or a login.
  const localAddresses = new Set(Object.values((options.networkInterfaces || networkInterfaces)()).flat()
    .filter((address) => address && !address.internal).map((address) => address.address));
  const results = new Array(discovered.length);
  let cursor = 0;
  const observeNode = async (node) => {
      const local = node.self === true || Boolean(node.ip && localAddresses.has(node.ip));
      if (!local && node.vaultOnly) return { node: node.name, ip: node.ip, state: "unobserved", ok: false,
        reason: "Inventory-only record; no verified live Mesh endpoint." };
      if (!local && node.networkState === "offline") return { node: node.name, ip: node.ip, state: "offline", ok: false,
        reason: "Mesh reports this node offline; Wi-Fi status remains unknown." };
      if (!local && ["ios","ipados","android"].includes(node.os)) return { node: node.name, ip: node.ip, state: "unsupported-platform", ok: false,
        reason: "Reported mobile platform has no supported native Wi-Fi adapter." };
      if (!local && node.hasLogin === false) {
        return {
          node: node.name,
          ip: node.ip,
          state: "unconfigured",
          ok: false,
          reason: "No recorded mesh login account. Run total-recall mesh access import.",
        };
      }
      try {
        const status = local
          ? await getStatus({ interface: flags.interface, timeoutMs: flags.timeout ?? undefined, platform: options.platform, runner: options.runner })
          : await runOnMeshNode(node.name, "status", flags, options);
        if (status.ok === false && status.error?.code === "WIFI_NOT_APPLICABLE") return {
          node: node.name, ip: node.ip, state: "not-applicable", ok: false, code: "WIFI_NOT_APPLICABLE",
          reason: "No registered Wi-Fi device observed in the node's current kernel view."
        };
        if (status.ok !== true) return {
          node: node.name, ip: node.ip, state: "status-error", ok: false,
          code: status.error?.code || "STATUS_FAILED",
          reason: "Node returned a Wi-Fi status failure.",
        };
        if (typeof status.interface !== "string" || !validateInterfaceName(status.interface) ||
            !["darwin","linux"].includes(status.platform) || !["on","off","unknown"].includes(status.power) ||
            ![true,false,null].includes(status.connected) ||
            typeof status.observedAt !== "string" || !Number.isFinite(Date.parse(status.observedAt))) {
          throw new WifiError("STATUS_UNVERIFIED", "Wi-Fi status lacks a verified interface, link state or observation time.");
        }
        return {
          node: node.name,
          ip: node.ip,
          state: "ok",
          ok: true,
          status,
        };
      } catch (err) {
        if (err.code === "WIFI_NOT_APPLICABLE") return { node: node.name, ip: node.ip, state: "not-applicable", ok: false,
          code: err.code, reason: "No registered Wi-Fi device observed in the node's current kernel view." };
        return {
          node: node.name,
          ip: node.ip,
          state: local ? "status-error" : err.code === "MESH_EXEC_FAILED" ? "transport-error" : "status-error",
          ok: false,
          code: err.code || "STATUS_FAILED",
          reason: local ? "Local Wi-Fi observation failed." : "Remote Wi-Fi observation could not be verified.",
        };
      }
  };
  await Promise.all(Array.from({ length: Math.min(FLEET_CONCURRENCY, discovered.length) }, async () => {
    while (cursor < discovered.length) {
      const index = cursor++;
      results[index] = await observeNode(discovered[index]);
    }
  }));

  // Evaluate at report completion: a slow fleet must not promote expired
  // earlier reads to current observations. Never render stale link state as live.
  const completedAt = Date.now();
  for (let i = 0; i < results.length; i++) {
    const row = results[i];
    if (!row.ok) continue;
    const age = completedAt - Date.parse(row.status.observedAt);
    if (age > 60000 || age < -5000) {
      results[i] = { node: row.node, ip: row.ip, ok: false,
        state: age > 60000 ? "stale" : "status-error",
        code: age > 60000 ? "STATUS_STALE" : "STATUS_UNVERIFIED",
        reason: age > 60000 ? "Wi-Fi observation expired before fleet completion." : "Wi-Fi observation is future-dated." };
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  const notApplicableCount = results.filter(r => r.state === "not-applicable").length;
  const eligibleCount = results.length - notApplicableCount;
  return {
    ok: true,
    total: results.length,
    okCount,
    notApplicableCount,
    eligibleCount,
    failedCount: eligibleCount - okCount,
    coverage: results.length === 0 ? "unobserved" : eligibleCount === 0 ? "not-applicable" :
      okCount === eligibleCount ? "complete" : "degraded",
    nodes: results,
    startedAt: observedAt,
    observedAt: new Date(completedAt).toISOString(),
  };
}

function formatText(subcommand, data) {
  if (subcommand === "diagnose") {
    const lines = [`Wi-Fi passive diagnosis (${data.interface} · ${data.platform})`];
    for (const [name, layer] of Object.entries(data.layers)) lines.push(`  ${name}: ${layer.state} (${layer.reason})`);
    for (const finding of data.findings) lines.push(`  ${finding.code}: ${finding.next}`);
    lines.push("  DNS, internet and mesh reachability not tested.");
    return lines.join("\n");
  }
  if (subcommand === "status") {
    const ssidLabel = data.ssid
      ? data.ssid
      : data.ssidRedacted
        ? "<redacted by macOS privacy>"
        : "none";
    const lines = [
      `Wi-Fi Status (${data.interface} · ${data.platform})`,
      `  Power:     ${data.power}`,
      `  Link:      ${data.connected === true ? "connected" : data.connected === false ? "disconnected" : "unknown"}`,
      `  SSID:      ${ssidLabel}`,
      `  Security:  ${data.security || "—"}`,
      `  Channel:   ${data.channel ? `${data.channel} (${data.band || ""}${data.width ? `, ${data.width}` : ""})` : "—"}`,
      `  IPv4:      ${data.ipv4 || "—"}  Router: ${data.router || "—"}`,
      `  Observed:  ${data.observedAt}`,
    ];
    if (data.privacyNote) lines.push(`  Note:      ${data.privacyNote}`);
    return lines.join("\n");
  }
  if (subcommand === "scan") {
    const lines = [`Nearby Wi-Fi Networks (${data.interface}: ${data.count} found)`];
    for (const net of data.networks) {
      const name = net.ssid || "<redacted>";
      lines.push(
        `  - ${name} | ch ${net.channel ?? "?"} ${net.band || ""} | ${net.phyMode || ""} | ${net.security || "OPEN"}`
      );
    }
    if (data.privacyNote) lines.push(`Note: ${data.privacyNote}`);
    return lines.join("\n");
  }
  if (subcommand === "preferred") {
    const lines = [`Preferred Wi-Fi Profiles (${data.interface}: ${data.count})`];
    for (const name of data.preferred) {
      lines.push(`  - ${name}`);
    }
    return lines.join("\n");
  }
  if (subcommand === "fleet") {
    const lines = [`Mesh Wi-Fi Fleet (${data.okCount}/${data.eligibleCount ?? data.total} read; ${data.notApplicableCount ?? 0} not applicable)`];
    for (const item of data.nodes) {
      if (item.ok) {
        const s = item.status;
        lines.push(
          `  - ${item.node} (${item.ip}): ${s.connected === true ? "connected" : s.connected === false ? "disconnected" : "unknown"} · ${s.interface} · ${s.ipv4 || "—"}`
        );
      } else {
        lines.push(`  - ${item.node} (${item.ip}): ${item.state} — ${item.reason}`);
      }
    }
    return lines.join("\n");
  }
  return JSON.stringify(data, null, 2);
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  let wantJson = Array.isArray(argv) && argv.includes("--json");
  let passphrase = null;

  try {
    const { subcommand, flags } = parseArgs(argv);
    wantJson = flags.json;

    if (flags.help || !subcommand) {
      stdout.write(`${formatHelp()}\n`);
      return 0;
    }

    const validCommands = new Set([
      "status",
      "diagnose",
      "recovery",
      "observe",
      "evidence-status",
      "health",
      "helper-status",
      "helper-build",
      "scan",
      "preferred",
      "fleet",
      "power",
      "connect",
      "forget",
    ]);
    if (!validCommands.has(subcommand)) {
      throw new WifiError("UNKNOWN_SUBCOMMAND", `Unknown subcommand: ${subcommand}`);
    }

    if (flags.interface) validateInterfaceName(flags.interface);

    let result;
    if (subcommand === "helper-status" || subcommand === "helper-build") {
      if (flags.node || flags.interface || flags.secretKey || flags.state || flags.ssid || flags.confirmRemote || flags.timeout !== null) {
        throw new WifiError("HELPER_SCOPE", "Native helper operations accept only local JSON or help options.");
      }
      const platform = options.platform ?? process.platform;
      if (platform !== "darwin") {
        if (subcommand === "helper-build") throw new WifiError("UNSUPPORTED_PLATFORM", "Native helper build requires macOS.");
        result = { ok: true, platform, readiness: "not-required", associationVerified: false };
      } else {
        try {
          const helperOptions = { ...options.nativeHelper, platform, runner: options.runner ?? defaultRunner };
          const receipt = subcommand === "helper-build" ? await buildMacHelper(helperOptions) : verifyMacHelper(helperOptions);
          result = { ok: true, platform, readiness: "verified", arch: receipt.arch,
            sourceSha256: receipt.sourceSha256, binarySha256: receipt.binarySha256, associationVerified: false };
        } catch (err) {
          if (subcommand === "helper-build") throw new WifiError("HELPER_BUILD_FAILED", "Native helper build or verification failed.");
          result = { ok: true, platform, readiness: err.code === "NATIVE_HELPER_MISSING" ? "missing" : "unverified",
            associationVerified: false };
        }
      }
    } else if (subcommand === "health") {
      if (flags.secretKey || flags.state || flags.ssid || flags.confirmRemote) throw new WifiError("HEALTH_SCOPE", "Health supports read-only observations only.");
      try {
        if (flags.node) {
          const remote = await runOnMeshNode(flags.node, "health", flags, options);
          if (remote.ok === false && remote.error?.code === "WIFI_NOT_APPLICABLE") {
            throw new WifiError("WIFI_NOT_APPLICABLE", "No registered Wi-Fi device observed in the current kernel view.");
          }
          result = sanitizeHealth(remote);
        } else {
          result = projectHealth(await getStatus({ interface: flags.interface, platform: options.platform, runner: options.runner, timeoutMs: flags.timeout ?? undefined, wirelessInventory: options.wirelessInventory }));
        }
      } catch (err) {
        if (err instanceof WifiError && err.code === "WIFI_NOT_APPLICABLE") {
          throw new WifiError("WIFI_NOT_APPLICABLE", "No registered Wi-Fi device observed in the current kernel view.");
        }
        throw new WifiError("HEALTH_UNVERIFIED", "Wi-Fi health evidence could not be verified.");
      }
    } else if (subcommand === "evidence-status") {
      if (flags.node || flags.interface || flags.secretKey || flags.state || flags.ssid || flags.confirmRemote || flags.timeout !== null) {
        throw new WifiError("EVIDENCE_STATUS_SCOPE", "Evidence status accepts only local read-only JSON or help options.");
      }
      result = await observationReadiness({ load: options.observationHostLoader });
    } else if (subcommand === "observe") {
      if (flags.node) throw new WifiError("REMOTE_OBSERVATION_UNSUPPORTED", "Record observations on the local target through its authorized host; remote writes are not supported.");
      const status = await getStatus({ interface: flags.interface, platform: options.platform, runner: options.runner });
      result = await recordObservation(status, { writerFactory: options.observationWriterFactory });
    } else if (subcommand === "fleet") {
      result = await runFleet(flags, options);
    } else if (flags.node) {
      if ((subcommand === "connect" || subcommand === "forget" ||
          (subcommand === "power" && flags.state === "off")) && !flags.confirmRemote) {
        throw new WifiError("REMOTE_CONFIRMATION_REQUIRED", "Remote Wi-Fi changes may sever mesh access. Obtain operator approval and pass --confirm-remote.");
      }
      if (subcommand === "connect" && !flags.secretKey) {
        throw new WifiError("REMOTE_SECRET_REQUIRED", "Remote connect requires an Auth secret key on the target node; stdin is not forwarded.");
      }
      if (subcommand === "connect" || subcommand === "forget" ||
          (subcommand === "power" && flags.state === "off")) {
        throw new WifiError("REMOTE_RECOVERY_REQUIRED", "Remote disruptive Wi-Fi changes are unavailable until an independent recovery path is verified. Use the target's local console.");
      }
      result = await runOnMeshNode(flags.node, subcommand, flags, options);
      if (result.ok !== true) throw new WifiError(result.error?.code || "REMOTE_OPERATION_FAILED", result.error?.message || "Remote Wi-Fi operation did not succeed.");
      if (subcommand === "diagnose") result = verifyDiagnosticReceipt(result, { interface: flags.interface });
    } else if (subcommand === "status" || subcommand === "diagnose" || subcommand === "recovery") {
      result = await getStatus({
        interface: flags.interface,
        timeoutMs: flags.timeout ?? undefined,
        platform: options.platform,
        runner: options.runner,
      });
      if (subcommand === "diagnose") result = verifyDiagnosticReceipt(diagnoseStatus(result), { interface: flags.interface });
      if (subcommand === "recovery") result = await assessRecovery(result, { runner: options.runner });
    } else if (subcommand === "scan") {
      result = await scanNetworks({
        interface: flags.interface,
        timeoutMs: flags.timeout ?? undefined,
        platform: options.platform,
        runner: options.runner,
      });
    } else if (subcommand === "preferred") {
      result = await listPreferred({
        interface: flags.interface,
        platform: options.platform,
        runner: options.runner,
      });
    } else if (subcommand === "power") {
      if (!flags.state) {
        throw new WifiError("MISSING_STATE", "power requires --state on or --state off.");
      }
      result = await setPower(flags.state, {
        interface: flags.interface,
        platform: options.platform,
        runner: options.runner,
      });
    } else if (subcommand === "connect") {
      if (!flags.ssid) {
        throw new WifiError("MISSING_SSID", "connect requires --ssid <name>.");
      }
      validateSsid(flags.ssid);
      if (flags.secretKey) {
        passphrase = await resolveAuthSecret(flags.secretKey, options);
      } else {
        passphrase = await readStdinPassphrase(options.stdin ?? process.stdin);
      }
      result = await connectNetwork(flags.ssid, passphrase, {
        interface: flags.interface,
        timeoutMs: flags.timeout ?? undefined,
        platform: options.platform,
        runner: options.runner,
        nativeHelper: options.nativeHelper,
      });
    } else if (subcommand === "forget") {
      if (!flags.ssid) {
        throw new WifiError("MISSING_SSID", "forget requires --ssid <name>.");
      }
      result = await forgetNetwork(flags.ssid, {
        interface: flags.interface,
        platform: options.platform,
        runner: options.runner,
      });
    }

    if (flags.json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(`${formatText(subcommand, result)}\n`);
    }
    return 0;
  } catch (err) {
    const wifiErr =
      err instanceof WifiError
        ? err
        : new WifiError(
            "WIFI_ERROR",
            redactSecret(err?.message || "Unexpected Wi-Fi error.", passphrase)
          );
    if (wantJson) {
      stderr.write(`${JSON.stringify(wifiErr.toJSON())}\n`);
    } else {
      stderr.write(`Error [${wifiErr.code}]: ${wifiErr.message}\n`);
    }
    return 1;
  }
}

export async function run(argv = [], options = {}) {
  // Total Recall passes full process-style argv: ["node", "total-recall", "wifi", "<subcommand>", ...]
  const normalized =
    Array.isArray(argv) && argv.length >= 3 && argv[2] === "wifi"
      ? argv.slice(3)
      : argv;
  const code = await runCli(normalized, options);
  if (code !== 0) {
    process.exitCode = code;
  }
  return code;
}

export default run;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
