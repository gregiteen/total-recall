import { execFile } from "node:child_process";

const INTERFACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const NODE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\s'’-]{0,63}$/;

export class WifiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WifiError";
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...this.details,
      },
    };
  }
}

export function validateInterfaceName(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || !INTERFACE_RE.test(value)) {
    throw new WifiError(
      "INVALID_INTERFACE",
      `Invalid Wi-Fi interface name: ${String(value).slice(0, 64)}`
    );
  }
  return value;
}

export function validateSsid(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new WifiError("INVALID_SSID", "SSID must be a non-empty string.");
  }
  if (Buffer.byteLength(value, "utf8") > 32) {
    throw new WifiError("INVALID_SSID", "SSID exceeds 32 UTF-8 bytes.");
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new WifiError("INVALID_SSID", "SSID contains disallowed control characters.");
    }
  }
  return value;
}

export function validateNodeName(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string" || !NODE_RE.test(value.trim())) {
    throw new WifiError(
      "INVALID_NODE",
      `Invalid mesh node identifier: ${String(value).slice(0, 64)}`
    );
  }
  return value.trim();
}

export function redactSecret(text, secret) {
  if (!text) return "";
  const str = String(text);
  if (!secret || typeof secret !== "string") return str;
  return str.split(secret).join("[REDACTED]");
}

export function defaultRunner(command, args = [], options = {}) {
  const timeout = options.timeoutMs ?? 15000;
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = new Error(error.message);
          err.code = error.code;
          err.killed = error.killed;
          err.signal = error.signal;
          err.stdout = stdout ?? "";
          err.stderr = stderr ?? "";
          reject(err);
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      }
    );

    if (options.input !== undefined && child.stdin) {
      // A missing/early-exiting native helper may close stdin before the write.
      // execFile reports the process error; avoid an unhandled EPIPE event.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }
  });
}
