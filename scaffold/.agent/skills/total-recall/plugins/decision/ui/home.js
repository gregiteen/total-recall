/**
 * Decisions Home — the plugin's native page.
 *
 * Answers, from the plugin's own JSON operations: can a decision run here, what
 * each question set asks and how it is gated, and what was decided. Reads
 * `status`, `sets` and `log` on open. `run`, `test`, `sets validate` and
 * `compose` run only when the operator clicks.
 *
 * The host rejects any non-zero exit with the operation's stdout as the error
 * message. Abstention and fallback exit 4 and failures exit 1-3, each with a
 * JSON body, so a rejection is parsed before it is treated as unavailable.
 *
 * Model ids, endpoint hosts and credential values are never rendered.
 */

const DASH = '—';
const LOG_ROWS = 25;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** A reported value, or a dash when the operation did not report one. */
function shown(value) {
  return value === null || value === undefined || value === '' ? DASH : escapeHtml(value);
}

function fixed(n, digits) {
  return Number.isFinite(n) ? n.toFixed(digits) : DASH;
}

function when(iso) {
  return typeof iso === 'string' && iso ? `${escapeHtml(iso.replace('T', ' ').slice(0, 19))} UTC` : DASH;
}

/** host.run may hand back parsed JSON, raw stdout, or a { stdout } envelope. */
export function parseResult(res) {
  if (res && typeof res === 'object' && typeof res.stdout === 'string') return parseResult(res.stdout);
  if (res && typeof res === 'object') return res;
  if (typeof res === 'string' && res.trim().startsWith('{')) return JSON.parse(res.trim());
  throw new Error('the operation returned no JSON');
}

/** The JSON body a non-zero exit printed, carried in the rejection message. */
export function rejectionBody(err) {
  const text = typeof err?.message === 'string' ? err.message.trim() : '';
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * decision: a provider answered and every gate was met.
 * abstained: a provider answered and a gate was missed.
 * fallback: no provider answer; the question set's fallback was applied.
 * failed: the operation reported ok:false.
 */
export function outcomeOf(result) {
  if (!result || result.ok === false) return 'failed';
  if (result.outcome === 'fallback' || result.fallback || result.endpoint === 'fallback' || result.endpoint_used === 'fallback') return 'fallback';
  return result.act ? 'decision' : 'abstained';
}

const OUTCOME = {
  decision: { tone: 'ok', label: 'Decision', note: 'The provider answered and every gate was met.' },
  abstained: { tone: 'warn', label: 'Abstained', note: 'The provider answered, but at least one confidence fell below its gate, so nothing acts on it.' },
  fallback: { tone: 'warn', label: 'Set fallback', note: 'No provider answer arrived. The question set fallback applies and no confidence was observed.' },
  failed: { tone: 'bad', label: 'Failed', note: '' },
};

function outcomeChip(kind) {
  const o = OUTCOME[kind];
  return `<span class="chip ${o.tone}" data-design-component="outcome-chip">${o.label}</span>`;
}

function provenance(kind) {
  return kind === 'fallback' ? 'Set fallback' : kind === 'failed' ? DASH : 'Decision provider';
}

/** Observed confidence against the gate. Thresholds that were not reported are not drawn. */
function gateMeter(confidence, threshold) {
  if (!Number.isFinite(confidence)) return `<span class="mono muted">${DASH}</span>`;
  const pct = Math.max(0, Math.min(1, confidence)) * 100;
  const mark = Number.isFinite(threshold) ? `<span class="gate-mark" style="left:${Math.max(0, Math.min(1, threshold)) * 100}%"></span>` : '';
  const passes = Number.isFinite(threshold) ? confidence >= threshold : null;
  return `
    <span class="meter-wrap">
      <span class="meter" data-design-component="gate-meter" role="img" aria-label="confidence ${fixed(confidence, 3)}${Number.isFinite(threshold) ? `, gate ${fixed(threshold, 2)}` : ''}">
        <span class="meter-fill ${passes === false ? 'below' : ''}" style="width:${pct}%"></span>${mark}
      </span>
      <span class="mono">${fixed(confidence, 3)}${Number.isFinite(threshold) ? ` / ${fixed(threshold, 2)}` : ''}</span>
    </span>`;
}

/** A run answer, read by its question type when `sets show` reported it. */
function answerValue(answer, type) {
  if (!answer) return DASH;
  if (type === 'noul') return answer.noul ? 'Yes' : 'No';
  if (type === 'score') return shown(answer.score);
  if (type === 'choice') return shown(answer.choice);
  return shown(typeof answer.choice === 'boolean' ? (answer.choice ? 'Yes' : 'No') : answer.choice);
}

function eventValue(evaluation) {
  if (!evaluation || !('value' in evaluation)) return DASH;
  const v = evaluation.value;
  return typeof v === 'boolean' ? (v ? 'Yes' : 'No') : shown(v);
}

export class DecisionHome extends HTMLElement {
  constructor() {
    super();
    this.status = { phase: 'loading' };
    this.sets = { phase: 'loading' };
    this.log = { phase: 'loading' };
    this.validation = { phase: 'idle' };
    this.runs = {};
    this.smoke = { phase: 'idle' };
    this.compose = { phase: 'idle' };
    this.busy = false;
    this.composePlugin = 'decision';
    this.composeIntent = '';
  }

  connectedCallback() {
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    if (this.hasAttribute('data-loaded')) { this.render(); return; }
    this.setAttribute('data-loaded', '');
    this.render();
    this.load();
  }

  async read(op, args) {
    if (!this.host) return { phase: 'unavailable', error: 'No Total Recall host is connected, so the plugin operations cannot run.' };
    try {
      return { phase: 'ready', data: parseResult(await this.host.run(op, args)) };
    } catch (err) {
      const body = rejectionBody(err);
      if (body) return { phase: 'ready', data: body, exited: true };
      return { phase: 'unavailable', error: err?.message || String(err) };
    }
  }

  async load() {
    this.status = { phase: 'loading' };
    this.sets = { phase: 'loading' };
    this.log = { phase: 'loading' };
    this.render();
    [this.status, this.sets, this.log] = await Promise.all([
      this.read('status', ['--json']),
      this.read('sets', ['list', '--json']),
      this.read('log', ['--json']),
    ]);
    this.render();
  }

  /** Every provider or publishing action is user-triggered and runs one at a time. */
  async guarded(fn) {
    if (!this.host || this.busy) return;
    this.busy = true;
    try { await fn(); } finally { this.busy = false; this.render(); }
  }

  runSet(id) {
    return this.guarded(async () => {
      this.runs[id] = { phase: 'running' };
      this.render();
      const shape = await this.read('sets', ['show', id, '--json']);
      const definition = shape.phase === 'ready' && shape.data.ok !== false ? shape.data.data : null;
      const result = await this.read('run', ['--set', id, '--json']);
      this.runs[id] = result.phase === 'ready'
        ? { phase: 'done', data: result.data, definition }
        : { phase: 'failed', error: result.error };
      this.log = await this.read('log', ['--json']);
    });
  }

  runSmoke() {
    return this.guarded(async () => {
      this.smoke = { phase: 'running' };
      this.render();
      const result = await this.read('test', ['--json']);
      this.smoke = result.phase === 'ready' ? { phase: 'done', data: result.data } : { phase: 'failed', error: result.error };
    });
  }

  runValidate() {
    return this.guarded(async () => {
      this.validation = { phase: 'running' };
      this.render();
      const result = await this.read('sets', ['validate', '--json']);
      this.validation = result.phase === 'ready' ? { phase: 'done', data: result.data } : { phase: 'failed', error: result.error };
    });
  }

  runCompose() {
    const plugin = this.composePlugin.trim();
    const intent = this.composeIntent.trim();
    if (!plugin || !intent) {
      this.compose = { phase: 'failed', error: 'Enter a plugin ID and describe the page you want.' };
      this.render();
      return;
    }
    return this.guarded(async () => {
      this.compose = { phase: 'running' };
      this.render();
      const result = await this.read('compose', ['--plugin', plugin, '--intent', intent, '--json']);
      this.compose = result.phase === 'ready' ? { phase: 'done', data: result.data } : { phase: 'failed', error: result.error };
    });
  }

  renderSetup() {
    const s = this.status;
    if (s.phase === 'loading') return `<p class="notice" data-design-component="notice">Reading setup${DASH}</p>`;
    if (s.phase !== 'ready') return `<p class="notice bad" data-design-component="notice">Setup unavailable: ${escapeHtml(s.error)}</p>`;
    const d = s.data;
    if (d.ok === false) return `<p class="notice bad" data-design-component="notice">Setup could not be read: ${shown(d.error)}</p>`;
    const key = d.has_key === true ? ['ok', 'Listed in Auth'] : d.has_key === false ? ['bad', 'Not found in Auth'] : ['warn', 'Auth metadata unavailable'];
    const ready = d.configured === true && d.has_key === true;
    const missing = [
      d.configured !== true ? 'select a decision model in the plugin settings' : '',
      d.has_key === false ? 'add the decision key to Auth' : '',
      d.has_key !== true && d.has_key !== false ? 'check that Auth is reachable' : '',
    ].filter(Boolean);
    return `
      <div class="verdict">
        <span class="chip ${ready ? 'ok' : 'warn'}" data-design-component="outcome-chip">${ready ? 'Ready to decide' : 'Not ready'}</span>
        ${missing.length ? `<span class="note">To decide here, ${escapeHtml(missing.join(' and '))}.</span>` : ''}
      </div>
      <dl class="facts">
        <div><dt>Decision model</dt><dd>${d.configured === true ? 'Selected' : 'Not selected'}</dd></div>
        <div><dt>Decision key</dt><dd class="${key[0]}">${key[1]}</dd></div>
        <div><dt>Question sets</dt><dd class="mono">${shown(d.question_sets)}</dd></div>
        <div><dt>Vault</dt><dd class="mono">${shown(d.vault_dir)}</dd></div>
        <div><dt>Plugin version</dt><dd class="mono">${shown(d.version)}</dd></div>
      </dl>`;
  }

  renderRunResult(id, gates) {
    const r = this.runs[id];
    if (!r) return '';
    if (r.phase === 'running') return `<p class="notice" data-design-component="notice">Asking the decision provider${DASH}</p>`;
    if (r.phase === 'failed') return `<p class="notice bad" data-design-component="notice">Run unavailable: ${escapeHtml(r.error)}</p>`;
    const d = r.data;
    const kind = outcomeOf(d);
    if (kind === 'failed') return `<p class="notice bad" data-design-component="notice">Run failed: ${shown(d.error)}</p>`;
    const types = r.definition?.questions || {};
    const answers = d.answers && typeof d.answers === 'object' ? Object.entries(d.answers) : [];
    return `
      <div class="result">
        <div class="verdict">${outcomeChip(kind)}<span class="note">${OUTCOME[kind].note}</span></div>
        <dl class="facts">
          <div><dt>Answered by</dt><dd>${provenance(kind)}</dd></div>
          ${kind === 'fallback' ? `<div><dt>Fallback</dt><dd class="mono">${shown(d.fallback)}</dd></div>` : ''}
          <div><dt>Latency</dt><dd class="mono">${Number.isFinite(d.latency_ms) ? `${d.latency_ms} ms` : DASH}</dd></div>
          <div><dt>Reported cost</dt><dd class="mono">${Number.isFinite(d.cost_usd) ? `$${d.cost_usd.toFixed(6)}` : DASH}</dd></div>
        </dl>
        ${answers.length ? `
          <table class="answers">
            <thead><tr><th>Question</th><th>Answer</th><th>Confidence / gate</th><th>Acts</th></tr></thead>
            <tbody>
              ${answers.map(([q, a]) => {
                const threshold = Number.isFinite(gates?.[q]) ? gates[q] : Number.isFinite(gates?.['*']) ? gates['*'] : undefined;
                return `<tr>
                  <td class="mono">${escapeHtml(q)}</td>
                  <td>${kind === 'fallback' ? 'No provider answer' : answerValue(a, types[q]?.type)}</td>
                  <td>${kind === 'fallback' ? `<span class="mono muted">${DASH}</span>` : gateMeter(a?.confidence, threshold)}</td>
                  <td class="${a?.act ? 'ok' : 'warn'}">${a?.act ? 'Yes' : 'No'}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>` : ''}
      </div>`;
  }

  renderValidation() {
    const v = this.validation;
    if (v.phase === 'idle') return '';
    if (v.phase === 'running') return `<p class="notice" data-design-component="notice">Validating question sets${DASH}</p>`;
    if (v.phase === 'failed') return `<p class="notice bad" data-design-component="notice">Validation unavailable: ${escapeHtml(v.error)}</p>`;
    const d = v.data;
    const rows = Array.isArray(d.results) ? d.results : [];
    if (!rows.length) return `<p class="notice" data-design-component="notice">${d.error ? `Validation failed: ${shown(d.error)}` : 'No question set files to validate.'}</p>`;
    return `
      <p class="notice ${d.ok ? 'ok' : 'warn'}" data-design-component="notice">${shown(d.passed)} of ${shown(d.total)} question set files are valid.</p>
      ${rows.filter(r => !r.ok).map(r => `<p class="notice bad mono" data-design-component="notice">${shown(r.id)}: ${shown(r.error)}</p>`).join('')}`;
  }

  renderSets() {
    const s = this.sets;
    if (s.phase === 'loading') return `<p class="notice" data-design-component="notice">Listing question sets${DASH}</p>`;
    if (s.phase !== 'ready') return `<p class="notice bad" data-design-component="notice">Question sets unavailable: ${escapeHtml(s.error)}</p>`;
    if (s.data.ok === false) return `<p class="notice bad" data-design-component="notice">Question sets could not be read: ${shown(s.data.error)}</p>`;
    const sets = Array.isArray(s.data.sets) ? s.data.sets : [];
    const disabled = !this.host || this.busy ? 'disabled' : '';
    return `
      <div class="action">
        <button id="validate" type="button" class="secondary" data-design-component="button-secondary" ${disabled}>${this.validation.phase === 'running' ? 'Validating' : 'Validate all sets'}</button>
      </div>
      ${this.renderValidation()}
      ${sets.length ? `<ul class="sets">
        ${sets.map(set => {
          const gates = set.gates && typeof set.gates === 'object' ? set.gates : {};
          const running = this.runs[set.id]?.phase === 'running';
          return `
          <li class="set-row" data-design-component="set-row">
            <div class="set-head">
              <span class="mono strong">${shown(set.id)}</span>
              <button type="button" class="primary" data-design-component="button-primary" data-run-set="${escapeHtml(set.id)}" ${disabled}>${running ? 'Deciding' : 'Run decision'}</button>
            </div>
            <div class="chips">${(Array.isArray(set.questions) ? set.questions : []).map(q => `<span class="qchip" data-design-component="question-chip">${escapeHtml(q)}</span>`).join('') || DASH}</div>
            <dl class="facts">
              <div><dt>Owner</dt><dd class="mono">${shown(set.owner)}</dd></div>
              <div><dt>Fallback</dt><dd class="mono">${shown(set.fallback)}</dd></div>
              <div><dt>Gates</dt><dd class="mono">${Object.keys(gates).length ? Object.entries(gates).map(([k, t]) => `${escapeHtml(k)} ≥ ${escapeHtml(t)}`).join(', ') : DASH}</dd></div>
              <div><dt>File</dt><dd class="mono">${shown(set.file)}</dd></div>
            </dl>
            ${this.renderRunResult(set.id, gates)}
          </li>`;
        }).join('')}
      </ul>` : '<p class="notice" data-design-component="notice">No question sets in this vault. Add a decision_questions document under decisions/ in the vault.</p>'}
      <p class="caption">Run decision sends the set's questions to the decision provider with the selected model and records the outcome in the decision log.</p>`;
  }

  renderLog() {
    const l = this.log;
    if (l.phase === 'loading') return `<p class="notice" data-design-component="notice">Reading the decision log${DASH}</p>`;
    if (l.phase !== 'ready') return `<p class="notice bad" data-design-component="notice">Decision log unavailable: ${escapeHtml(l.error)}</p>`;
    if (l.data.ok === false) return `<p class="notice bad" data-design-component="notice">Decision log could not be read: ${shown(l.data.error)}</p>`;
    const events = Array.isArray(l.data.events) ? l.data.events : [];
    if (!events.length) return '<p class="notice" data-design-component="notice">No decisions have been recorded in this vault.</p>';
    const latest = events.slice(-LOG_ROWS).reverse();
    return `
      <p class="caption">${shown(l.data.count)} recorded, read oldest first. Showing the latest ${latest.length} of those, newest at the top.</p>
      <ul class="events">
        ${latest.map(ev => {
          const kind = outcomeOf(ev);
          const evals = ev.evaluations && typeof ev.evaluations === 'object' ? Object.entries(ev.evaluations) : [];
          return `
          <li class="event-row" data-design-component="event-row">
            <details>
              <summary>
                <span class="mono">${when(ev.timestamp)}</span>
                <span class="mono strong">${shown(ev.decision_id)}</span>
                ${outcomeChip(kind)}
                <span class="muted">${provenance(kind)}</span>
              </summary>
              <dl class="facts">
                ${kind === 'fallback' ? `<div><dt>Fallback</dt><dd class="mono">${shown(ev.fallback)}</dd></div>` : ''}
                <div><dt>Latency</dt><dd class="mono">${Number.isFinite(ev.latency_ms) ? `${ev.latency_ms} ms` : DASH}</dd></div>
                <div><dt>Reported cost</dt><dd class="mono">${Number.isFinite(ev.cost_usd) ? `$${ev.cost_usd.toFixed(6)}` : DASH}</dd></div>
                <div><dt>State hash</dt><dd class="mono">${shown(typeof ev.state_hash === 'string' ? ev.state_hash.slice(0, 16) : '')}</dd></div>
              </dl>
              ${evals.length ? `
                <table class="answers">
                  <thead><tr><th>Question</th><th>Answer</th><th>Confidence / gate</th><th>Acts</th></tr></thead>
                  <tbody>
                    ${evals.map(([q, e]) => `<tr>
                      <td class="mono">${escapeHtml(q)}</td>
                      <td>${kind === 'fallback' ? 'No provider answer' : eventValue(e)}</td>
                      <td>${kind === 'fallback' ? `<span class="mono muted">${DASH}</span>` : gateMeter(e?.confidence, e?.threshold)}</td>
                      <td class="${e?.act ? 'ok' : 'warn'}">${e?.act ? 'Yes' : 'No'}</td>
                    </tr>`).join('')}
                  </tbody>
                </table>` : ''}
            </details>
          </li>`;
        }).join('')}
      </ul>`;
  }

  renderSmoke() {
    const t = this.smoke;
    const running = t.phase === 'running';
    const d = t.data || {};
    let body = '';
    if (t.phase === 'failed') body = `<p class="notice bad" data-design-component="notice">Smoke test unavailable: ${escapeHtml(t.error)}</p>`;
    else if (t.phase === 'done' && d.ok === false && d.error) body = `<p class="notice bad" data-design-component="notice">Smoke test failed: ${shown(d.error)}</p>`;
    else if (t.phase === 'done') {
      body = `
        <div class="verdict"><span class="chip ${d.ready ? 'ok' : 'warn'}" data-design-component="outcome-chip">${d.ready ? 'Ready' : 'Not ready'}</span>
          <span class="note">${d.ready ? 'The provider answered yes above the gate.' : 'The provider did not establish readiness above the gate.'}</span></div>
        <dl class="facts">
          <div><dt>Confidence</dt><dd>${gateMeter(d.confidence)}</dd></div>
          <div><dt>Latency</dt><dd class="mono">${Number.isFinite(d.latency_ms) ? `${d.latency_ms} ms` : DASH}</dd></div>
          <div><dt>Reported cost</dt><dd class="mono">${Number.isFinite(d.cost_usd) ? `$${d.cost_usd.toFixed(6)}` : DASH}</dd></div>
        </dl>`;
    }
    return `
      <div class="action">
        <button id="smoke-run" type="button" class="primary" data-design-component="button-primary" ${running || this.busy || !this.host ? 'disabled' : ''}>${running ? 'Testing' : 'Run smoke test'}</button>
      </div>
      <p class="caption">Sends one fixed readiness question to the decision provider with the selected model. The answer is not recorded in the decision log.</p>
      ${body}`;
  }

  renderCompose() {
    const c = this.compose;
    const running = c.phase === 'running';
    const d = c.data || {};
    let body = '';
    if (c.phase === 'failed') body = `<p class="notice bad" data-design-component="notice">Compose unavailable: ${escapeHtml(c.error)}</p>`;
    else if (c.phase === 'done' && d.ok === false) body = `<p class="notice bad" data-design-component="notice">The page was not published: ${shown(d.error)}</p>`;
    else if (c.phase === 'done') body = `<p class="notice ok" data-design-component="notice">Published <span class="mono">${shown(d.path)}</span>.</p>`;
    return `
      <div class="action">
        <label class="field">Plugin ID
          <input id="compose-plugin" type="text" spellcheck="false" autocomplete="off" value="${escapeHtml(this.composePlugin)}" ${running ? 'disabled' : ''}>
        </label>
        <label class="field grow">Page intent
          <input id="compose-intent" type="text" autocomplete="off" value="${escapeHtml(this.composeIntent)}" ${running ? 'disabled' : ''}>
        </label>
        <button id="compose-run" type="button" class="primary" data-design-component="button-primary" ${running || this.busy || !this.host ? 'disabled' : ''}>${running ? 'Composing' : 'Compose page'}</button>
      </div>
      <p class="caption">Asks the dashboard composer to choose published blocks for the intent and display the page.</p>
      ${body}`;
  }

  render() {
    const root = this.shadowRoot;
    if (!root) return;
    const loading = [this.status, this.sets, this.log].some(x => x.phase === 'loading');
    root.innerHTML = `
      <style>
        :host {
          display: block;
          box-sizing: border-box;
          padding: var(--spacing-lg, 16px);
          color: var(--colors-text, #f3e8ff);
          background: var(--colors-background, #13111c);
          font-family: var(--typography-body-font-family, 'Outfit', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
          font-size: var(--typography-body-font-size, 13px);
          font-weight: var(--typography-body-font-weight, 500);
        }
        *, *::before, *::after { box-sizing: border-box; }
        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
        }
        header { display: flex; align-items: center; justify-content: space-between; gap: var(--spacing-md, 12px); flex-wrap: wrap; margin-bottom: var(--spacing-lg, 16px); }
        h1 { margin: 0; font-family: var(--typography-heading-font-family, 'Outfit', sans-serif); font-size: var(--typography-heading-font-size, 18px); font-weight: var(--typography-heading-font-weight, 800); }
        h1 + p { margin: 2px 0 0; color: var(--colors-muted, #c4b5fd); font-size: var(--typography-label-font-size, 11px); }
        h2 { margin: 0 0 var(--spacing-md, 12px); font-size: var(--typography-label-font-size, 11px); font-weight: var(--typography-label-font-weight, 700); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
        .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: var(--spacing-md, 12px); }
        section { background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); min-width: 0; }
        section.wide { grid-column: 1 / -1; }
        .mono { font-family: var(--typography-mono-font-family, 'JetBrains Mono', ui-monospace, monospace); font-size: var(--typography-mono-font-size, 12px); overflow-wrap: anywhere; }
        .strong { font-weight: 700; }
        .verdict { display: flex; align-items: center; gap: var(--spacing-sm, 8px); flex-wrap: wrap; margin-bottom: var(--spacing-md, 12px); }
        .chip { font-size: var(--typography-label-font-size, 11px); font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; padding: 2px var(--spacing-sm, 8px); border-radius: var(--rounded-pill, 999px); border: 1px solid currentColor; white-space: nowrap; }
        .note, .caption { color: var(--colors-muted, #c4b5fd); font-size: var(--typography-label-font-size, 11px); }
        .caption { margin: var(--spacing-sm, 8px) 0 0; }
        .ok { color: var(--colors-ok, #34d399); }
        .warn { color: var(--colors-warn, #fbbf24); }
        .bad { color: var(--colors-danger, #f87171); }
        .muted { color: var(--colors-muted, #c4b5fd); }
        .facts { display: grid; gap: var(--spacing-xs, 4px); margin: 0; }
        .facts div { display: flex; justify-content: space-between; align-items: center; gap: var(--spacing-md, 12px); }
        dt { color: var(--colors-muted, #c4b5fd); }
        dd { margin: 0; text-align: right; min-width: 0; }
        .notice { margin: var(--spacing-sm, 8px) 0 0; padding: var(--spacing-sm, 8px); background: var(--colors-background, #13111c); border-radius: var(--rounded-sm, 4px); }
        .sets, .events { list-style: none; margin: var(--spacing-sm, 8px) 0 0; padding: 0; display: grid; gap: var(--spacing-sm, 8px); }
        .set-row, .event-row { background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-sm, 4px); padding: var(--spacing-sm, 8px); display: grid; gap: var(--spacing-sm, 8px); }
        .set-head { display: flex; justify-content: space-between; align-items: center; gap: var(--spacing-sm, 8px); flex-wrap: wrap; }
        .chips { display: flex; gap: var(--spacing-xs, 4px); flex-wrap: wrap; }
        .qchip { font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: 11px; padding: 2px 6px; border-radius: var(--rounded-sm, 4px); border: 1px solid var(--colors-line, #3b2a63); background: var(--colors-surface, #1c1829); }
        .result { border-top: 1px solid var(--colors-line, #3b2a63); padding-top: var(--spacing-sm, 8px); }
        summary { display: flex; align-items: center; gap: var(--spacing-sm, 8px); flex-wrap: wrap; cursor: pointer; min-height: 32px; }
        details[open] summary { margin-bottom: var(--spacing-sm, 8px); }
        .answers { width: 100%; border-collapse: collapse; margin-top: var(--spacing-sm, 8px); }
        .answers th { text-align: left; font-size: var(--typography-label-font-size, 11px); color: var(--colors-muted, #c4b5fd); font-weight: 700; padding: var(--spacing-xs, 4px); border-bottom: 1px solid var(--colors-line, #3b2a63); }
        .answers td { padding: var(--spacing-xs, 4px); vertical-align: middle; border-bottom: 1px solid var(--colors-line, #3b2a63); }
        .meter-wrap { display: inline-flex; align-items: center; gap: var(--spacing-sm, 8px); }
        .meter { position: relative; display: inline-block; width: 96px; height: 6px; border-radius: var(--rounded-pill, 999px); background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); overflow: visible; }
        .meter-fill { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: var(--colors-accent, #c084fc); }
        .meter-fill.below { background: var(--colors-warn, #fbbf24); }
        .gate-mark { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; background: var(--colors-text, #f3e8ff); }
        .action { display: flex; align-items: flex-end; gap: var(--spacing-sm, 8px); flex-wrap: wrap; }
        .field { display: grid; gap: var(--spacing-xs, 4px); color: var(--colors-muted, #c4b5fd); font-size: var(--typography-label-font-size, 11px); }
        .field.grow { flex: 1 1 220px; }
        input { min-height: 44px; padding: 0 var(--spacing-sm, 8px); color: var(--colors-text, #f3e8ff); background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-sm, 4px); font: inherit; }
        button { min-height: 44px; padding: 0 var(--spacing-lg, 16px); border-radius: var(--rounded-sm, 4px); cursor: pointer; font-family: var(--typography-label-font-family, 'Outfit', sans-serif); font-weight: 700; transition: background 0.15s ease; }
        button.primary { border: 0; color: var(--colors-on-primary, #ffffff); background: var(--colors-primary, #7c3aed); }
        button.primary:hover:not(:disabled) { background: var(--colors-primary-hover, #8b5cf6); }
        button.secondary { color: var(--colors-text, #f3e8ff); background: transparent; border: 1px solid var(--colors-line, #3b2a63); }
        button:disabled, input:disabled { opacity: 0.6; cursor: not-allowed; }
        button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid var(--colors-primary-hover, #8b5cf6); outline-offset: 2px; }
      </style>
      <header>
        <div>
          <h1>Decisions</h1>
          <p>Typed decisions, confidence gates and the recorded decision log</p>
        </div>
        <button id="refresh" type="button" class="secondary" data-design-component="button-secondary" ${loading || this.busy || !this.host ? 'disabled' : ''}>${loading ? 'Reading' : 'Refresh'}</button>
      </header>
      ${this.host ? '' : '<p class="notice bad" data-design-component="notice">No Total Recall host is connected, so the plugin operations cannot run.</p>'}
      <div class="grid">
        <section data-design-component="section" aria-labelledby="h-setup"><h2 id="h-setup">Setup</h2>${this.renderSetup()}</section>
        <section data-design-component="section" aria-labelledby="h-smoke"><h2 id="h-smoke">Smoke test</h2>${this.renderSmoke()}</section>
        <section class="wide" data-design-component="section" aria-labelledby="h-sets"><h2 id="h-sets">Question sets</h2>${this.renderSets()}</section>
        <section class="wide" data-design-component="section" aria-labelledby="h-log"><h2 id="h-log">Decision log</h2>${this.renderLog()}</section>
        <section class="wide" data-design-component="section" aria-labelledby="h-compose"><h2 id="h-compose">Compose a page</h2>${this.renderCompose()}</section>
      </div>`;

    root.getElementById('refresh')?.addEventListener('click', () => this.load());
    root.getElementById('validate')?.addEventListener('click', () => this.runValidate());
    root.getElementById('smoke-run')?.addEventListener('click', () => this.runSmoke());
    root.querySelectorAll('[data-run-set]').forEach(button => {
      button.addEventListener('click', () => this.runSet(button.getAttribute('data-run-set')));
    });
    root.getElementById('compose-plugin')?.addEventListener('input', e => { this.composePlugin = e.target.value; });
    root.getElementById('compose-intent')?.addEventListener('input', e => { this.composeIntent = e.target.value; });
    root.getElementById('compose-run')?.addEventListener('click', () => this.runCompose());
  }
}

if (!customElements.get('tr-decision-home')) {
  customElements.define('tr-decision-home', DecisionHome);
}
