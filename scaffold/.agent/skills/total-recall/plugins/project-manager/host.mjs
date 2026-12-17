import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function hostCore(module) {
  const root = process.env.TR_PACKAGE_ROOT;
  if (!root) return import(`total-recall-brain/src/core/${module}.mjs`);
  if (!path.isAbsolute(root)) throw new Error('Invalid Total Recall host package root');
  return import(pathToFileURL(path.join(root, 'src', 'core', `${module}.mjs`)));
}
