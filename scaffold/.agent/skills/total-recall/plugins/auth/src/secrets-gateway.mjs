/**
 * Secrets store — portable keys separate from the SSSS memory vault.
 *
 * Format: AES-256-GCM ciphertext at <brain>/config/secrets.enc with mode 0o600.
 *
 * Never write secret values into vault markdown, openwiki, or compiled surfaces.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import { spawnSync } from 'node:child_process';
import { encryptSecrets, decryptSecrets, encryptSecretsSync, decryptSecretsSync } from './crypto.mjs';
import { DEFAULT_KEYCHAIN_SERVICE, readKeychainPassword } from './secrets-keychain.mjs';
import { writeFileSecure, appendFileSecure } from './secure-file.mjs';
import { appendAuthMetadata, appendAuthMetadataAsync } from './metadata-state.mjs';
import { AuthStoreError } from './store-failure.mjs';

export const META_KEY = '__tr_secrets_meta';

/**
 * @param {string} brainDir
 */
export function resolveSecretsPath(brainDir) {
  if (brainDir.endsWith('.agent')) {
    return path.join(brainDir, 'secrets.enc');
  }
  return path.join(brainDir, 'config', 'secrets.enc');
}

/**
 * @param {string} brainDir
 */
export function resolveAuditPath(brainDir) {
  return path.join(brainDir, 'logs', 'secrets-audit.jsonl');
}

/**
 * @param {string} brainDir
 */
export function resolveUsagePath(brainDir) {
  return path.join(brainDir, 'logs', 'usage.jsonl');
}

/**
 * The master password: the environment first, then — on macOS — the Keychain
 * entry `secret rekey` already maintains (service `total-recall-secrets`,
 * overridable with TR_SECRETS_KEYCHAIN_SERVICE), then the host env file
 * (see readTrEnvFilePassword).
 *
 * Only an interactive shell profile used to read the Keychain, so a
 * non-interactive process on the same Mac — a mesh `exec`, a release script —
 * could not open a store its own user owns. Resolved once per process; the
 * value is returned to the caller and never logged. TR_SECRETS_NO_KEYCHAIN=1
 * disables the fallback.
 */
let keychainPassword;
export function secretsPassword({
  env = process.env,
  readKeychain = readTrKeychainPassword,
  readEnvFile = readTrEnvFilePassword,
  readLaunchAgent = readTrLaunchAgentPassword,
  onCarrierUnavailable,
} = {}) {
  const fromEnv = env.TR_SECRETS_PASSWORD || env.TR_MASTER_PASSWORD;
  if (fromEnv) return fromEnv;
  if (env.TR_SECRETS_NO_KEYCHAIN !== '1') {
    let fromKeychain;
    if (readKeychain !== readTrKeychainPassword) fromKeychain = readKeychain(env) || null;
    else {
      if (keychainPassword === undefined) keychainPassword = readKeychain(env, { onUnavailable: onCarrierUnavailable }) || null;
      fromKeychain = keychainPassword;
    }
    if (fromKeychain) return fromKeychain;
  }
  const fromFile = readEnvFile(env) || readLaunchAgent(env);
  if (fromFile) return fromFile;
  // The single Keychain read above may have timed out on a loaded machine. With no file carrier to
  // answer instead, ask the Keychain again with longer waits before concluding there is no password.
  if (env.TR_SECRETS_NO_KEYCHAIN !== '1' && readKeychain === readTrKeychainPassword && !keychainPassword) {
    keychainPassword = readTrKeychainPassword(env, { attempts: 3, onUnavailable: onCarrierUnavailable }) || null;
    return keychainPassword;
  }
  return null;
}

/** Existing owner-only launchd carrier, also usable by noninteractive agents.
 * No password is copied into another store, environment, argv or output.
 */
export function readTrLaunchAgentPassword(env=process.env,{platform=process.platform,exec=spawnSync}={}) {
  if(platform!=='darwin' || env.TR_SECRETS_NO_HOST_CARRIER==='1')return null;
  const home=env.HOME || (env===process.env?os.homedir():null);
  const file=env.TR_SECRETS_LAUNCH_AGENT || (home?path.join(home,'Library/LaunchAgents/com.totalrecall.brain.plist'):null);
  if(!file)return null;
  try {
    const stat=fs.lstatSync(file),directory=fs.lstatSync(path.dirname(file));
    const uid=process.getuid?.();
    if(!stat.isFile() || !directory.isDirectory() || (stat.mode & 0o077)!==0 || (directory.mode & 0o022)!==0 || (uid!==undefined && (stat.uid!==uid || directory.uid!==uid)))return null;
    // An XML plist is read in process. Starting a helper can time out on a loaded machine, and a
    // timed-out carrier used to read as "no password", which callers reported as Auth being locked.
    const direct=xmlLaunchAgentPassword(fs.readFileSync(file,'utf8'));
    if(direct)return direct;
    for(let attempt=0;attempt<3;attempt+=1){
      const result=exec('/usr/bin/plutil',['-extract','EnvironmentVariables.TR_SECRETS_PASSWORD','raw','-o','-',file],{encoding:'utf8',timeout:5000*(attempt+1),maxBuffer:65536});
      if(result.status===0)return (result.stdout || '').replace(/\r?\n$/,'') || null;
      // A real answer (no such key, unreadable plist) is final; only a helper that never answered is retried.
      if(!result.error && !result.signal)return null;
    }
    return null;
  }catch{return null;}
}

const XML_ENTITIES={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
/** TR_SECRETS_PASSWORD from the EnvironmentVariables dict of an XML property list, or null (binary plist, no entry). */
export function xmlLaunchAgentPassword(text){
  if(typeof text!=='string' || !/^\s*(?:<\?xml|<!DOCTYPE plist|<plist)/.test(text))return null;
  const start=text.search(/<key>EnvironmentVariables<\/key>\s*<dict>/);
  if(start<0)return null;
  const end=text.indexOf('</dict>',start);
  const match=(end<0?text.slice(start):text.slice(start,end)).match(/<key>TR_SECRETS_PASSWORD<\/key>\s*<string>([\s\S]*?)<\/string>/);
  if(!match)return null;
  return match[1].replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,(_,hex,dec,name)=>
    hex?String.fromCodePoint(parseInt(hex,16)):dec?String.fromCodePoint(Number(dec)):XML_ENTITIES[name.toLowerCase()]) || null;
}

/**
 * The host's env-file carrier: `TR_ENV_FILE`, else `~/.agent/tr.env` — the file
 * `auto-pull.sh` sources and `secret rekey --env-file` rotates. Only a shell
 * that sources it used to see the password, so a non-interactive process on a
 * Linux host (an agent's tool shell, cron, a systemd unit) could not open the
 * store its own user owns. The file is honoured only when it is a regular file
 * (not a symlink) that this user owns and no one else can read or write, in a
 * directory this user owns that no one else can write to.
 */
export function readTrEnvFilePassword(env = process.env) {
  const file = env.TR_ENV_FILE || path.join(env.HOME || os.homedir(), '.agent', 'tr.env');
  try {
    // lstat: a symlink could point the carrier at a file someone else controls.
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return null;
    // A directory others can write to lets them replace the file.
    const dir = fs.statSync(path.dirname(file));
    if ((dir.mode & 0o022) !== 0) return null;
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null && (stat.uid !== uid || dir.uid !== uid)) return null;
    const line = fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find((entry) => /^\s*(?:export\s+)?TR_SECRETS_PASSWORD\s*=/.test(entry));
    if (!line) return null;
    let value = line.slice(line.indexOf('=') + 1).trim();
    if (value.length >= 2 && /^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    return value || null;
  } catch {
    return null;
  }
}

function readTrKeychainPassword(env, { attempts = 2, onUnavailable } = {}) {
  if (process.platform !== 'darwin') return null;
  try {
    return readKeychainPassword({
      service: env.TR_SECRETS_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE,
      account: env.USER || os.userInfo().username,
      attempts,
      onUnavailable,
    });
  } catch {
    onUnavailable?.();
    return null;
  }
}

/** Reject actual plaintext JSON; a ciphertext salt may also begin with a brace. */
export function isPlainJsonStore(buf) {
  if (!buf?.length || buf[0] !== 0x7b /* { */) return false;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Load raw secrets object synchronously
 */
export function loadSecretsSync(brainDir) {
  const filePath = resolveSecretsPath(brainDir);
  if (!fs.existsSync(filePath)) return {};

  const buf = fs.readFileSync(filePath);
  const password = secretsPassword();

  if (!password) throw new Error('Unlock auth to read the encrypted credential store');
  if (isPlainJsonStore(buf)) throw new Error('Plaintext credential store refused; encrypted native auth store required');
  return decryptSecretsSync(buf, password);
}

/**
 * Save raw secrets object synchronously
 */
export function saveSecretsSync(brainDir, obj) {
  const filePath = resolveSecretsPath(brainDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  
  const password = secretsPassword();
  if (!password) throw new Error('TR_SECRETS_PASSWORD or TR_MASTER_PASSWORD is required to write secrets');
  const buf = encryptSecretsSync(obj, password);
  writeFileSecure(filePath, buf, { mode: 0o600 });
}

/**
 * Load raw secrets object (values included). Caller must not log values.
 * @param {string} brainDir
 */
export async function loadSecrets(brainDir, { requireReady = false } = {}) {
  const filePath = resolveSecretsPath(brainDir);
  if (!requireReady && !fs.existsSync(filePath)) return {};

  let buf;
  try { buf = fs.readFileSync(filePath); }
  catch (error) {
    if (!requireReady) throw error;
    throw new AuthStoreError(error.code === 'ENOENT' ? 'auth_store_uninitialized' : 'auth_store_unreadable');
  }
  let carrierUnavailable = false;
  const password = secretsPassword({ onCarrierUnavailable: requireReady ? () => { carrierUnavailable = true; } : undefined });

  if (!password) throw new AuthStoreError(carrierUnavailable ? 'auth_carrier_unavailable' : 'auth_store_locked');
  if (isPlainJsonStore(buf)) throw new AuthStoreError('auth_store_format_refused');
  if (!requireReady) return decryptSecrets(buf, password);
  try { return await decryptSecrets(buf, password); }
  catch { throw new AuthStoreError('auth_store_decrypt_failed'); }
}

/**
 * Persist secrets object.
 * @param {string} brainDir
 * @param {object} secrets
 */
export async function saveSecrets(brainDir, secrets, { onlyIfMissing = false } = {}) {
  const filePath = resolveSecretsPath(brainDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const password = secretsPassword();

  if (!password) throw new Error('TR_SECRETS_PASSWORD or TR_MASTER_PASSWORD is required to write secrets');
  const buf = await encryptSecrets(secrets, password);
  if (onlyIfMissing) installMissingSecretsBuffer(filePath, buf);
  else writeFileSecure(filePath, buf, { mode: 0o600 });
}

export async function validateSecretsBuffer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const password = secretsPassword();
  if (!password) throw new Error('Unlock auth to validate encrypted credentials');
  if (isPlainJsonStore(buf)) throw new Error('Plaintext credential import refused; encrypted native auth store required');
  const parsed = await decryptSecrets(buf, password);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid encrypted credential payload');
  return true;
}

/** Validate then atomically replace the encrypted secrets store. */
function installMissingSecretsBuffer(filePath, buffer) {
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, buffer, { mode: 0o600, flag: 'wx' });
    // A hard-link publishes the complete encrypted file without replacing a
    // store created by another process while encryption/validation awaited.
    fs.linkSync(temporary, filePath);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export async function replaceSecretsBufferAtomic(brainDir, buffer, { actor = 'mesh-sync', action = 'mesh_sync_replace', onlyIfMissing = false } = {}) {
  await validateSecretsBuffer(buffer);
  const filePath = resolveSecretsPath(brainDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (onlyIfMissing) {
    installMissingSecretsBuffer(filePath, buffer);
    await appendAuditAsync(brainDir, { action, key: '(encrypted-store)', actor });
    return { success: true, path: filePath };
  }
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, buffer, { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } finally {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
  }
  await appendAuditAsync(brainDir, { action, key: '(encrypted-store)', actor });
  return { success: true, path: filePath };
}

export function ensureMeta(secrets) {
  if (!secrets[META_KEY] || typeof secrets[META_KEY] !== 'object') {
    secrets[META_KEY] = { keys: {}, version: 1 };
  }
  if (!secrets[META_KEY].keys) secrets[META_KEY].keys = {};
  return secrets;
}

export function appendAudit(brainDir, event) {
  const auditPath = resolveAuditPath(brainDir);
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  const row = {
    ts: new Date().toISOString(),
    ...event,
    // never include values
  };
  appendAuthMetadata(auditPath, row);
}

/** appendAudit for async callers: it never blocks the server's event loop. */
export async function appendAuditAsync(brainDir, event) {
  const auditPath = resolveAuditPath(brainDir);
  fs.mkdirSync(path.dirname(auditPath), { recursive: true });
  await appendAuthMetadataAsync(auditPath, { ts: new Date().toISOString(), ...event });
}
