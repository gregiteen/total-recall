/** Scope search and shadow detection for composed commands. */
import fs from 'node:fs';
import path from 'node:path';
import { builtinCommandNames } from './command.mjs';
import { EXIT_CODES } from './contract.mjs';
import { globalAgentDir, globalBrain } from './store-paths.mjs';
import { directoryEntries, entryTargets, groupIds, legacyGroupDir, projectRoot, scopedStoreEntries, scopes } from './store.mjs';

let legacyNoticePrinted = false;

export function noticeLegacy() {
  if (legacyNoticePrinted) return;
  legacyNoticePrinted = true;
  console.error('Using a legacy command folder. Run total-recall command migrate to import it.');
}

export function resolveGroupDirs(cwd) {
  return groupIds(cwd).map(legacyGroupDir);
}

export function legacyCommandTargets({ cwd = process.cwd(), groupDirs = resolveGroupDirs(cwd) } = {}) {
  const root = projectRoot(cwd);
  return [
    { scope: 'project', dir: path.join(root, '.agent/commands') },
    ...groupDirs.map(dir => ({ scope: 'group', dir })),
    { scope: 'global', dir: path.join(globalAgentDir(), 'commands') },
    { scope: 'global', dir: path.join(root, '.agent/skills/total-recall/integrations') },
    { scope: 'global', dir: path.join(globalBrain(), 'integrations') },
  ].filter(({ dir }, i, all) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
    all.findIndex(item => item.dir === dir) === i);
}

export function getCommandTargets({ cwd = process.cwd(), groupDirs, node, reportLegacy = true } = {}) {
  const store = entryTargets(scopedStoreEntries({ cwd, node, groups: groupDirs?.map(dir => path.basename(dir)) }));
  const legacy = legacyCommandTargets({ cwd, groupDirs });
  if (reportLegacy && legacy.some(({ dir }) => directoryEntries(dir)
    .some(({ name }) => name.endsWith('.mjs') && !name.endsWith('.test.mjs')))) noticeLegacy();
  for (const target of legacy) Object.defineProperty(target, 'legacy', { value: true });
  return scopes.flatMap(scope => [
    ...store.filter(target => target.scope === scope),
    ...legacy.filter(target => target.scope === scope),
  ]);
}

function matchingTargets(name, options = {}) {
  return getCommandTargets({ ...options, reportLegacy: false }).filter(target =>
    (!target.names || target.names.has(name)) && fs.existsSync(path.join(target.dir, `${name}.mjs`)));
}

function builtinWarning(name) {
  return `'${name}' is a built-in Total Recall command; a custom command with that name could never run.`;
}

export function detectShadow(name, { throwOnBuiltin = true } = {}) {
  if (builtinCommandNames().has(name)) {
    if (throwOnBuiltin) throw Object.assign(new Error(builtinWarning(name)), { exitCode: EXIT_CODES.USAGE });
    return { shadows: name, level: 'builtin' };
  }

  const targets = getCommandTargets({ reportLegacy: false });
  const index = targets.findIndex(target =>
    (!target.names || target.names.has(name)) && fs.existsSync(path.join(target.dir, `${name}.mjs`)));
  return index > 0 ? { shadows: name, level: targets[index].scope } : { shadows: null, level: null };
}

export function shadowWarning(name) {
  if (builtinCommandNames().has(name)) return builtinWarning(name);
  const shadowed = matchingTargets(name)[1];
  return shadowed ? `Warning: '${name}' exists in scope '${shadowed.scope}' but will be shadowed by a higher-priority scope.` : null;
}

export function resolveCommand(name, options = {}) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || builtinCommandNames().has(name)) {
    return { path: null, scope: null };
  }
  const target = matchingTargets(name, options)[0];
  if (target?.legacy) noticeLegacy();
  return { path: target ? path.join(target.dir, `${name}.mjs`) : null, scope: target?.scope ?? null };
}
