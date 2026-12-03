import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { runProcess } from './worker.mjs';
import { executeOnNode, hostModule } from './executor.mjs';
import { configDir } from './paths.mjs';
import { allowedLessonCommand, challengeControlPlan, manifest, profileSuites } from './evaluation-cases.mjs';

const suiteName = suite => suite === 'challenge' ? 'lesson-recovery-challenge-v1' : 'lesson-recovery-verification-v1';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const slug = /^[a-z][a-z0-9-]{0,47}$/;
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const pathIsAbsolute = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);
const settings = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const argvSchema = { type: 'array', items: { type: 'array', items: { type: 'string' } } };

export async function profileStore(name) {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), name), 'meta-harness');
}
const store = profileStore;

export function validateProfileConfiguration(config) {
  const suite = config?.suite ?? 'verification';
  if (!profileSuites.includes(suite)) throw new Error('Unknown model profile suite');
  const cases = manifest(suite);
  if (!config || !/^[a-f0-9]{40}$/.test(config.candidate ?? '') || !text(config.locale, 32) ||
      !Array.isArray(config.models) || config.models.length < 2 || config.models.length > 4 ||
      !text(config.verifier?.node, 253) || !pathIsAbsolute(config.verifier?.source) ||
      !text(config.brief, 8000) || !config.prompts ||
      !cases.every(c => text(config.prompts[c.id], 1000))) throw new Error('Invalid profile run configuration');
  const models = new Set();
  let runCount = 0;
  for (const target of config.models) {
    if (target?.harness !== 'codex' || !modelId.test(target.model ?? '') || models.has(target.model) ||
        !text(target.node, 253) || !pathIsAbsolute(target.source) ||
        !Array.isArray(target.settings) || target.settings.length < 2 || target.settings.length > 4 ||
        new Set(target.settings).size !== target.settings.length || !target.settings.every(e => settings.includes(e))) {
      throw new Error('Each profile requires a distinct supported model, an explicit Mesh workspace, and distinct reasoning settings');
    }
    models.add(target.model);
    runCount += target.settings.length;
  }
  if (runCount > 8) throw new Error('A profile batch supports at most eight attempts');
  if (!config.prediction || !/^typesafe\/jev[-.\w]*$/.test(config.prediction.model) || !text(config.prediction.criteria, 600) ||
      !Array.isArray(config.reviewOptions) || config.reviewOptions.length < 2 || config.reviewOptions.length > 5 ||
      !config.reviewOptions.every(option => slug.test(option?.id ?? '') && text(option.label, 80) &&
        (option.requiresPrediction === undefined || typeof option.requiresPrediction === 'boolean')) ||
      new Set(config.reviewOptions.map(option => option.id)).size !== config.reviewOptions.length) {
    throw new Error('Supply a Jev prediction target and localized review choices with unique semantic IDs');
  }
  const { candidate, locale, verifier, brief, models: targets, prediction, prompts, reviewOptions } = config;
  return { candidate, locale, brief, ...(suite === 'challenge' ? { suite } : {}),
    verifier: { node: verifier.node, source: verifier.source },
    models: targets.map(({ harness, model, node, source, settings }) => ({ harness, model, node, source, settings })),
    prediction: { model: prediction.model, criteria: prediction.criteria },
    prompts: Object.fromEntries(cases.map(({ id }) => [id, prompts[id]])),
    reviewOptions: reviewOptions.map(({ id, label, requiresPrediction }) => ({ id, label, requiresPrediction: requiresPrediction === true })),
  };
}

export async function saveProfiles(config) {
  const registry = await store('model-profiles.json');
  const value = registry.read({ schemaVersion: 1, profiles: [] });
  const active = config.models.map(target => {
    const body = { harness: target.harness, model: target.model, locale: config.locale, settings: target.settings,
      suite: suiteName(config.suite), invocation: { response: 'lesson-argv-plan', turns: 1, includedPlanOnly: true } };
    return { ...body, version: hash(body).slice(0, 16) };
  });
  const unseen = active.filter(profile => !value.profiles.some(other => other.version === profile.version));
  if (unseen.length) registry.write({ ...value, profiles: [...value.profiles, ...unseen] });
  return active;
}

export async function readModelProfiles() {
  return { ok: true, ...(await store('model-profiles.json')).read({ schemaVersion: 1, profiles: [] }) };
}

function stateForPlan(plan, cases) {
  return Object.fromEntries(cases.map(({ id }) => {
    const commands = plan[id];
    return [id, Array.isArray(commands) && commands.length <= 3 && commands.every(allowedLessonCommand) ? commands : []];
  }));
}

async function attempt(target, effort, prompt, cases, execute) {
  const row = { model: target.model, harness: target.harness, node: target.node, effort };
  const planSchema = { type: 'object', additionalProperties: false, required: cases.map(c => c.id),
    properties: Object.fromEntries(cases.map(c => [c.id, argvSchema])) };
  try {
    const reply = await execute(target.node, { operation: 'dispatch', agent: target.harness, model: target.model, effort,
      cwd: target.source, timeoutMs: 105000, includedPlanOnly: true, queueIfExhausted: false,
      permissions: { read: true, write: false, send: false, destructive: false },
      maxTurns: 1, maxTokens: 24000, internalReasoning: true, resultSchema: planSchema, prompt });
    const details = { ...row, observedModel: reply.model ?? null, receiptId: reply.receiptId ?? null,
      elapsedMs: reply.durationMs ?? null, usage: reply.usage ?? null };
    if (!reply.ok) return { ...details, status: 'unavailable', reason: reply.failureKind ?? 'dispatch' };
    if (reply.toolResults?.length || (reply.model && reply.model !== target.model)) {
      return { ...details, status: 'unavailable', reason: 'run-attribution' };
    }
    const plan = reply.structured ?? JSON.parse(reply.response);
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { ...details, status: 'unavailable', reason: 'schema' };
    return { ...details, plan: stateForPlan(plan, cases) };
  } catch {
    return { ...row, status: 'unavailable', reason: 'mesh-dispatch' };
  }
}

async function instantLessonForecast(config, rows, cases, decide) {
  const forecastAt = new Date().toISOString();
  if (!rows.length) return { status: 'unavailable', forecastAt, reason: 'no-model-responses', rows: [] };
  const questions = Object.fromEntries(rows.flatMap((row, i) => cases.map(({ id }, j) => [
    'row' + i + 'case' + j, { type: 'noul', instructions: config.prediction.criteria + ' Response ' + (i + 1) + ', case ' + id + '.' },
  ])));
  const state = { locale: config.locale, caseDescriptions: config.prompts,
    proposedResponses: rows.map(({ model, effort, plan }) => ({ model, effort, plan })) };
  let result;
  try { result = await decide({ state, questions, model: config.prediction.model }); }
  catch { result = null; }
  const expected = config.prediction.model;
  const revision = typeof result?.model === 'string' && result.model.startsWith(expected + '-')
    ? result.model.slice(expected.length + 1) : '';
  const forecast = result?.ok && (result.model === expected || /^\d{8}$/.test(revision))
    ? { status: 'observed', model: result.model, forecastAt, rows: rows.map((row, i) => ({
      model: row.model, effort: row.effort, probabilities: Object.fromEntries(cases.flatMap(({ id }, j) => {
        const answer = result.answers?.['row' + i + 'case' + j];
        return answer?.answered === true && Number.isFinite(answer.probability) && answer.probability >= 0 && answer.probability <= 1
          ? [[id, answer.probability]] : [];
      })),
    })) }
    : { status: 'unavailable', forecastAt, reason: result?.error_code || 'decision-unavailable', rows: [] };
  if (forecast.status === 'observed' && forecast.rows.every(row => !Object.keys(row.probabilities).length)) {
    forecast.status = 'unavailable';
    forecast.reason = 'no-answered-probabilities';
  }
  return forecast;
}

async function predictProfiles(config, rows, cases, decide) {
  if (config.suite !== 'challenge' || rows.length * cases.length <= 16) return instantLessonForecast(config, rows, cases, decide);
  const groups = [];
  const size = Math.floor(16 / cases.length);
  for (let i = 0; i < rows.length; i += size) groups.push(instantLessonForecast(config, rows.slice(i, i + size), cases, decide));
  const forecasts = await Promise.all(groups);
  const observed = forecasts.filter(item => item.status === 'observed');
  if (!observed.length) return forecasts[0];
  return { ...observed[0], rows: observed.flatMap(item => item.rows),
    sources: forecasts.map(({ model, status, forecastAt }) => ({ model, status, forecastAt })) };
}

async function decisionOwner({ state, questions, model }) {
  const result = await runProcess(process.env.TOTAL_RECALL_BIN || 'total-recall', ['decision', 'run', '--provider', 'openrouter',
    '--model', model, '--timeout', '20000', '--state', JSON.stringify(state), '--questions', JSON.stringify(questions), '--json'],
  { timeoutMs: 25000, maxBytes: 130000 });
  return JSON.parse(result.stdout);
}

export function chooseSetting(rows) {
  if (rows.length < 2 || rows.some(row => row.status !== 'measured')) return { status: 'incomplete' };
  const best = Math.max(...rows.map(row => row.passed));
  if (best === 0) return { status: 'no-pass' };
  const tied = rows.filter(row => row.passed === best);
  if (tied.length === 1) return { status: 'preferred', effort: tied[0].effort, basis: 'accuracy' };
  if (tied.every(row => Number.isFinite(row.tokens))) {
    const fewest = Math.min(...tied.map(row => row.tokens));
    const cheapest = tied.filter(row => row.tokens === fewest);
    if (cheapest.length === 1) return { status: 'preferred', effort: cheapest[0].effort, basis: 'tokens-at-equal-accuracy' };
  }
  return { status: 'tie', efforts: tied.map(row => row.effort) };
}

function verifiedCases(result, cases) {
  if (!Array.isArray(result) || result.length !== cases.length) throw new Error('Missing held-out grader cases');
  return cases.map((c, i) => {
    const row = result[i];
    if (row?.id !== c.id || row.surface !== c.surface || !['passed', 'failed', 'infrastructure'].includes(row.state)) {
      throw new Error('Held-out grader case identity changed');
    }
    return { ...c, state: row.state };
  });
}

function measured(row, tests) {
  const { plan, usage, ...identity } = row;
  const tokens = Number.isSafeInteger(usage?.inputTokens) && Number.isSafeInteger(usage?.outputTokens)
    ? usage.inputTokens + usage.outputTokens : null;
  return { ...identity, tokens, total: tests.length, passed: tests.filter(c => c.state === 'passed').length,
    cases: tests.map(item => ({ ...item, proposed: plan[item.id] })),
    status: tests.some(c => c.state === 'infrastructure') ? 'unavailable' : 'measured' };
}

export async function evaluateProfiles(configuration, { execute = executeOnNode, decide = decisionOwner, study, resume } = {}) {
  const config = validateProfileConfiguration(configuration);
  const { models, verifier, candidate } = config;
  const cases = manifest(config.suite ?? 'verification');
  const controlCases = config.suite === 'challenge' ? manifest('challenge-controls') : [];
  const retainedControls = resume?.controls?.cases.every(item => ['passed', 'failed'].includes(item.state))
    ? { ...resume.controls, carriedFrom: resume.controls.carriedFrom ?? resume.id } : null;
  const control = controlCases.length && !retainedControls ? challengeControlPlan(study?.repeat ?? 1) : null;
  const mesh = await hostModule('mesh');
  const node = requested => {
    const found = mesh.findMeshNode(requested);
    if (!found?.hostname) throw new Error('No recorded Mesh node matches a profile binding');
    return found.hostname;
  };
  const bindings = models.map(target => ({ ...target, node: node(target.node) }));
  const graderNode = node(verifier.node);
  if (new Set([...bindings.map(target => target.node), graderNode]).size < 2) throw new Error('Include a second recorded Mesh node');
  const configurationVersion = hash(config);
  const recipe = await store('profile-input-' + configurationVersion + '.json');
  if (recipe.read(null) === null) recipe.write(config);
  if (resume && resume.configurationVersion !== configurationVersion) throw new Error('Round settings changed before retry');
  const profiles = await saveProfiles(config);
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const prompt = config.brief + '\n\n' + JSON.stringify(config.prompts);
  const retained = (target, effort) => resume?.comparisons.find(item => item.model === target.model)?.rows
    .find(row => row.effort === effort && row.status === 'measured');
  const attempts = (await Promise.all(bindings.map(async target => {
    const rows = [];
    const order = study?.reverse ? [...target.settings].reverse() : target.settings;
    for (const effort of order) {
      const previous = retained(target, effort);
      rows.push(previous ? { ...previous, carriedFrom: previous.carriedFrom ?? resume.id }
        : await attempt(target, effort, prompt, cases, execute));
    }
    return rows;
  }))).flat();
  const ready = attempts.filter(row => row.plan);
  const [prediction, controlPrediction] = await Promise.all([
    predictProfiles(config, ready, cases, decide),
    control ? instantLessonForecast(config, [{ plan: control }], controlCases, decide) : null,
  ]);
  const carriedForecasts = attempts.filter(row => row.carriedFrom).flatMap(row => {
    const previous = resume.prediction.rows.find(item => item.model === row.model && item.effort === row.effort);
    return previous ? [{ ...previous, forecastAt: previous.forecastAt ?? resume.prediction.forecastAt }] : [];
  });
  if (carriedForecasts.length) {
    prediction.rows.push(...carriedForecasts);
    if (prediction.status !== 'observed') {
      prediction.status = 'observed';
      prediction.model = resume.prediction.model;
      delete prediction.reason;
    }
  }
  const controls = (state, graded) => ({ prediction: controlPrediction, cases: (graded ?? controlCases.map(item => ({ ...item, state })))
    .map(item => ({ ...item, proposed: control[item.id] })) });
  const compare = rows => profiles.map(profile => {
    const tested = rows.filter(row => row.model === profile.model);
    return { model: profile.model, harness: profile.harness, profileVersion: profile.version,
      rows: tested, recommendation: chooseSetting(tested) };
  });
  const common = { id, schemaVersion: 1, candidate, configurationVersion, suite: suiteName(config.suite), locale: config.locale,
    startedAt, cases, prediction, reviewOptions: config.reviewOptions, ...(study ? { study } : {}) };
  const pendingRows = attempts.map(({ plan, usage, ...row }) => plan
    ? { ...row, status: 'pending', cases: cases.map(item => ({ ...item, state: 'pending',
      ...(study ? { proposed: plan[item.id] } : {}) })) } : row);
  const pendingControls = retainedControls ?? (control ? controls('pending') : null);
  const pending = { ...common, state: 'pending', finishedAt: prediction.forecastAt,
    grader: { node: graderNode }, comparisons: compare(pendingRows), ...(pendingControls ? { controls: pendingControls } : {}) };
  await (await store('profile-predictions.jsonl')).appendAsync(pending);
  const readyIds = new Map();
  let grader;
  let gradedControls;
  if (ready.length || control) {
    try {
      grader = await execute(graderNode, { operation: 'evaluation', repository: verifier.source,
        candidate, plans: ready.map(row => row.plan), suite: config.suite, ...(control ? { control } : {}), timeoutMs: 215000 });
      if (grader?.candidate !== candidate || !/^[a-f0-9]{64}$/.test(grader.lock) || grader.results?.length !== ready.length ||
          (resume?.grader.lock && grader.lock !== resume.grader.lock)) {
        throw new Error('Invalid verification receipt');
      }
      ready.forEach((row, i) => readyIds.set(row, measured(row, verifiedCases(grader.results[i], cases))));
      if (control) gradedControls = verifiedCases(grader.controls, controlCases);
    } catch {
      readyIds.clear();
      grader = null;
    }
  }
  const rows = attempts.map(row => {
    if (row.plan === undefined) {
      const { usage, ...identity } = row;
      return identity;
    }
    const { plan, usage, ...identity } = row;
    return readyIds.get(row) ?? { ...identity, status: 'unavailable', reason: 'verification',
      ...(study ? { cases: cases.map(item => ({ ...item, state: 'infrastructure', proposed: plan[item.id] })) } : {}) };
  });
  const finalControls = retainedControls ?? (control ? controls('infrastructure', gradedControls) : null);
  const report = { ...common, state: 'finished', finishedAt: new Date().toISOString(),
    grader: { node: graderNode, runtime: grader?.runtime ?? resume?.grader.runtime ?? null, lock: grader?.lock ?? resume?.grader.lock ?? null },
    comparisons: compare(rows), ...(finalControls ? { controls: finalControls } : {}) };
  await (await store('profile-evaluations.jsonl')).appendAsync(report);
  return report;
}

export async function readProfileEvaluation() {
  const [finished] = (await store('profile-evaluations.jsonl')).readTail(1);
  const [draft] = (await store('profile-predictions.jsonl')).readTail(1);
  const batch = draft?.state === 'pending' && (!finished || draft.startedAt > finished.startedAt) ? draft : finished;
  if (!batch) return { ok: true, state: 'empty' };
  const review = (await store('profile-review-' + batch.id + '.json')).read(null);
  const reviewOptions = batch.reviewOptions.filter(option => !option.requiresPrediction || batch.prediction?.status === 'observed');
  const comparisons = batch.comparisons?.map(model => ({ ...model, recommendation: chooseSetting(model.rows) }));
  return { ok: true, state: 'observed', batch: { ...batch, comparisons, reviewOptions, review } };
}

export async function resolveEvaluationConfiguration(value) {
  if (/^[a-f0-9]{64}$/.test(value ?? '')) {
    const config = (await store('profile-input-' + value + '.json')).read(null);
    if (!config || hash(config) !== value) throw new Error('The saved evaluation configuration is unavailable');
    return config;
  }
  return JSON.parse(value ?? 'null');
}

export async function reviewProfileEvaluation(batchId, option) {
  if (!uuid.test(batchId ?? '') || !slug.test(option ?? '')) throw new Error('Invalid review action');
  const current = await readProfileEvaluation();
  if (current.batch?.id !== batchId || !current.batch.reviewOptions.some(item => item.id === option)) {
    throw new Error('The batch or choice is no longer available');
  }
  const review = { batchId, option, observedAt: new Date().toISOString() };
  const state = await store('profile-review-' + batchId + '.json');
  state.write(review);
  return { ok: true, review };
}
