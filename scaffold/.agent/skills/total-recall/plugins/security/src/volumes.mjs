import { execFileSync } from 'node:child_process';
import { opendir, readdir } from 'node:fs/promises';
import path from 'node:path';

const VOLUMES = '/Volumes';

function failure(error) {
  return { code: typeof error.code === 'string' ? error.code : 'UNKNOWN', message: error.message };
}

function diskutil(...args) {
  const plist = execFileSync('/usr/sbin/diskutil', args, { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
    input: plist, encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe']
  }));
}

function mountMetadata(target, apfsVolumes) {
  try {
    const info = diskutil('info', '-plist', target);
    const apfs = apfsVolumes.get(info.DeviceIdentifier);
    return {
      name: info.VolumeName ?? null,
      mountPoint: info.MountPoint ?? null,
      wholeDisk: info.ParentWholeDisk ?? null,
      apfsContainer: info.APFSContainerReference ?? null,
      apfsRoles: apfs?.volume.Roles ?? null,
      physicalStores: apfs?.container.PhysicalStores?.map(store => store.DeviceIdentifier) ?? null,
      internal: info.Internal ?? null,
      fileSystem: info.FilesystemType ?? null,
      encrypted: info.Encrypted ?? info.FileVault ?? null,
      locked: info.Locked ?? null
    };
  } catch (error) {
    return { error: failure(error) };
  }
}

async function probeDirectory(target) {
  try {
    const directory = await opendir(target);
    try { await directory.read(); }
    finally { await directory.close(); }
    return { status: 'readable' };
  } catch (error) {
    const status = ['EPERM', 'EACCES'].includes(error.code) ? 'denied' : 'unavailable';
    return { status, error: failure(error) };
  }
}

export async function volumeProbeCommand(args) {
  if (process.platform !== 'darwin') throw new Error('Volume probes require macOS');
  const paths = args.filter(arg => arg !== '--json');
  if (paths.some(target => !path.isAbsolute(target))) {
    throw new Error('Use absolute paths with security volume-probe [path ...] [--json]');
  }
  const targets = paths.length ? paths : (await readdir(VOLUMES, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => path.join(VOLUMES, entry.name)).sort();
  const apfsVolumes = new Map();
  let apfsDiscoveryError;
  try {
    for (const container of diskutil('apfs', 'list', '-plist').Containers ?? []) {
      for (const volume of container.Volumes ?? []) {
        apfsVolumes.set(volume.DeviceIdentifier, { container, volume });
      }
    }
  } catch (error) {
    apfsDiscoveryError = failure(error);
  }
  const volumes = [];
  for (const target of new Set(targets)) {
    volumes.push({ path: target, directory: await probeDirectory(target), mount: mountMetadata(target, apfsVolumes) });
  }
  const ok = volumes.every(volume => volume.directory.status === 'readable');
  console.log(JSON.stringify({ schema: 'security-volume-probe/v1', platform: process.platform, processId: process.pid, ok, apfsDiscoveryError, volumes }, null, 2));
  if (!ok) process.exitCode = 1;
}
