import fs from 'node:fs';
import path from 'node:path';
import { JsonlEventStore } from '@ssss/cli/events';
import { logger } from './logger.mjs';
import { RULE_CATEGORIES } from './context-policy.mjs';
import { prepareEffectiveInstructions, prepareRuleArtifacts, publishPreparedRuleJournal, RULE_JOURNAL_SEGMENT, ruleJournalSnapshot } from './prepared-rules.mjs';
import { loadNodes } from './vault.mjs';
import { globalBrainDirFor, isBrainEnabled, readBrainToggles, readRegisteredProjects } from './brain-registry.mjs';
import { readProjectId } from './project-id.mjs';

const WORKSPACE = 'default';
const MUTATION_ACTIONS = new Set(['create', 'replace', 'patch', 'delete']);

function extendsJournal(previous, current) {
  return previous.every((file, index) => {
    const candidate = current[index];
    if (!candidate || candidate.identity !== file.identity) return false;
    if (file.archive !== Infinity) {
      return candidate.name === file.name && candidate.size === file.size && candidate.stamp === file.stamp;
    }
    return candidate.size > file.size || (candidate.size === file.size &&
      (candidate.archive !== Infinity || candidate.stamp === file.stamp));
  });
}
const relevant = event => event.event_type === 'ssss.mutation' && event.workspace_id === WORKSPACE &&
  event.primitive_id === 'ssss:memory' && MUTATION_ACTIONS.has(event.action) && typeof event.subject === 'string' &&
  (RULE_CATEGORIES.has(event.subject.split('/')[0]) || event.subject.startsWith('decisions/'));

/** Listen only to the canonical vault's local workspace journal. The existing daemon owns the writer. */
export function startPreparedRuleWatcher({ vaultDir, derivedDir, debounceMs = 100, canPublish = () => true, onReady = () => {} }) {
  const eventsDir = path.join(vaultDir, '.events');
  fs.mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
  const store = new JsonlEventStore(eventsDir);
  let lastJournal = null;
  let cursor = 0;
  let timer, pending = false, running = false, stopped = false;

  async function update() {
    timer = null;
    running = true;
    pending = false;
    try {
      if (!canPublish()) return;
      const journal = ruleJournalSnapshot(eventsDir);
      const revision = JSON.stringify(journal);
      if (lastJournal && revision === JSON.stringify(lastJournal)) {
        publishPreparedRuleJournal(derivedDir, journal);
        onReady();
        return;
      }

      // SSSS cursors count records across archives and live. Abandon a cursor
      // whose prefix was replaced or trimmed, rather than skipping new writes.
      const continueReplay = lastJournal && extendsJournal(lastJournal, journal);
      let next = continueReplay ? cursor : 0;
      let dirty = !continueReplay;
      for await (const record of store.replay({ workspaceId: WORKSPACE, cursor: next })) {
        next = record.cursor;
        dirty ||= relevant(record.event);
      }
      if (stopped) return;
      const nodes = dirty ? loadNodes(vaultDir) : null;
      if (revision !== JSON.stringify(ruleJournalSnapshot(eventsDir))) {
        pending = true;
        return;
      }
      if (!canPublish()) return;
      if (nodes) {
        const result = prepareRuleArtifacts(derivedDir, nodes, { journalManaged: true });
        if (result.activated) logger.info('prepared-rules', 'Local rule artifacts prepared', result);
      }
      publishPreparedRuleJournal(derivedDir, journal);
      cursor = next;
      lastJournal = journal;
      onReady();
    } catch (error) {
      lastJournal = null;
      logger.warn('prepared-rules', 'Local rule artifacts unavailable', { code: error.code || error.name });
    } finally {
      running = false;
      if (pending) schedule();
    }
  }

  function schedule() {
    if (stopped) return;
    pending = true;
    if (running || timer) return;
    timer = setTimeout(update, debounceMs);
    timer.unref();
  }

  const watcher = fs.watch(eventsDir, { persistent: false }, (_type, name) => {
    if (!name || RULE_JOURNAL_SEGMENT.test(String(name))) schedule();
  });
  watcher.on('error', error => logger.warn('prepared-rules', 'Canonical journal watch unavailable', { code: error.code || error.name }));
  // Reconcile a dropped file event or a reader that saw an append in progress.
  const reconcile = setInterval(schedule, 30_000);
  reconcile.unref();
  schedule();

  return {
    stop() {
      stopped = true;
      watcher.close();
      clearTimeout(timer);
      clearInterval(reconcile);
    },
  };
}

/** Never follow a project vault or its projection directory into another brain. */
function localDirectory(dir, { optional = false } = {}) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && fs.realpathSync(dir) === dir ? stat : null;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return true;
    return null;
  }
}

function ownsDaemonSlot(brainDir) {
  // A dedicated daemon holds this file throughout its writes. Uncertain leases
  // stay with that daemon until ordinary daemon recovery has resolved them.
  try {
    fs.lstatSync(path.join(brainDir, 'daemon.pid'));
    return true;
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

function registeredProject(row, toggles) {
  if (typeof row.path !== 'string' || typeof row.brainDir !== 'string' ||
      !path.isAbsolute(row.path) || !path.isAbsolute(row.brainDir)) return null;
  try {
    const root = fs.realpathSync(row.path);
    const brain = path.resolve(row.brainDir);
    if (!['.agent', '.agents'].some(dir => brain === path.join(root, dir, 'skills', 'total-recall')) ||
        toggles[brain] === false || !localDirectory(brain) || ownsDaemonSlot(brain) ||
        (row.project_id && readProjectId(brain) !== row.project_id)) return null;
    const vault = path.join(brain, 'memory-vault');
    const derived = path.join(brain, 'memory-derived');
    const stat = localDirectory(vault);
    if (!stat || !localDirectory(path.join(vault, '.events'), { optional: true }) ||
        !localDirectory(derived, { optional: true })) return null;
    return { brain, vault, derived, projectRoot: root, identity: `${stat.dev}:${stat.ino}` };
  } catch { return null; }
}

/** The selected daemon owns one local cache plus its registered projects without dedicated daemons. */
export function startPreparedRuleWatchers({
  brainDir, globalBrainDir = globalBrainDirFor(), refreshMs = 30_000, debounceMs = 100,
}) {
  const selectedBrain = path.resolve(brainDir);
  const ownBrain = fs.realpathSync(selectedBrain);
  const globalAlias = path.resolve(globalBrainDir);
  let sharedBrain = globalAlias;
  try { sharedBrain = fs.realpathSync(globalAlias); } catch { /* A missing shared generation stays unavailable. */ }
  const ownRoot = path.resolve(ownBrain, '../../..');
  const ownProject = ownBrain !== sharedBrain &&
    ['.agent', '.agents'].some(dir => ownBrain === path.join(ownRoot, dir, 'skills', 'total-recall')) ? ownRoot : null;
  const ownEnabled = toggles => isBrainEnabled(selectedBrain, { toggles }) && isBrainEnabled(ownBrain, { toggles });
  const owned = new Map();
  let stopped = false;

  function projects(toggles) {
    const result = new Map();
    for (const row of readRegisteredProjects(ownBrain)) {
      const target = registeredProject(row, toggles);
      if (target && target.brain !== ownBrain) result.set(target.brain, target);
    }
    return result;
  }

  function publishInstructions(origin) {
    for (const target of owned.values()) {
      if (!target.projectRoot || (origin !== sharedBrain && target.brain !== origin)) continue;
      try {
        if (!target.canPublish()) continue;
        const toggles = readBrainToggles(globalAlias, { strict: true });
        const sharedEnabled = isBrainEnabled(sharedBrain, { toggles }) && isBrainEnabled(globalAlias, { toggles }) &&
          (sharedBrain !== ownBrain || ownEnabled(toggles));
        const sharedDerived = path.join(sharedBrain, 'memory-derived');
        if (sharedEnabled && !localDirectory(sharedDerived)) continue;
        prepareEffectiveInstructions({
          projectRoot: target.projectRoot, project: target.derived, shared: sharedEnabled ? sharedDerived : null,
        }, layer => loadNodes(layer === 'project' ? target.vault : path.join(sharedBrain, 'memory-vault')));
      } catch (error) {
        // Either source pointer can lag the other during a commit. The next
        // settled watcher (or the normal reconciliation) retries the pair.
        if (error.code !== 'ENOENT') logger.debug('prepared-rules', 'Prepared project instructions not activated', { code: error.code || error.name });
      }
    }
  }

  function refresh() {
    if (stopped) return;
    const desired = new Map();
    try {
      const toggles = readBrainToggles(ownBrain, { strict: true });
      const vault = path.join(ownBrain, 'memory-vault');
      const derived = path.join(ownBrain, 'memory-derived');
      if (ownEnabled(toggles)) {
        const stat = localDirectory(vault);
        if (stat && localDirectory(path.join(vault, '.events'), { optional: true }) &&
            localDirectory(derived, { optional: true })) {
          desired.set(ownBrain, { brain: ownBrain, vault, derived, projectRoot: ownProject, identity: `${stat.dev}:${stat.ino}` });
        }
      }
      for (const [brain, target] of projects(toggles)) desired.set(brain, target);
    } catch (error) {
      logger.warn('prepared-rules', 'Local project watcher registrations unavailable', { code: error.code || error.name });
    }

    for (const [brain, current] of owned) {
      if (desired.get(brain)?.identity !== current.identity) {
        current.stop();
        owned.delete(brain);
      }
    }
    for (const target of desired.values()) {
      if (owned.has(target.brain)) continue;
      try {
        const canPublish = () => {
          const toggles = readBrainToggles(ownBrain, { strict: true });
          const vault = localDirectory(target.vault);
          if (stopped || !vault || `${vault.dev}:${vault.ino}` !== target.identity ||
              !localDirectory(target.derived, { optional: true })) return false;
          return target.brain === ownBrain
            ? ownEnabled(toggles)
            : readRegisteredProjects(ownBrain).some(row => typeof row.brainDir === 'string' &&
              path.resolve(row.brainDir) === target.brain && registeredProject(row, toggles)?.identity === target.identity);
        };
        const watcher = startPreparedRuleWatcher({
          vaultDir: target.vault, derivedDir: target.derived, debounceMs, canPublish,
          onReady: () => publishInstructions(target.brain),
        });
        owned.set(target.brain, { ...target, canPublish, stop: () => watcher.stop() });
      } catch (error) {
        logger.warn('prepared-rules', 'A registered local rule watcher could not start', { code: error.code || error.name });
      }
    }
  }

  refresh();
  const timer = setInterval(refresh, refreshMs);
  timer.unref();
  return {
    refresh,
    stop() {
      stopped = true;
      clearInterval(timer);
      for (const watcher of owned.values()) watcher.stop();
      owned.clear();
    },
  };
}
