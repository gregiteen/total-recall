/** Read-only, exact-checkout projection for the native local attention contract. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isBlockedWorkspace, isExcludedWorkspace, initialState } from './coordinator.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const freshnessMs = 15 * 60 * 1000;
const unavailable = () => ({status:'unavailable',facts:[]});
const notObserved = () => ({status:'not-observed',facts:[]});
const active = p => p.lane !== 'completed' && p.status !== 'archived';

export function projectAttention({projectRoot, registrations, snapshot, held = false, now = Date.now()}) {
  if (held || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) return notObserved();
  const matched = registrations.filter(r => typeof r.path === 'string' &&
    path.isAbsolute(r.path) && path.resolve(r.path) === projectRoot);
  if (matched.length !== 1 || matched[0].enabled !== true) return notObserved();
  if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.rows)) return unavailable();
  const at = Date.parse(snapshot.observedAt);
  if (!Number.isFinite(at) || at > now + 60000) return unavailable();
  const rows = snapshot.rows.filter(r => r.key === projectRoot);
  if (rows.length !== 1) return rows.length ? unavailable() : notObserved();
  const row = rows[0];
  const expectedId = matched[0].project_id;
  if (uuid.test(expectedId ?? '') && row.repositoryId !== expectedId.toLowerCase()) return unavailable();
  if (row.availability !== 'observed' || !Array.isArray(row.projects))
    return {status:'unavailable', observedAt:snapshot.observedAt, facts:['Checkout observation unavailable.']};
  if (now - at > freshnessMs)
    return {status:'stale', observedAt:snapshot.observedAt, facts:['Last observation is older than three monitoring intervals; current state is unknown.']};
  const projects = row.projects.filter(active);
  const git = row.git ?? {};
  const facts = [];
  if (['clean','dirty','conflicted','non-git'].includes(git.state)) {
    facts.push('Git state: ' + git.state + (Number.isSafeInteger(git.unmerged) && git.unmerged > 0 ? '; unmerged paths: ' + git.unmerged : ''));
    if (/^[0-9a-f]{40,64}$/i.test(git.head ?? '')) facts.push('Observed HEAD: ' + git.head);
  } else facts.push('Git status unavailable; cleanliness unknown.');
  const counts = new Map();
  for (const p of projects) {
    const status = typeof p.status === 'string' ? p.status : 'unknown';
    counts.set(status,(counts.get(status)??0)+1);
  }
  facts.push('Active project records: ' + projects.length + (counts.size ? ' (' + [...counts].sort().map(([s,n])=>s+': '+n).join(', ') + ')' : ''));
  for (const p of projects.slice(0,3)) facts.push('Project '+p.name+': '+p.status);
  // A recent batch for this exact checkout, not the latest fleet-wide batch.
  const batches = snapshot.feed?.batches ?? [];
  const recent = [...batches].reverse().find(b => Number.isFinite(Date.parse(b.observedAt)) &&
    now - Date.parse(b.observedAt) <= freshnessMs && Date.parse(b.observedAt) <= at &&
    b.changes?.some(c => c.key === projectRoot && c.repositoryId === row.repositoryId));
  if (recent) {
    const current = new Set(projects.map(p=>p.key));
    const changes = recent.changes.filter(c => c.key === projectRoot && c.repositoryId === row.repositoryId);
    const names = [...new Set(changes.flatMap(c => (c.projects ?? []).filter(p=>current.has(p.key)).map(p=>p.after?.name ?? p.before?.name)).filter(Boolean))];
    if (names.length) facts.push('Recent observed document changes: '+names.slice(0,3).join(', ') + (names.length>3 ? ' (and '+(names.length-3)+' more)' : ''));
    if (changes.some(c=>c.recovered?.includes('unmerged-paths'))) facts.push('An unmerged-path recovery was observed; this is not proof of semantic merge correctness.');
  }
  return {status:'observed',observedAt:snapshot.observedAt,facts:facts.slice(0,8)};
}

export async function readAttention({projectRoot, packageRoot, signal}) {
  if (signal?.aborted || !path.isAbsolute(packageRoot ?? '')) return unavailable();
  try {
    const host = name => import(pathToFileURL(path.join(packageRoot,'src','core',name+'.mjs')).href);
    const [{globalBrainDirFor,readRegisteredProjects,readBrainToggles},{PluginStateStore}] = await Promise.all([host('brain-registry'),host('plugin-state-store')]);
    if (signal?.aborted) return unavailable();
    const brain = globalBrainDirFor();
    const toggles = readBrainToggles(brain,{strict:true});
    const registrations = readRegisteredProjects(brain).filter(r=>typeof r.path==='string' &&
      path.isAbsolute(r.path) && path.resolve(r.path)===projectRoot).map(r=>({...r,enabled:typeof r.brainDir==='string' &&
      path.isAbsolute(r.brainDir) && toggles[path.resolve(r.brainDir)]!==false}));
    if (registrations.length!==1 || registrations[0].enabled!==true) return notObserved();
    const directory = path.join(brain,'config','project-manager');
    const state = new PluginStateStore(path.join(directory,'portfolio'),'project-manager').read(initialState());
    if (isBlockedWorkspace(projectRoot,state) || isExcludedWorkspace(projectRoot,state)) return notObserved();
    const snapshot = new PluginStateStore(path.join(directory,'observation'),'project-manager').read(null);
    return projectAttention({projectRoot,registrations,snapshot});
  } catch {return unavailable();}
}
