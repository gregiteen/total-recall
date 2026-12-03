import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { manifest } from './evaluation-cases.mjs';
import { executeOnNode, hostModule } from './executor.mjs';
import { evaluateProfiles, profileStore, saveProfiles, validateProfileConfiguration } from './model-profile-evaluation.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const mean = values => values.length ? values.reduce((sum, x) => sum + x, 0) / values.length : null;

function validateStudyConfig(value) {
  if (!Array.isArray(value?.languages) || value.languages.length < 2 || value.languages.length > 3 ||
      !Number.isSafeInteger(value.repeats) || value.repeats < 2 || value.repeats > 4 ||
      value.repeats * value.languages.length > 8) throw new Error('Choose two or three locales and two to four repeats, with at most eight rounds');
  const { candidate, models, verifier, prediction, reviewOptions, repeats, suite } = value;
  const configurations = value.languages.map(({ locale, brief, prompts, predictionCriteria }) => validateProfileConfiguration({
    candidate, models, verifier, suite, prediction: { model: prediction?.model, criteria: predictionCriteria },
    reviewOptions, locale: Intl.getCanonicalLocales(locale)[0], brief, prompts,
  }));
  if (new Set(configurations.map(config => config.locale)).size !== configurations.length) throw new Error('The study needs distinct locales');
  return { configurations, repeats };
}

export async function startProfileStudy(configuration) {
  const { configurations, repeats } = validateStudyConfig(configuration);
  for (const config of configurations) await saveProfiles(config);
  const id = randomUUID();
  const rounds = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const order = repeat % 2 ? configurations : [...configurations].reverse();
    for (const config of order) rounds.push({ index: rounds.length + 1, repeat, locale: config.locale, reverse: repeat % 2 === 0 });
  }
  const study = { id, schemaVersion: 1, startedAt: new Date().toISOString(), rounds, configurations };
  await (await profileStore('lesson-profile-studies.jsonl')).appendAsync(study);
  return { ok: true, study: id, rounds: rounds.map(({ index, repeat, locale }) => ({ index, repeat, locale })) };
}

async function getStudy(id) {
  const ledger = await profileStore('lesson-profile-studies.jsonl');
  return id ? ledger.read([]).find(item => item.id === id) : ledger.readTail(1)[0];
}

export async function runProfileStudyRound(id, index) {
  if (!uuid.test(id ?? '') || !Number.isSafeInteger(index) || index < 1) throw new Error('Supply a study ID and a positive round number');
  const study = await getStudy(id);
  const round = study?.rounds.find(item => item.index === index);
  if (!round) throw new Error('Unknown study round');
  const state = await profileStore('lesson-study-round-' + id + '-' + index + '.json');
  const previous = state.read(null);
  if (previous?.state === 'finished') return { ok: true, existing: true, receipt: previous.receipt };
  if (previous?.state === 'running' && Date.now() - Date.parse(previous.startedAt) < 10 * 60_000) throw new Error('This study round is already running');
  const startedAt = new Date().toISOString();
  state.write({ state: 'running', startedAt });
  const config = study.configurations.find(item => item.locale === round.locale);
  try {
    const resume = previous?.receipt ? (await studyEvidence(study, true)).reports.find(item => item.id === previous.receipt) : null;
    const report = await evaluateProfiles(config, { study: { id, ...round }, resume });
    const complete = report.comparisons.every(model => model.rows.every(attempt => attempt.status === 'measured')) &&
      (!report.controls || report.controls.cases.every(item => item.state !== 'infrastructure'));
    state.write({ state: complete ? 'finished' : 'incomplete', startedAt, receipt: report.id });
    return { ok: complete, receipt: report.id, round: index };
  } catch (error) {
    state.write({ state: 'incomplete', startedAt, reason: 'round-error' });
    throw error;
  }
}

export function forecastMetrics(samples) {
  const pairs = samples.filter(sample => Number.isFinite(sample.probability) &&
    sample.probability >= 0 && sample.probability <= 1 && (sample.outcome === 0 || sample.outcome === 1));
  const bins = [];
  for (let i = 0; i < 5; i++) {
    const rows = pairs.filter(pair => Math.min(4, Math.floor(pair.probability * 5)) === i);
    if (rows.length) bins.push({ lower: i / 5, upper: (i + 1) / 5, count: rows.length,
      meanPrediction: mean(rows.map(row => row.probability)), observedRate: mean(rows.map(row => row.outcome)) });
  }
  const failures = pairs.filter(pair => pair.outcome === 0).length;
  const caught = pairs.filter(pair => pair.outcome === 0 && pair.probability < .5).length;
  const falseAlerts = pairs.filter(pair => pair.outcome === 1 && pair.probability < .5).length;
  const passes = pairs.length - failures;
  return { count: pairs.length, correct: passes - falseAlerts + caught,
    brier: mean(pairs.map(({ probability, outcome }) => (probability - outcome) ** 2)),
    failures, caught, missed: failures - caught, falseAlerts,
    failureRecall: failures ? caught / failures : null,
    failurePrecision: caught + falseAlerts ? caught / (caught + falseAlerts) : null,
    alwaysPass: { correct: passes, caught: 0, missed: failures, falseAlerts: 0,
      failureRecall: failures ? 0 : null, brier: pairs.length ? failures / pairs.length : null },
    meanPrediction: mean(pairs.map(pair => pair.probability)), observedRate: mean(pairs.map(pair => pair.outcome)), bins };
}

function studyReports(study, reports) {
  return reports.filter(report => report?.study?.id === study.id &&
    report.candidate === study.configurations[0].candidate &&
    study.rounds.some(round => round.index === report.study.index && round.locale === report.locale));
}

function matchingReports(study, reports) {
  return new Map(studyReports(study, reports).map(report => [report.study.index, report]));
}

function applyRegrade(report, corrections) {
  const batch = corrections?.batches.find(item => item.receipt === report.id);
  if (!batch) return report;
  const comparisons = report.comparisons.map(model => ({ ...model, rows: model.rows.map(row => {
    const replacement = batch.rows.find(item => item.model === model.model && item.effort === row.effort);
    if (!replacement) return row;
    const cases = row.cases.map((item, index) => {
      const state = replacement.cases[index].state;
      return state === item.state ? item : { ...item, initialState: item.state, state };
    });
    return { ...row, cases, passed: cases.filter(item => item.state === 'passed').length,
      status: cases.some(item => item.state === 'infrastructure') ? 'unavailable' : 'measured' };
  }) }));
  return { ...report, comparisons };
}

async function studyEvidence(study, historical = false) {
  const [ledger, corrections] = await Promise.all([
    profileStore('profile-evaluations.jsonl'), profileStore('lesson-study-regrade-' + study.id + '.json'),
  ]);
  return { reports: historical ? ledger.read([]) : ledger.readTail(128), corrections: corrections.read(null) };
}

export async function regradeStudy(id) {
  if (!uuid.test(id ?? '')) throw new Error('Invalid study ID');
  const study = await getStudy(id);
  if (!study) throw new Error('Unknown study');
  const { reports } = await studyEvidence(study, true);
  const original = [...matchingReports(study, reports).values()];
  if (original.length !== study.rounds.length) throw new Error('Complete the planned rounds before regrading');
  const { candidate, verifier, suite = 'verification' } = study.configurations[0];
  const cases = manifest(suite);
  const mesh = await hostModule('mesh');
  const node = mesh.findMeshNode(verifier.node);
  if (!node?.hostname) throw new Error('The recorded grader node is unavailable');
  const attempts = original.flatMap(report => report.comparisons.flatMap(model => model.rows
    .filter(row => report.grader.lock && row.cases?.length === cases.length && row.cases.every(item => Array.isArray(item.proposed)))
    .map(row => ({ receipt: report.id, lock: report.grader.lock, model: model.model, effort: row.effort,
      initial: row.cases, plan: Object.fromEntries(row.cases.map(item => [item.id, item.proposed])) }))));
  if (!attempts.length) throw new Error('The study has no stored proposed invocations to regrade');
  const chunks = [];
  for (let index = 0; index < attempts.length; index += 8) chunks.push(attempts.slice(index, index + 8));
  const revised = (await Promise.all(chunks.map(async group => {
    const response = await executeOnNode(node.hostname, { operation: 'evaluation', repository: verifier.source, candidate,
      suite, plans: group.map(item => item.plan), timeoutMs: 215000 });
    if (response?.candidate !== candidate || response.results?.length !== group.length ||
        group.some(item => item.lock !== response.lock)) throw new Error('The independent regrade did not bind to the same source and lock');
    return group.map(({ receipt, model, effort, initial }, index) => {
      const graded = response.results[index];
      if (graded?.length !== cases.length || graded.some((item, index) => item.id !== cases[index].id ||
          !['passed', 'failed', 'infrastructure'].includes(item.state))) throw new Error('The regrade returned different cases');
      return { receipt, model, effort, cases: graded, changed: graded.filter((item, index) => item.state !== initial[index].state).length };
    });
  }))).flat();
  const batches = original.map(report => ({ receipt: report.id, rows: revised.filter(row => row.receipt === report.id)
    .map(({ model, effort, cases }) => ({ model, effort, cases })) }));
  const correction = { at: new Date().toISOString(), node: node.hostname, regraded: revised.reduce((sum, row) => sum + row.cases.length, 0),
    changed: revised.reduce((sum, row) => sum + row.changed, 0),
    graderHash: createHash('sha256').update(fs.readFileSync(new URL('./evaluation-cases.mjs', import.meta.url))).digest('hex'),
    batches };
  (await profileStore('lesson-study-regrade-' + id + '.json')).write(correction);
  return { ok: true, study: id, regraded: correction.regraded, changed: correction.changed };
}

export function summarizeStudy(study, reports) {
  const locales = study.configurations.map(item => item.locale);
  const models = study.configurations[0].models;
  const suite = study.configurations[0].suite ?? 'verification';
  const cases = manifest(suite);
  const expected = study.rounds.length;
  const byRound = matchingReports(study, reports);
  const forecast = [];
  const comparisons = models.map(model => {
    const rows = model.settings.map(effort => {
      const runs = [];
      for (const round of study.rounds) {
        const report = byRound.get(round.index);
        if (report?.locale !== round.locale) continue;
        const row = report.comparisons.find(item => item.model === model.model)?.rows.find(item => item.effort === effort);
        const probabilities = report.prediction.rows.find(item => item.model === model.model && item.effort === effort)?.probabilities;
        if (row) runs.push({ ...row, locale: round.locale });
        for (const item of row?.cases ?? []) {
          if (item.state === 'passed' || item.state === 'failed') forecast.push({ id: item.id, locale: round.locale,
            outcome: Number(item.state === 'passed'), probability: probabilities?.[item.id] });
        }
      }
      const cells = (samples, planned) => {
        const observed = samples.flatMap(row => row.cases ?? []).filter(item => ['passed', 'failed'].includes(item.state));
        const measured = samples.filter(row => row.status === 'measured');
        const numberValues = name => measured.map(row => row[name]).filter(Number.isFinite);
        return { passed: observed.filter(item => item.state === 'passed').length, measured: observed.length,
          expected: planned * cases.length, runs: measured.length,
          meanTokens: mean(numberValues('tokens')), meanLatencyMs: mean(numberValues('elapsedMs')) };
      };
      return { effort, ...cells(runs, expected),
        byLocale: locales.map(locale => ({ locale, ...cells(runs.filter(row => row.locale === locale),
          study.rounds.filter(round => round.locale === locale).length) })),
        requestedModelOnly: runs.some(row => row.status === 'measured' && row.observedModel === null),
      };
    });
    const complete = rows.every(row => row.measured === row.expected);
    const highest = Math.max(...rows.map(row => row.passed));
    const leaders = rows.filter(row => row.passed === highest).map(row => row.effort);
    const recommendation = !complete ? { status: 'incomplete' } : highest === 0 ? { status: 'no-pass' }
      : leaders.length === 1 ? { status: 'preferred', effort: leaders[0] } : { status: 'tie', efforts: leaders };
    return { model: model.model, harness: model.harness, rows, recommendation };
  });
  const plannedCases = expected * cases.length * models.reduce((sum, model) => sum + model.settings.length, 0);
  let challenge;
  if (suite === 'challenge') {
    const heldOut = new Set(manifest('challenge-controls').map(item => item.id));
    const natural = forecast.filter(pair => heldOut.has(pair.id));
    const controlPairs = [...byRound.values()].flatMap(report => (report.controls?.cases ?? [])
      .filter(item => ['passed', 'failed'].includes(item.state))
      .map(item => ({ locale: report.locale, outcome: Number(item.state === 'passed'),
        probability: report.controls.prediction.rows[0]?.probabilities[item.id] })));
    challenge = { model: { ...forecastMetrics(natural), measured: natural.length },
      controls: { ...forecastMetrics(controlPairs), measured: controlPairs.length, expected: expected * heldOut.size,
        byLocale: locales.map(locale => ({ locale, ...forecastMetrics(controlPairs.filter(pair => pair.locale === locale)) })) } };
  }
  return { id: study.id, startedAt: study.startedAt, candidate: study.configurations[0].candidate,
    locales, roundsPlanned: expected, roundsRecorded: byRound.size,
    plannedCases, measuredCases: forecast.length, passedCases: forecast.filter(pair => pair.outcome === 1).length,
    comparisons, ...(challenge ? { suite, challenge } : {}), prediction: { ...forecastMetrics(forecast),
      byLocale: locales.map(locale => ({ locale, ...forecastMetrics(forecast.filter(pair => pair.locale === locale)) })) } };
}

export async function latestProfileStudy() {
  const study = await getStudy();
  if (!study) return { ok: true, state: 'empty' };
  const { reports, corrections } = await studyEvidence(study);
  const report = summarizeStudy(study, reports.map(receipt => applyRegrade(receipt, corrections)));
  if (corrections) {
    const { batches, ...summary } = corrections;
    report.regrade = summary;
  }
  return { ok: true, state: 'observed', study: report };
}

export async function readStudyInteractions(id) {
  if (id !== undefined && !uuid.test(id)) throw new Error('Invalid study ID');
  const study = await getStudy(id);
  if (!study) return { ok: true, state: 'empty', interactions: [] };
  const [forecasts, evidence] = await Promise.all([profileStore('profile-predictions.jsonl'), studyEvidence(study, true)]);
  const reports = new Map(studyReports(study, [...forecasts.read([]),
    ...evidence.reports.map(report => applyRegrade(report, evidence.corrections))]).map(report => [report.id, report]));
  const selectedReports = new Map(studyReports(study, evidence.reports).map(report => [report.study.index, applyRegrade(report, evidence.corrections)]));
  const interactions = [...reports.values()].sort((a, b) => a.study.index - b.study.index).flatMap(batch => {
    const round = batch.study;
    const selected = selectedReports.get(round.index);
    return batch.comparisons.flatMap(model => model.rows.filter(row => !row.carriedFrom).map(row => {
      const effective = selected?.comparisons.find(item => item.model === model.model)?.rows.find(item => item.effort === row.effort);
      const counted = batch.id === (effective?.carriedFrom ?? selected?.id);
      const estimate = batch.prediction.rows.find(item => item.model === model.model && item.effort === row.effort);
      return { round: round.index, repeat: round.repeat, locale: round.locale, batch: batch.id, model: model.model,
        harness: model.harness, effort: row.effort, node: row.node, observedModel: row.observedModel ?? null, receipt: row.receiptId ?? null,
        selected: counted, state: row.status, reason: row.reason ?? null, cases: (counted ? effective : row)?.cases ?? [],
        forecast: estimate?.probabilities ?? null, forecastAt: estimate?.forecastAt ?? batch.prediction.forecastAt, grader: batch.grader.node };
    }));
  });
  const controls = [...reports.values()].filter(batch => batch.controls && !batch.controls.carriedFrom).map(batch => ({
    round: batch.study.index, repeat: batch.study.repeat, locale: batch.locale, batch: batch.id,
    selected: batch.id === (selectedReports.get(batch.study.index)?.controls?.carriedFrom ?? selectedReports.get(batch.study.index)?.id),
    grader: batch.grader.node, ...batch.controls,
  }));
  return { ok: true, state: 'observed', study: study.id, interactions, ...(controls.length ? { controls } : {}) };
}
