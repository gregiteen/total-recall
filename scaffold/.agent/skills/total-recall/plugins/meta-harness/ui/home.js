const template = document.createElement('template');
template.innerHTML = `
  <style>
    :host {
      display: block;
      color: var(--color-text, #f1f5f9);
      font: 14px/1.5 var(--typography-body-font-family, system-ui, -apple-system, sans-serif);
    }
    * { box-sizing: border-box; }
    .home {
      background: var(--color-canvas, #0c1427);
      border: 1px solid var(--color-line, #334155);
      border-radius: var(--radius-frame, 8px);
      padding: var(--spacing-inset, 14px);
      display: grid;
      gap: 12px;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .logo {
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.14);
      border: 1px solid rgba(56, 189, 248, 0.35);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    h2 {
      font-size: var(--typography-title-font-size, 17px);
      font-weight: var(--typography-title-font-weight, 650);
      margin: 0;
      line-height: 1.2;
    }
    h3 {
      font-size: 13px;
      font-weight: 650;
      margin: 0;
      letter-spacing: 0.02em;
    }
    p { margin: 0.2rem 0; }
    .subtle { color: var(--color-muted, #94a3b8); font-size: 12.5px; }
    .mono {
      font-family: var(--typography-label-font-family, ui-monospace, SFMono-Regular, Menlo, monospace);
      font-size: 11.5px;
    }
    .label {
      color: var(--color-signal, #38bdf8);
      font: 600 11px/1.3 var(--typography-label-font-family, ui-monospace, monospace);
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    [data-error] { color: var(--color-danger, #ef4444); }

    /* Summary KPI strip */
    .kpis {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }
    .kpi {
      background: var(--color-surface, #1e293b);
      border: 1px solid var(--color-line, #334155);
      border-radius: 8px;
      padding: 8px 10px;
      min-width: 0;
    }
    .kpi-val {
      font-size: 15px;
      font-weight: 700;
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Tabs */
    .tabs {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      border-bottom: 1px solid var(--color-line, #334155);
      padding-bottom: 8px;
    }
    .tab {
      background: transparent;
      border: 1px solid transparent;
      border-radius: 7px;
      color: var(--color-muted, #94a3b8);
      font: 600 12.5px/1.2 inherit;
      min-height: 34px;
      padding: 6px 10px;
      cursor: pointer;
    }
    .tab:hover { color: var(--color-text, #f1f5f9); background: rgba(148, 163, 184, 0.1); }
    .tab[aria-selected="true"] {
      color: var(--color-text, #f1f5f9);
      background: rgba(56, 189, 248, 0.14);
      border-color: rgba(56, 189, 248, 0.45);
    }
    .panel[hidden] { display: none; }
    .panel { display: grid; gap: 10px; }

    /* Cards & rows */
    .card {
      background: var(--color-surface, #1e293b);
      border: 1px solid var(--color-line, #334155);
      border-radius: 8px;
      padding: 10px 12px;
      display: grid;
      gap: 8px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .list {
      display: grid;
      gap: 6px;
    }
    .item {
      background: rgba(12, 20, 39, 0.55);
      border: 1px solid var(--color-line, #334155);
      border-radius: 7px;
      padding: 8px 10px;
      display: grid;
      gap: 4px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--color-line, #334155);
      background: rgba(148, 163, 184, 0.12);
      color: var(--color-text, #f1f5f9);
      white-space: nowrap;
    }
    .pill.ok { background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.4); color: #34d399; }
    .pill.warn { background: rgba(245, 158, 11, 0.15); border-color: rgba(245, 158, 11, 0.4); color: #fbbf24; }
    .pill.err { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.4); color: #f87171; }
    .pill.info { background: rgba(56, 189, 248, 0.15); border-color: rgba(56, 189, 248, 0.4); color: #38bdf8; }
    .active-tasks {
      background: var(--color-surface, #1e293b);
      border: 1px solid rgba(56, 189, 248, 0.4);
      border-radius: 8px;
      padding: 10px 12px;
      display: grid;
      gap: 8px;
    }
    .live-dot {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--color-success, #10b981);
      margin-right: 6px;
    }

    .bar-track {
      height: 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.18);
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--color-signal, #38bdf8);
    }
    .bar-fill.warn { background: var(--color-warning, #f59e0b); }
    .bar-fill.err { background: var(--color-danger, #ef4444); }

    a.link {
      color: var(--color-signal, #38bdf8);
      text-decoration: none;
      font-size: 12px;
      font-weight: 500;
    }
    a.link:hover { text-decoration: underline; }

    /* Chat Default section */
    .route {
      border-inline-start: 2px solid var(--color-signal, #38bdf8);
      background: var(--color-surface, #1e293b);
      padding: 0.6rem 0.75rem;
      border-radius: 0 6px 6px 0;
    }
    .fields {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
      gap: 10px;
    }
    label { display: block; font-weight: 600; font-size: 13px; }
    input, select, button {
      background: var(--color-surface, #1e293b);
      border: 1px solid var(--color-line, #334155);
      border-radius: var(--radius-frame, 8px);
      color: inherit;
      font: inherit;
      min-height: 38px;
      padding: 0.35rem 0.7rem;
    }
    button.sm { min-height: 30px; padding: 0.2rem 0.55rem; font-size: 12px; }
    input, select { width: 100%; min-width: 0; margin-top: 0.3rem; }
    button { cursor: pointer; }
    button:disabled { cursor: default; opacity: 0.55; }
    button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
      outline: 2px solid var(--color-signal, #38bdf8);
      outline-offset: 2px;
    }
    .actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
    #save { border-color: var(--color-signal, #38bdf8); }

    @media (max-width: 560px) {
      .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .fields { grid-template-columns: 1fr; }
    }
  </style>

  <section class="home" aria-labelledby="mh-title">
    <header>
      <div class="brand">
        <div class="logo" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1.5"></rect>
            <rect x="14" y="3" width="7" height="7" rx="1.5"></rect>
            <rect x="14" y="14" width="7" height="7" rx="1.5"></rect>
            <rect x="3" y="14" width="7" height="7" rx="1.5"></rect>
            <path d="M10 6.5h4M6.5 10v4M17.5 10v4M10 17.5h4"></path>
          </svg>
        </div>
        <div>
          <h2 id="mh-title">Metaharness</h2>
          <p class="subtle">Fleet harnesses, quotas, failover, and Chat handoff</p>
        </div>
      </div>
      <button type="button" id="refresh">Refresh</button>
    </header>

    <div class="active-tasks" aria-label="Active tasks" aria-live="polite">
      <div class="row">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="live-dot" aria-hidden="true"></span>
          <h3>Active Tasks</h3>
          <span class="pill ok" id="sessions-count">0</span>
          <span class="subtle mono" id="sessions-updated">Auto-refresh 5s</span>
        </div>
        <button type="button" class="sm" id="reload-sessions">Refresh</button>
      </div>
      <div class="list" id="sessions-list">
        <div class="subtle">Checking active tasks…</div>
      </div>
      <details id="recent-wrap" open>
        <summary class="label" style="cursor:pointer;user-select:none">Recent Tasks (<span id="recent-count">0</span>)</summary>
        <div class="list" id="recent-list" style="margin-top:6px">
          <div class="subtle">Loading recent tasks…</div>
        </div>
      </details>
    </div>

    <div class="kpis" aria-label="Metaharness summary">
      <div class="kpi">
        <div class="label">Installed</div>
        <div class="kpi-val" id="kpi-installed">—</div>
      </div>
      <div class="kpi">
        <div class="label">Signed in</div>
        <div class="kpi-val" id="kpi-auth">—</div>
      </div>
      <div class="kpi">
        <div class="label">Active runs</div>
        <div class="kpi-val" id="kpi-sessions">—</div>
      </div>
      <div class="kpi">
        <div class="label">Failover</div>
        <div class="kpi-val" id="kpi-failover">—</div>
      </div>
    </div>

    <nav class="tabs" role="tablist" aria-label="Metaharness views">
      <button type="button" class="tab" role="tab" data-tab="fleet" aria-selected="true">Fleet</button>
      <button type="button" class="tab" role="tab" data-tab="quotas" aria-selected="false">Quotas &amp; Mesh</button>
      <button type="button" class="tab" role="tab" data-tab="reasoning" aria-selected="false">Failover</button>
      <button type="button" class="tab" role="tab" data-tab="storage" aria-selected="false">Storage</button>
      <button type="button" class="tab" role="tab" data-tab="chat" aria-selected="false">Chat Default</button>
    </nav>

    <!-- Fleet Tab -->
    <div class="panel" data-panel="fleet">
      <div class="row">
        <span class="label" id="fleet-meta">Checking installed harnesses…</span>
        <button type="button" class="sm" id="jump-quotas">Inspect quotas</button>
      </div>
      <div class="list" id="fleet-list">
        <div class="subtle">Loading harness inventory…</div>
      </div>
    </div>

    <!-- Quotas & Mesh Tab -->
    <div class="panel" data-panel="quotas" hidden>
      <div class="row">
        <span class="label" id="quota-meta">Live usage and mesh telemetry</span>
        <button type="button" class="sm" id="load-quotas">Refresh quotas</button>
      </div>
      <div class="card">
        <h3>Mesh Nodes</h3>
        <div class="list" id="mesh-list">
          <div class="subtle">Select Refresh quotas to probe mesh nodes.</div>
        </div>
      </div>
      <div class="card">
        <h3>Harness Quotas</h3>
        <div class="list" id="quota-list">
          <div class="subtle">Select Refresh quotas to check usage windows.</div>
        </div>
      </div>
    </div>

    <!-- Reasoning Failover Tab -->
    <div class="panel" data-panel="reasoning" hidden>
      <div class="card">
        <div class="row">
          <h3>Background Reasoning Failover</h3>
          <span class="pill info" id="reasoning-threshold">—</span>
        </div>
        <div class="list" id="reasoning-list">
          <div class="subtle">Loading reasoning order…</div>
        </div>
      </div>
    </div>

    <!-- Storage Tab -->
    <div class="panel" data-panel="storage" hidden>
      <div class="row">
        <div>
          <h3>Managed Codex storage</h3>
          <p class="subtle" id="storage-meta" role="status">Run a read-only inventory on this node.</p>
        </div>
        <button type="button" class="sm" id="load-storage">Scan storage</button>
      </div>
      <div class="kpis" aria-label="Storage summary">
        <div class="kpi"><div class="label">Managed files</div><div class="kpi-val" id="storage-files">—</div></div>
        <div class="kpi"><div class="label">Managed bytes</div><div class="kpi-val" id="storage-bytes">—</div></div>
        <div class="kpi"><div class="label">Interactive IDs</div><div class="kpi-val" id="storage-interactive">—</div></div>
        <div class="kpi"><div class="label">Incomplete metadata</div><div class="kpi-val" id="storage-incomplete">—</div></div>
      </div>
      <div class="card">
        <div class="row">
          <h3>Protection reasons</h3>
          <span class="pill info">Read-only</span>
        </div>
        <div class="list" id="storage-list"><div class="subtle">Scan storage to inspect the ownership inventory.</div></div>
        <p class="subtle">No archive or deletion is authorized by this report. Native interactive and uncertain ownership records remain protected.</p>
      </div>
    </div>

    <!-- Chat Default Tab -->
    <div class="panel" data-panel="chat" hidden>
      <div class="route" aria-live="polite">
        <div class="label">Saved handoff</div>
        <strong id="saved">Reading Chat settings…</strong>
        <p class="subtle" id="mode"></p>
      </div>
      <div class="fields">
        <label>Registered harness
          <select id="adapter" disabled><option value="">Choose a harness</option></select>
        </label>
        <label>Optional launch URL
          <input id="url" type="text" inputmode="url" autocomplete="off" maxlength="2048" disabled>
        </label>
      </div>
      <p class="subtle">Use a trusted HTTPS page or a supported native Chat link.</p>
      <div class="actions">
        <p id="notice" class="subtle" role="status"></p>
        <button type="button" id="save" disabled>Save default</button>
      </div>
    </div>
  </section>
`;

const adapterId = /^[a-z][a-z0-9-]{0,63}$/;
const nativeDraft = /^codex:\/\/threads\/new(?:\?|$)/;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const child of children) {
    if (child !== null && child !== undefined) node.append(child);
  }
  return node;
}

function pctBar(percent) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = clamped >= 85 ? 'err' : clamped >= 65 ? 'warn' : '';
  const track = el('div', { class: 'bar-track' });
  const fill = el('div', { class: `bar-fill ${tone}`.trim() });
  fill.style.width = `${clamped}%`;
  track.append(fill);
  return track;
}

class MetaharnessHome extends HTMLElement {
  #target = null;
  #working = false;
  #quotaLoaded = false;
  #quotaLoading = false;
  #sessionsLoading = false;
  #storageLoading = false;
  #sessionsTimer = null;
  #activeTab = 'fleet';

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).append(template.content.cloneNode(true));
    this.#field('refresh').addEventListener('click', () => void this.load());
    this.#field('save').addEventListener('click', () => void this.#save());
    this.#field('load-quotas').addEventListener('click', () => void this.#loadQuotas());
    this.#field('load-storage').addEventListener('click', () => void this.#loadStorage());
    this.#field('reload-sessions').addEventListener('click', () => void this.#loadSessions());
    this.#field('jump-quotas').addEventListener('click', () => this.#selectTab('quotas'));
    this.#field('adapter').addEventListener('change', () => {
      this.#fillUrl();
      this.#syncControls();
    });
    for (const tab of this.shadowRoot.querySelectorAll('.tab')) {
      tab.addEventListener('click', () => this.#selectTab(tab.dataset.tab));
    }
  }

  connectedCallback() {
    this.#startAutoRefresh();
  }

  disconnectedCallback() {
    if (this.#sessionsTimer !== null) {
      clearInterval(this.#sessionsTimer);
      this.#sessionsTimer = null;
    }
  }

  #startAutoRefresh() {
    if (this.#sessionsTimer !== null) return;
    this.#sessionsTimer = setInterval(() => {
      if (this.host?.run) void this.#loadSessions({ silent: true });
    }, 5000);
  }

  #field(id) {
    return this.shadowRoot.getElementById(id);
  }

  #selectTab(name) {
    this.#activeTab = name;
    for (const tab of this.shadowRoot.querySelectorAll('.tab')) {
      tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    }
    for (const panel of this.shadowRoot.querySelectorAll('.panel')) {
      panel.hidden = panel.dataset.panel !== name;
    }
    if (name === 'quotas' && !this.#quotaLoaded && !this.#quotaLoading) {
      void this.#loadQuotas();
    }
  }

  #notice(text, error = false) {
    const notice = this.#field('notice');
    notice.textContent = text;
    notice.toggleAttribute('data-error', error);
  }

  #syncControls() {
    const adapter = this.#field('adapter');
    const locked = this.#working || !this.#target;
    adapter.disabled = locked;
    this.#field('url').disabled = locked || !adapter.value;
    this.#field('save').disabled = locked || !adapter.value;
    this.#field('refresh').disabled = this.#working;
  }

  #fillUrl() {
    const { harness, href } = this.#target || {};
    this.#field('url').value = harness?.id === this.#field('adapter').value && typeof href === 'string' && !nativeDraft.test(href)
      ? href : '';
  }

  #showTarget(target) {
    if (target?.ok !== true || typeof target.configured !== 'boolean' || !Array.isArray(target.choices)) {
      throw new Error('Invalid Chat target');
    }
    const choices = target.choices.filter(choice => typeof choice?.id === 'string' &&
      adapterId.test(choice.id) && typeof choice.name === 'string');
    const selected = choices.find(choice => choice.id === target.harness?.id);
    if (target.configured && !selected) throw new Error('Invalid saved Chat adapter');
    this.#target = { choices, harness: selected, href: target.href };
    const picker = this.#field('adapter');
    picker.replaceChildren(new Option('Choose a harness', ''), ...choices.map(choice => new Option(choice.name, choice.id)));
    picker.value = selected?.id || '';
    this.#fillUrl();
    this.#field('saved').textContent = selected?.name || 'Choose a default harness';
    this.#field('mode').textContent = !selected
      ? target.warning || `${choices.length} registered harnesses`
      : nativeDraft.test(target.href) ? 'Opens a reviewable native draft'
        : target.href ? 'Opens the saved destination' : 'Copy context from the Chat drawer';
  }

  #renderFleet(data) {
    const agents = Array.isArray(data?.agents) ? data.agents : [];
    const installed = agents.filter(a => a.installed);
    const authed = installed.filter(a => a.authenticated === true);
    this.#field('kpi-installed').textContent = `${installed.length}/${agents.length}`;
    this.#field('kpi-auth').textContent = `${authed.length} ready`;
    this.#field('fleet-meta').textContent = `${installed.length} installed · ${authed.length} signed in`;

    const rank = a => (a.installed ? 0 : 10) + (a.authenticated === true ? 0 : a.authenticated === 'unknown' ? 1 : 2) + (a.blockedBy ? 3 : 0);
    const sorted = [...agents].sort((a, b) => rank(a) - rank(b));

    const list = this.#field('fleet-list');
    if (!sorted.length) {
      list.replaceChildren(el('div', { class: 'subtle', text: 'No harnesses reported.' }));
      return;
    }

    const docsMap = new Map((data?.documentation?.agents || []).map(d => [d.id, d]));
    list.replaceChildren(...sorted.map(agent => {
      const authClass = !agent.installed ? 'err' : agent.blockedBy ? 'warn' : agent.authenticated === true ? 'ok' : agent.authenticated === 'unknown' ? 'warn' : 'err';
      const authLabel = !agent.installed ? 'Missing' : agent.blockedBy ? agent.blockedBy : agent.authenticated === true ? 'Signed in' : agent.authenticated === 'unknown' ? 'Unverified' : 'Signed out';
      const doc = docsMap.get(agent.id);

      const header = el('div', { class: 'row' },
        el('div', {},
          el('strong', { text: agent.name || agent.id }),
          agent.version ? el('span', { class: 'subtle mono', text: ` v${agent.version}` }) : null,
        ),
        el('span', { class: `pill ${authClass}`, text: authLabel }),
      );

      const meta = el('div', { class: 'row' },
        el('span', {
          class: 'subtle mono',
          text: doc ? `${doc.pages} doc pages cached` : agent.id,
        }),
        typeof agent.docs === 'string' && agent.docs.startsWith('https://')
          ? el('a', { class: 'link', href: agent.docs, target: '_blank', rel: 'noopener noreferrer', text: 'Docs ↗' })
          : null,
      );

      return el('div', { class: 'item' }, header, meta);
    }));
  }

  #renderReasoning(data) {
    const order = Array.isArray(data?.order) ? data.order : [];
    const maxPct = typeof data?.maxUsagePercent === 'number' ? data.maxUsagePercent : null;
    const holdMin = typeof data?.holdMinutes === 'number' ? data.holdMinutes : null;
    this.#field('reasoning-threshold').textContent = maxPct !== null ? `Cap ${maxPct}%` : 'Default';
    this.#field('kpi-failover').textContent = order.length
      ? `${order.slice(0, 2).map(o => o.harness).join('→')}${order.length > 2 ? ` +${order.length - 2}` : ''}`
      : 'None';

    const list = this.#field('reasoning-list');
    if (!order.length) {
      list.replaceChildren(el('div', { class: 'subtle', text: 'No reasoning failover order configured.' }));
      return;
    }

    list.replaceChildren(...order.map((entry, idx) =>
      el('div', { class: 'item' },
        el('div', { class: 'row' },
          el('span', {},
            el('strong', { text: `${idx + 1}. ${entry.harness}` }),
            entry.model ? el('span', { class: 'subtle mono', text: ` · ${entry.model}` }) : null,
          ),
          el('span', { class: `pill ${idx < 3 ? 'ok' : 'info'}`, text: idx < 3 ? 'Primary' : 'Fallback' }),
        ),
      ),
    ));
    if (holdMin !== null) {
      list.append(el('div', { class: 'subtle', text: `Usage threshold: ${maxPct ?? 80}% · Hold window: ${holdMin}m` }));
    }
  }

  #renderSessions(data) {
    const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
    this.#field('kpi-sessions').textContent = String(sessions.length);
    const countPill = this.#field('sessions-count');
    if (countPill) {
      countPill.textContent = String(sessions.length);
      countPill.className = `pill ${sessions.length ? 'ok' : 'info'}`;
    }
    const updated = this.#field('sessions-updated');
    if (updated) {
      const ts = data?.observedAt ? new Date(data.observedAt) : new Date();
      updated.textContent = `Live · ${ts.toLocaleTimeString()}`;
    }
    const list = this.#field('sessions-list');
    if (!sessions.length) {
      list.replaceChildren(el('div', { class: 'subtle', text: 'No active tasks running right now.' }));
    } else {
      list.replaceChildren(...sessions.map(s => {
        const id = s.job || s.jobId || s.id || s.sessionId || 'unknown';
        const cancelBtn = el('button', { type: 'button', class: 'sm', text: 'Cancel' });
        cancelBtn.addEventListener('click', async () => {
          cancelBtn.disabled = true;
          cancelBtn.textContent = 'Cancelling…';
          try {
            await this.host.run('cancel', [String(id)]);
            await this.#loadSessions();
          } catch {
            cancelBtn.disabled = false;
            cancelBtn.textContent = 'Cancel';
          }
        });

        const headline = s.title || s.task || `${s.agent || s.harness || 'harness'} · ${String(id)}`;
        const started = s.startedAt ? `Started ${new Date(s.startedAt).toLocaleTimeString()}` : '';
        const metaParts = [s.agent || s.harness || 'starting', s.repo, s.status || 'running', started].filter(Boolean);

        return el('div', { class: 'item' },
          el('div', { class: 'row' },
            el('strong', { text: headline }),
            cancelBtn,
          ),
          el('div', { class: 'subtle mono', text: metaParts.join(' · ') }),
        );
      }));
    }

    this.#renderRecent(Array.isArray(data?.recent) ? data.recent : []);
  }

  #renderRecent(recent) {
    const countEl = this.#field('recent-count');
    if (countEl) countEl.textContent = String(recent.length);
    const list = this.#field('recent-list');
    if (!list) return;
    if (!recent.length) {
      list.replaceChildren(el('div', { class: 'subtle', text: 'No recent finished tasks.' }));
      return;
    }

    list.replaceChildren(...recent.slice(0, 6).map(r => {
      const tone = r.status === 'completed' ? 'ok' : r.status === 'cancelled' ? 'warn' : 'err';
      const label = r.status === 'completed' ? 'Done' : r.status === 'cancelled' ? 'Cancelled' : 'Failed';
      const finished = r.finishedAt ? new Date(r.finishedAt).toLocaleTimeString() : '';
      const metaParts = [r.harness, r.repo, finished].filter(Boolean);

      let actionNode = el('span', { class: `pill ${tone}`, text: label });
      if (r.canResume && r.job) {
        const resumeBtn = el('button', { type: 'button', class: 'sm', text: 'Resume' });
        resumeBtn.addEventListener('click', async () => {
          resumeBtn.disabled = true;
          resumeBtn.textContent = 'Resuming…';
          try {
            await this.host.run('resume', [String(r.job), 'Continue from saved session and finish the task.', '--background']);
            await this.#loadSessions();
          } catch {
            resumeBtn.disabled = false;
            resumeBtn.textContent = 'Resume';
          }
        });
        actionNode = el('div', { style: 'display:flex;align-items:center;gap:6px' }, actionNode, resumeBtn);
      }

      return el('div', { class: 'item' },
        el('div', { class: 'row' },
          el('strong', { text: r.title || r.job }),
          actionNode,
        ),
        el('div', { class: 'subtle mono', text: metaParts.join(' · ') }),
        r.error ? el('div', { class: 'subtle', 'data-error': true, text: r.error }) : null,
      );
    }));
  }

  #renderQuotas(data) {
    const nodes = Array.isArray(data?.fleet?.nodes) ? data.fleet.nodes : [];
    const meshList = this.#field('mesh-list');
    if (!nodes.length) {
      meshList.replaceChildren(el('div', { class: 'subtle', text: 'No mesh telemetry returned.' }));
    } else {
      meshList.replaceChildren(...nodes.map(n => {
        const memPct = typeof n.memoryUtilizationPercent === 'number' ? Math.round(n.memoryUtilizationPercent) : null;
        const load = typeof n.loadAvg1m === 'number' ? n.loadAvg1m.toFixed(2) : '—';
        return el('div', { class: 'item' },
          el('div', { class: 'row' },
            el('strong', { text: n.hostname || n.ip }),
            el('span', { class: `pill ${n.online ? 'ok' : 'err'}`, text: n.self ? 'Local' : n.online ? 'Online' : 'Offline' }),
          ),
          el('div', {
            class: 'subtle mono',
            text: `${n.cpuCores ?? '?'} CPU · load ${load} · ${n.freeMemGB ?? '?'} / ${n.totalMemGB ?? '?'} GB free`,
          }),
          memPct !== null ? pctBar(memPct) : null,
        );
      }));
    }

    const quotas = data?.quotas || {};
    const entries = Object.entries(quotas).filter(([k, v]) => k !== 'system' && v && typeof v === 'object');
    const quotaList = this.#field('quota-list');
    if (!entries.length) {
      quotaList.replaceChildren(el('div', { class: 'subtle', text: 'No harness quota data available.' }));
    } else {
      quotaList.replaceChildren(...entries.map(([id, q]) => {
        const pillClass = q.status === 'ready' ? 'ok' : q.status === 'unverified' ? 'warn' : 'info';
        const used = typeof q.usagePercent === 'number' ? q.usagePercent
          : typeof q.weeklyUsedPercent === 'number' ? q.weeklyUsedPercent
            : typeof q.rolling5hUsedPercent === 'number' ? q.rolling5hUsedPercent : null;

        return el('div', { class: 'item' },
          el('div', { class: 'row' },
            el('span', {},
              el('strong', { text: id }),
              q.billingModel ? el('span', { class: 'subtle mono', text: ` · ${q.billingModel}` }) : null,
            ),
            el('span', { class: `pill ${pillClass}`, text: used !== null ? `${Math.round(used)}% used` : (q.status || 'unknown') }),
          ),
          used !== null ? pctBar(used) : null,
          q.quotaNote ? el('div', { class: 'subtle', text: q.quotaNote }) : null,
        );
      }));
    }

    this.#field('quota-meta').textContent = data?.timestamp
      ? `Observed ${new Date(data.timestamp).toLocaleTimeString()}`
      : 'Live usage and mesh telemetry';
  }

  async #loadQuotas() {
    if (this.#quotaLoading) return;
    this.#quotaLoading = true;
    const btn = this.#field('load-quotas');
    btn.disabled = true;
    btn.textContent = 'Probing…';
    try {
      const data = await this.host.run('quota');
      this.#quotaLoaded = true;
      this.#renderQuotas(data);
    } catch {
      this.#field('quota-meta').textContent = 'Could not read quota telemetry.';
    } finally {
      this.#quotaLoading = false;
      btn.disabled = false;
      btn.textContent = 'Refresh quotas';
    }
  }

  async #loadStorage() {
    if (this.#storageLoading) return;
    this.#storageLoading = true;
    const button = this.#field('load-storage');
    const meta = this.#field('storage-meta');
    button.disabled = true;
    button.textContent = 'Scanning…';
    meta.textContent = 'Reading local ownership evidence…';
    try {
      const report = await this.host.run('storage-inventory');
      const counts = report?.managedCodex;
      if (report?.ok !== true || report.dryRun !== true || report.archiveAuthorized !== false ||
          !counts || !Number.isSafeInteger(counts.files) || counts.files < 0 ||
          !Number.isSafeInteger(counts.bytes) || counts.bytes < 0 ||
          !Number.isSafeInteger(counts.interactiveIdentities) || counts.interactiveIdentities < 0 ||
          !Number.isSafeInteger(report.incompleteMetadata) || report.incompleteMetadata < 0 ||
          !report.classification || typeof report.classification !== 'object') throw new Error('Invalid inventory');
      const number = value => new Intl.NumberFormat().format(value);
      const size = bytes => bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB'
        : bytes >= 1e6 ? (bytes / 1e6).toFixed(1) + ' MB' : number(bytes) + ' B';
      const labels = {
        'interactive-overlap': 'Interactive overlap',
        'interactive-inventory-incomplete': 'Incomplete interactive inventory',
        'duplicate-native-id': 'Duplicate native ID',
        'active-or-unresolved': 'Active or unresolved',
        'retained-or-recoverable': 'Retained or recoverable',
        'ambiguous-owner-metadata': 'Ambiguous owner metadata',
        'unknown-owner': 'Unknown owner',
        'incomplete-receipt': 'Incomplete receipt',
        'terminal-owner-needs-archive-verification': 'Terminal owner — archive verification required',
      };
      const rows = Object.entries(report.classification);
      if (rows.some(([key, row]) => !Object.hasOwn(labels, key) || !Number.isSafeInteger(row?.files) ||
          row.files < 0 || !Number.isSafeInteger(row.bytes) || row.bytes < 0) ||
          rows.reduce((sum, [,row]) => sum + row.files, 0) !== counts.files ||
          rows.reduce((sum, [,row]) => sum + row.bytes, 0) !== counts.bytes) throw new Error('Invalid classifications');
      this.#field('storage-files').textContent = number(counts.files);
      this.#field('storage-bytes').textContent = size(counts.bytes);
      this.#field('storage-interactive').textContent = number(counts.interactiveIdentities);
      this.#field('storage-incomplete').textContent = number(report.incompleteMetadata);
      this.#field('storage-list').replaceChildren(...(rows.length ? rows.sort((a,b) => b[1].bytes - a[1].bytes).map(([reason,row]) =>
        el('div', { class: 'item' }, el('div', { class: 'row' },
          el('strong', { text: labels[reason] }), el('span', { class: 'mono', text: number(row.files) + ' files · ' + size(row.bytes) })),
          el('div', { class: 'bar-track', role: 'meter', 'aria-label': labels[reason] + ' share of managed bytes',
            'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': counts.bytes ? Math.round(row.bytes * 100 / counts.bytes) : 0 },
            el('div', { class: 'bar-fill', style: 'width:' + (counts.bytes ? row.bytes * 100 / counts.bytes : 0) + '%' }))))
        : [el('div', { class: 'subtle', text: 'No managed rollout files found.' })]));
      meta.textContent = 'Scanned at ' + new Date().toLocaleTimeString() + ' · no changes made';
    } catch {
      for (const id of ['storage-files','storage-bytes','storage-interactive','storage-incomplete']) this.#field(id).textContent = '—';
      this.#field('storage-list').replaceChildren(el('div', { class: 'subtle', text: 'Storage inventory unavailable. No archive or deletion is authorized.' }));
      meta.textContent = 'Could not verify the storage inventory.';
    } finally {
      this.#storageLoading = false;
      button.disabled = false;
      button.textContent = 'Scan storage';
    }
  }

  async #loadSessions({ silent = false } = {}) {
    if (this.#sessionsLoading) return;
    this.#sessionsLoading = true;
    const btn = this.#field('reload-sessions');
    if (!silent && btn) btn.disabled = true;
    try {
      this.#renderSessions(await this.host.run('active-sessions'));
    } catch {
      if (!silent) {
        this.#field('sessions-list').replaceChildren(el('div', { class: 'subtle', text: 'Could not read active tasks.' }));
      }
    } finally {
      this.#sessionsLoading = false;
      if (btn) btn.disabled = false;
    }
  }

  async load() {
    if (this.#working) return;
    this.#working = true;
    this.#syncControls();
    this.#notice('Reading settings…');

    const [statusRes, reasoningRes, sessionsRes, chatRes] = await Promise.allSettled([
      this.host.run('status'),
      this.host.run('reasoning-config'),
      this.host.run('active-sessions'),
      this.host.run('chat-target'),
    ]);

    if (statusRes.status === 'fulfilled') {
      this.#renderFleet(statusRes.value);
    } else {
      this.#field('fleet-list').replaceChildren(el('div', { class: 'subtle', text: 'Harness status unavailable.' }));
    }

    if (reasoningRes.status === 'fulfilled') {
      this.#renderReasoning(reasoningRes.value);
    } else {
      this.#field('reasoning-list').replaceChildren(el('div', { class: 'subtle', text: 'Reasoning config unavailable.' }));
    }

    if (sessionsRes.status === 'fulfilled') {
      this.#renderSessions(sessionsRes.value);
    } else {
      this.#field('kpi-sessions').textContent = '—';
      this.#field('sessions-list').replaceChildren(el('div', { class: 'subtle', text: 'Active sessions unavailable.' }));
    }

    if (chatRes.status === 'fulfilled') {
      try {
        this.#showTarget(chatRes.value);
        this.#notice('');
      } catch {
        this.#target = null;
        this.#field('saved').textContent = 'Chat settings unavailable';
        this.#field('mode').textContent = '';
        this.#notice('Reload to try the owner read again.', true);
      }
    } else {
      this.#target = null;
      this.#field('saved').textContent = 'Chat settings unavailable';
      this.#field('mode').textContent = '';
      this.#notice('Reload to try the owner read again.', true);
    }

    if (this.#activeTab === 'quotas') {
      void this.#loadQuotas();
    }

    this.#working = false;
    this.#syncControls();
  }

  async #save() {
    const id = this.#field('adapter').value;
    if (this.#working || !this.#target?.choices.some(choice => choice.id === id)) return;
    const url = this.#field('url').value.trim();
    this.#working = true;
    this.#syncControls();
    this.#notice('Saving Chat default…');
    try {
      const target = await this.host.run('chat-default', [id, ...(url ? ['--url', url] : [])]);
      this.#showTarget(target);
      this.#notice('Chat default saved.');
    } catch {
      this.#notice('Could not save the default. Check the harness and launch URL.', true);
    } finally {
      this.#working = false;
      this.#syncControls();
    }
  }
}

if (!customElements.get('tr-metaharness-home')) customElements.define('tr-metaharness-home', MetaharnessHome);
