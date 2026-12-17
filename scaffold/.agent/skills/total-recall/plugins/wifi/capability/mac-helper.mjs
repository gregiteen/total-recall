import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultRunner, WifiError } from "./validate.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const names = { source: "wifi-associate.swift", binary: "wifi-associate", receipt: "wifi-associate.build.json" };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const cpu = { arm64: 0x0100000c, x64: 0x01000007 };
function readRegular(file, executable = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o022) || (executable && !(stat.mode & 0o100))) {
      throw new Error("Unsafe helper artifact");
    }
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function verifyArchitecture(bytes, arch) {
  if (!cpu[arch] || bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== cpu[arch] || bytes.readUInt32LE(12) !== 2) {
    throw new Error("Native helper is not a matching thin Mach-O executable");
  }
}

export function verifyMacHelper({ root = directory, arch = process.arch } = {}) {
  try {
    const source = readRegular(path.join(root, names.source));
    const binary = readRegular(path.join(root, names.binary), true);
    const receipt = JSON.parse(readRegular(path.join(root, names.receipt)).toString("utf8"));
    verifyArchitecture(binary, arch);
    if (receipt.schema !== 1 || receipt.arch !== arch || receipt.sourceSha256 !== digest(source) ||
        receipt.binarySha256 !== digest(binary) || typeof receipt.compiler !== "string" || !receipt.compiler.trim()) {
      throw new Error("Native helper build receipt does not match");
    }
    // Never let receipt fields select the executable or override verified metadata.
    return { path: path.join(root, names.binary), schema: 1, arch, sourceSha256: receipt.sourceSha256,
      binarySha256: receipt.binarySha256, compiler: receipt.compiler };
  } catch (err) {
    if (err.code === "ENOENT") throw new WifiError("NATIVE_HELPER_MISSING", "Native helper or build receipt missing. Run the explicit macOS helper build.");
    throw new WifiError("NATIVE_HELPER_UNVERIFIED", "Native helper provenance, executable mode or architecture does not match. Rebuild explicitly.");
  }
}

export async function buildMacHelper({ root = directory, platform = process.platform, arch = process.arch, runner = defaultRunner } = {}) {
  if (platform !== "darwin" || !cpu[arch]) throw new WifiError("UNSUPPORTED_PLATFORM", "Native helper build requires supported macOS architecture.");
  const source = readRegular(path.join(root, names.source));
  const stage = fs.mkdtempSync(path.join(root, ".wifi-helper-"));
  try {
    const input = path.join(stage, names.source);
    const output = path.join(stage, names.binary);
    fs.writeFileSync(input, source, { mode: 0o600 });
    const { stdout } = await runner("/usr/bin/swiftc", ["--version"], { timeoutMs: 15000 });
    if (!stdout.trim()) throw new Error("Compiler identity unavailable");
    await runner("/usr/bin/swiftc", ["-O", "-o", output, input], { timeoutMs: 120000 });
    fs.chmodSync(output, 0o700);
    const binary = readRegular(output, true);
    verifyArchitecture(binary, arch);
    if (digest(readRegular(path.join(root, names.source))) !== digest(source)) throw new Error("Source changed during build");
    const receipt = { schema: 1, arch, sourceSha256: digest(source), binarySha256: digest(binary), compiler: stdout.trim() };
    fs.writeFileSync(path.join(stage, names.receipt), JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(output, path.join(root, names.binary));
    fs.renameSync(path.join(stage, names.receipt), path.join(root, names.receipt));
    return verifyMacHelper({ root, arch });
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--help")) console.log("Usage: node capability/mac-helper.mjs build|verify");
  else {
    try {
      const command = process.argv[2];
      if (process.argv.length !== 3 || !["build", "verify"].includes(command)) throw new Error("Expected build or verify");
      console.log(JSON.stringify(command === "build" ? await buildMacHelper() : verifyMacHelper()));
    } catch (err) { console.error(err.message); process.exitCode = 1; }
  }
}
