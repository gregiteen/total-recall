import fs from 'node:fs';
import path from 'node:path';

const DOCUMENTS = ['AUDIT', 'PRD', 'ARCHITECTURE', 'DEVELOPMENT_PLAN', 'PROJECT_TRACKER'];
const LANES = ['in-progress', 'planned', 'backlog', 'blocked', 'completed', 'archived'];
const safeId = /^[a-z][a-z0-9-]{1,63}$/;
function directory(root, segment, create = false) {
  const target = path.join(root, segment);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Unsafe project directory: ' + target);
  if (!stat && create) fs.mkdirSync(target);
  return target;
}
function fileExists(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return Boolean(stat?.isFile() && !stat.isSymbolicLink());
}

export async function provisionProject({ projectRoot, dryRun = false }) {
  const root = fs.realpathSync(projectRoot);
  const manifestFile = path.join(root, 'plugin.json');
  if (!fs.existsSync(manifestFile)) return { ok: true, summary: 'Not a plugin repository; no plugin suite needed.' };
  if (!fileExists(manifestFile)) throw new Error('Unsafe plugin manifest');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (!safeId.test(manifest.id || '')) throw new Error('Invalid plugin ID');
  const prefix = manifest.id.replace(/-/g, '_').toUpperCase();
  const docs = directory(root, 'docs');
  const projects = directory(docs, 'projects');
  const existing = [];
  for (const lane of LANES) {
    const folder = directory(projects, lane);
    if (!fs.existsSync(folder)) continue;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('Unsafe project suite link: ' + entry.name);
      if (!entry.isDirectory()) continue;
      const suite = path.join(folder, entry.name);
      const complete = DOCUMENTS.every(doc => fileExists(path.join(suite, entry.name + '_' + doc + '.md')) || fileExists(path.join(suite, doc + '.md')));
      const tracker = [path.join(suite, entry.name + '_PROJECT_TRACKER.md'), path.join(suite, 'PROJECT_TRACKER.md')].find(fileExists);
      const logged = tracker && /^##\s+(?:\d+\.\s+)?Action Log\s*$/im.test(fs.readFileSync(tracker, 'utf8'));
      existing.push({ name: entry.name, lane, complete: complete && logged });
    }
  }
  if (existing.length) {
    const active = existing.filter(x => !['completed', 'archived'].includes(x.lane));
    if (active.length > 1) throw new Error('Multiple active project document suites; consolidate into one canonical suite without deleting source evidence.');
    const canonical = active.length ? active : existing.filter(x => x.lane === 'completed');
    if (canonical.some(x => !x.complete)) throw new Error('Existing project documentation is incomplete; reconcile it without overwriting.');
    return { ok: true, summary: 'Preserved existing project documentation and historical records.' };
  }
  if (dryRun) return { ok: true, summary: 'Would create five Project Manager documents for ' + prefix };
  directory(root, 'docs', true);
  directory(docs, 'projects', true);
  const lane = directory(projects, 'in-progress', true);
  const suite = path.join(lane, prefix);
  const title = String(manifest.name || manifest.id).replace(/[\r\n]/g, ' ');
  const desc = String(manifest.description || '').replace(/[\r\n]/g, ' ');
  const head = suffix => '# ' + prefix + ' — ' + suffix + '\n\n';
  const bodies = {
    AUDIT: head('Audit') + '> **Audit Status**: In progress\n\n## Scope\n' + title + ': ' + desc + '\n\n## Evidence\nNew scaffold; source, dependency, privacy, integration and baseline quality audit remain pending. Do not mark complete until verified.\n',
    PRD: head('Product Requirements') + '## Mission\n' + desc + '\n\n## Requirements\nPending operator requirements and completed audit. Include typed CLI, SSSS contracts, bespoke Home, privacy and acceptance tests.\n',
    ARCHITECTURE: head('Architecture') + '## Boundaries\nUse Total Recall capability discovery, existing owner plugins and SSSS. Define domain contracts and permissions after approved requirements; no separate memory system.\n\n## Design\nPending owner-specific architecture and Home design.\n',
    DEVELOPMENT_PLAN: head('Development Plan') + '## Phases\n1. Complete audit.\n2. Validate PRD.\n3. Define architecture and owner reuse.\n4. Implement and test CLI, capability, SSSS and bespoke Home.\n5. Verify quality, authorized release and live deployment.\n',
    PROJECT_TRACKER: head('Project Tracker') + '## Tasks\n- [ ] AUDIT Complete source and requirements audit.\n- [ ] PRD Approve requirements.\n- [ ] ARCH Define contracts and owner reuse.\n- [ ] BUILD Implement capabilities, CLI and bespoke Home.\n\n## Verification and release\n- [ ] VERIFY Run full quality and integration checks.\n- [ ] RELEASE Verify authorized distribution and live operation.\n\n## Action Log\n\n| UTC | Actor | Action | Verification |\n|---|---|---|---|\n| ' + new Date().toISOString() + ' | Project Manager | Created five-document starter suite | Audit and release verification pending |\n',
  };
  const stage = fs.mkdtempSync(path.join(projects, '.project-scaffold-'));
  try {
    for (const doc of DOCUMENTS) fs.writeFileSync(path.join(stage, prefix + '_' + doc + '.md'), bodies[doc], { flag: 'wx' });
    if (fs.lstatSync(suite, { throwIfNoEntry: false })) throw new Error('Project suite appeared during provisioning; preserve it.');
    fs.renameSync(stage, suite);
  } finally {
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
  }
  return { ok: true, summary: 'Created five Project Manager documents in docs/projects/in-progress/' + prefix };
}
