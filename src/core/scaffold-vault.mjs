import fs from 'node:fs';
import path from 'node:path';

/** Public product guidance intentionally seeded into a new Total Recall brain. */
export const PUBLIC_SCAFFOLD_VAULT_SEEDS = Object.freeze([
  'invariants/operating-instructions.md',
]);

/** Return every file or symlink in the scaffold vault outside its public seed set. */
export function findUnapprovedScaffoldVaultEntries(vaultRoot) {
  const allowed = new Set(PUBLIC_SCAFFOLD_VAULT_SEEDS.map(file => `memory-vault/${file}`));
  const entries = [];
  if (!fs.existsSync(vaultRoot)) return entries;

  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      entries.push({
        path: path.relative(path.dirname(vaultRoot), absolute).split(path.sep).join('/'),
        symlink: entry.isSymbolicLink(),
      });
    }
  };

  visit(vaultRoot);
  return entries.filter(entry => entry.symlink || !allowed.has(entry.path))
    .map(entry => entry.path)
    .sort();
}
