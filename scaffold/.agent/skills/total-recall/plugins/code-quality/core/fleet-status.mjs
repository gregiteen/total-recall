import { fleetCoverage } from './coverage.mjs';
import { DEFAULT_ACTIVE_DAYS } from './fleet.mjs';

const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const FAILURE = new Set(['infrastructure', 'unparsed-failure', 'failed']);
const VERIFIED_VERDICTS = new Set(['clean', 'partial', 'stale', ...FAILURE]);

export async function fleetStatus({ includeFindings = false } = {}) {
  const coverage = await fleetCoverage();
  return summarizeFleet(coverage.projects, { includeFindings });
}

export function summarizeFleet(projects, { includeFindings = false, now = new Date() } = {}) {
  const counts = { registered: projects.length, active: 0, affected: 0, missingPaths: 0 };
  const anomalies = {
    'gates-uncovered': 0,
    'report-missing': 0,
    'report-unverified': 0,
    'report-stale': 0,
    'report-partial': 0,
    'gate-failure': 0,
  };
  const findings = [];

  for (const project of projects) {
    if (!project.exists) counts.missingPaths++;
    if (!project.active) continue;
    counts.active++;
    const report = project.report;
    const verdict = report?.status ?? 'missing';
    const revision = REVISION.test(report?.revision ?? '') ? report.revision : null;
    const currentRevision = REVISION.test(report?.currentRevision ?? '') ? report.currentRevision : null;
    const stale = verdict === 'stale' || (revision && currentRevision && revision !== currentRevision) || report?.changedSinceRun > 0;
    const at = report?.at ?? null;
    const observedTime = Date.parse(at);
    const kinds = [];

    if (!project.covered) kinds.push('gates-uncovered');
    if (verdict === 'missing') {
      kinds.push('report-missing');
    } else {
      if (!VERIFIED_VERDICTS.has(verdict) || !revision || !currentRevision ||
          !Number.isFinite(observedTime) || observedTime > now.getTime()) {
        kinds.push('report-unverified');
      }
      if (stale) kinds.push('report-stale');
      if (verdict === 'partial' || report?.skipped > 0) kinds.push('report-partial');
      if (FAILURE.has(verdict)) kinds.push('gate-failure');
    }
    if (!kinds.length) continue;

    counts.affected++;
    for (const kind of kinds) anomalies[kind]++;
    if (includeFindings) {
      findings.push({
        project: project.name,
        kinds,
        gateConfiguration: project.state,
        report: { verdict, at, revision, currentRevision, blocking: report?.blocking ?? null, skipped: report?.skipped ?? null },
      });
    }
  }

  let status = 'healthy';
  if (counts.affected || counts.missingPaths) status = 'degraded';
  if (counts.active === 0) status = 'unobserved';
  return {
    schema: 'code-quality.fleet-status/v1',
    plugin: 'code-quality',
    scope: 'node-local',
    observedAt: now.toISOString(),
    activeDays: DEFAULT_ACTIVE_DAYS,
    status,
    counts,
    anomalies,
    ...(includeFindings ? { findings } : {}),
  };
}
