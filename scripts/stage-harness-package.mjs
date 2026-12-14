import fs from 'node:fs';
import path from 'node:path';

function isPackagePath(file) {
  return !/[\\:]/.test(file) && !file.includes('\0') &&
    file.split('/').every((part) => part && part !== '.' && part !== '..');
}

export async function stageHarnessPackage(tarball, dependencies, prefix) {
  const prefixBin = path.join(prefix, 'bin');
  fs.mkdirSync(prefixBin, { recursive: true });
  const packageName = 'total-recall-brain';
  const packageDir = path.join(prefix, 'lib', 'node_modules', packageName);
  const { extract } = await import('tar');
  fs.mkdirSync(packageDir, { recursive: true });
  await extract({
    file: tarball,
    cwd: packageDir,
    strip: 1,
    strict: true,
    preserveOwner: false,
    onEntry(entry) {
      const file = entry.type === 'Directory' ? entry.path.replace(/\/$/, '') : entry.path;
      if (file === 'package' && entry.type === 'Directory') return;
      if (!file.startsWith('package/') || !isPackagePath(file) ||
          file.split('/')[1].toLowerCase() === 'node_modules' ||
          !['File', 'Directory'].includes(entry.type)) {
        throw new Error(`Unexpected npm archive entry (${entry.type}): ${entry.path}`);
      }
    },
  });

  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  if (manifest.name !== packageName || typeof manifest.bin?.['total-recall'] !== 'string') {
    throw new Error(`Expected an npm package for ${packageName} with a total-recall executable`);
  }
  for (const [name, file] of Object.entries(manifest.bin)) {
    if (!isPackagePath(name) || name.includes('/') || typeof file !== 'string' || !isPackagePath(file)) {
      throw new Error(`Invalid packaged executable: ${name}`);
    }
    const target = path.join(packageDir, file);
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Missing packaged executable: ${file}`);
    }
    fs.chmodSync(target, 0o777 & ~process.umask());
    fs.symlinkSync(path.relative(prefixBin, target), path.join(prefixBin, name));
  }

  // Link after extraction and bin setup so neither can write into the shared dependency tree.
  fs.symlinkSync(dependencies, path.join(packageDir, 'node_modules'), 'dir');
}

