import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { executeOnNode, hostModule } from './executor.mjs';
import { manifest } from './evaluation-cases.mjs';
import { configDir } from './paths.mjs';

const suite = 'lesson-recovery-v1';
const commitPattern = /^[a-f0-9]{40}$/;
const states = ['passed', 'failed', 'infrastructure'];
const hashPattern = /^[a-f0-9]{64}$/;

async function ledger() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'evaluation-batches.jsonl'), 'meta-harness');
}

function checkedCases(measurement, split, revisions) {
  if (measurement?.split !== split || !/^v\d+\.\d+\.\d+$/.test(measurement.runtime ?? '') ||
      !Number.isInteger(measurement.elapsedMs) || measurement.elapsedMs < 0) throw new Error('Invalid worker receipt');
  const expected = manifest(split);
  const read = side => {
    const report = measurement[side];
    if (report?.commit !== revisions[side] || !hashPattern.test(report.lock) || report.cases?.length !== expected.length) {
      throw new Error('Worker source or case count mismatch');
    }
    return report.cases.map((item, index) => {
      const { surface, id } = expected[index];
      if (item?.id !== id || item.surface !== surface || !states.includes(item.state) ||
          !Number.isInteger(item.elapsedMs) || item.elapsedMs < 0) throw new Error('Invalid worker case result');
      return { state: item.state, elapsedMs: item.elapsedMs };
    });
  };
  const baseline = read('baseline');
  const candidate = read('candidate');
  return expected.map((item, index) => ({ ...item, baseline: baseline[index], candidate: candidate[index] }));
}

export function summarizeEvaluation(workers) {
  const cases = workers.flatMap(worker => worker.cases);
  const summary = ['cli', 'lessons'].map(surface => {
    const rows = cases.filter(item => item.surface === surface);
    return {
      surface,
      cases: rows.length,
      baselinePassed: rows.filter(item => item.baseline.state === 'passed').length,
      candidatePassed: rows.filter(item => item.candidate.state === 'passed').length,
      fixes: rows.filter(item => item.baseline.state === 'failed' && item.candidate.state === 'passed').length,
      regressions: rows.filter(item => item.baseline.state === 'passed' && item.candidate.state === 'failed').length,
    };
  });
  const infrastructureFailures = workers.filter(worker => worker.error).length +
    cases.filter(item => item.baseline.state === 'infrastructure' || item.candidate.state === 'infrastructure').length;
  const verdict = infrastructureFailures ? 'incomplete'
    : cases.some(item => item.candidate.state !== 'passed') ? 'rejected'
    : summary.some(item => item.fixes) ? 'verified' : 'no-improvement';
  return { summary, infrastructureFailures, verdict };
}

async function evaluate({ target, repository, split }, revisions) {
  const node = target.hostname;
  try {
    const measurement = await executeOnNode(node, { operation: 'evaluation', repository, split, ...revisions, timeoutMs: 370_000 });
    return { node, split, runtime: measurement.runtime, elapsedMs: measurement.elapsedMs, cases: checkedCases(measurement, split, revisions),
      dependencyLocks: { baseline: measurement.baseline.lock, candidate: measurement.candidate.lock } };
  } catch (error) {
    return { node, split, elapsedMs: null, cases: [], error: String(error?.message || error).slice(0, 240) };
  }
}

export async function runEvaluationBatch({ baseline, candidate, node, source, verifyNode, verifySource }) {
  if (!commitPattern.test(baseline ?? '') || !commitPattern.test(candidate ?? '') || baseline === candidate) {
    throw new Error('Supply two distinct full Git commit IDs');
  }
  if (!path.isAbsolute(source ?? '') || !path.isAbsolute(verifySource ?? '')) throw new Error('Supply the absolute checkout on each node');
  const mesh = await hostModule('mesh');
  const primary = node && mesh.findMeshNode(node);
  const verifier = verifyNode && mesh.findMeshNode(verifyNode);
  if (!primary?.hostname || !verifier?.hostname || primary.hostname === verifier.hostname ||
      (primary.ip && primary.ip === verifier.ip) || (primary.self && verifier.self)) {
    throw new Error('Choose two distinct recorded Mesh nodes');
  }
  const revisions = { baseline, candidate };
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const workerSource = fs.readFileSync(new URL('./evaluation-cases.mjs', import.meta.url), 'utf8');
  const work = [
    { target: primary, repository: source, split: 'development' },
    { target: verifier, repository: verifySource, split: 'verification' },
  ];
  const workers = await Promise.all(work.map(config => evaluate(config, revisions)));
  const finishedAt = new Date().toISOString();
  const result = summarizeEvaluation(workers);
  const report = { owner: 'meta-harness', schemaVersion: 1, id: randomUUID(), suite, startedAt, finishedAt,
    elapsedMs: Math.round(performance.now() - start), revisions, corpusHash: createHash('sha256').update(workerSource).digest('hex'),
    providerCalls: 0, workers, ...result };
  await (await ledger()).appendAsync(report);
  return report;
}

export async function latestEvaluationBatch() {
  const [report] = (await ledger()).readTail(1);
  if (!report) return { ok: true, state: 'empty' };
  const { id, suite: name, finishedAt, elapsedMs, revisions, corpusHash, providerCalls, summary, verdict, infrastructureFailures } = report;
  const workers = report.workers.map(({ node, split, runtime, elapsedMs: duration, error, cases }) => ({
    node, split, runtime, elapsedMs: duration, ...(error ? { unavailable: true } : {}), cases,
  }));
  return { ok: true, state: 'observed', batch: { id, suite: name, finishedAt, elapsedMs, revisions, corpusHash,
    providerCalls, summary, verdict, infrastructureFailures, workers } };
}
