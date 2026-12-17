/**
 * Plugin Manager — native Home console.
 * Installed plugin inventory with search & activation toggles, bundled/peer discovery,
 * and on-demand SKILL.md and dependency audits.
 */

const STYLE = `
  :host { display: block; background: var(--color-background, #0b1120); color: var(--color-text, #e2e8f0);
    font: 14px/1.5 var(--font-body, system-ui, -apple-system, sans-serif); padding: 18px; box-sizing: border-box; }
  * { box-sizing: border-box; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 16px; }
  h1 { margin: 0; font: 600 20px/1.2 inherit; color: var(--color-text, #e2e8f0); }
  h2 { margin: 0 0 10px; font: 700 11px/1.2 inherit; letter-spacing: 0.06em; text-transform: uppercase; color: var(--color-muted, #94a3b8); }
  p { margin: 0 0 10px; }
  .muted { color: var(--color-muted, #94a3b8); font-size: 13px; }
  .mono { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; overflow-wrap: anywhere; }
  .tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
  .tab { min-height: 44px; padding: 0 14px; border-radius: 6px; border: 1px solid var(--color-border, #334155); background: var(--color-surface, #0f172a);
    color: var(--color-text, #e2e8f0); font: 600 13px/1 inherit; cursor: pointer; }
  .tab[aria-selected="true"] { background: var(--color-primary, #3b82f6); color: #ffffff; border-color: transparent; }
  .panel { background: var(--color-surface, #0f172a); border: 1px solid var(--color-border, #334155); border-radius: 8px; padding: 16px; margin-bottom: 14px; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  input { min-height: 44px; flex: 1 1 220px; padding: 8px 12px; border-radius: 6px; border: 1px solid var(--color-border, #334155);
    background: var(--color-background, #0b1120); color: var(--color-text, #e2e8f0); font: 14px/1.4 inherit; }
  [data-design-component="action-button"] { min-height: 44px; padding: 0 14px; border-radius: 6px; border: 0;
    background: var(--color-primary, #3b82f6); color: #ffffff; font: 600 12px/1 inherit; cursor: pointer; }
  [data-design-component="action-button"][data-variant="quiet"] { background: transparent; color: var(--color-text, #e2e8f0); border: 1px solid var(--color-border, #334155); }
  [data-design-component="action-button"]:disabled { opacity: 0.5; cursor: not-allowed; }
  [data-design-component="status-pill"] { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font: 700 11px/1.2 inherit; text-transform: uppercase; letter-spacing: 0.05em; }
  [data-design-component="status-pill"][data-state="ok"] { background: var(--color-success, #4ade80); color: #052e16; }
  [data-design-component="status-pill"][data-state="warn"] { background: var(--color-warning, #facc15); color: #2b2100; }
  [data-design-component="status-pill"][data-state="bad"] { background: var(--color-danger, #f87171); color: #2d0707; }
  [data-design-component="plugin-row"] { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px;
    border-top: 1px solid var(--color-border, #334155); padding: 10px 0; }
  [data-design-component="plugin-row"]:first-child { border-top: 0; padding-top: 0; }
  [data-design-component="detail-box"] { margin: 10px 0 0; max-height: 360px; overflow: auto; padding: 12px; border-radius: 6px;
    background: var(--color-background, #0b1120); border: 1px solid var(--color-border, #334155); font: 12px/1.45 ui-monospace, monospace; white-space: pre-wrap; }
  [data-design-component="notice"] { padding: 12px; border-radius: 6px; border: 1px solid var(--color-border, #334155); border-left: 3px solid var(--color-accent, #38bdf8); margin-bottom: 12px; }
  [data-design-component="notice"][data-tone="bad"] { border-left-color: var(--color-danger, #f87171); }
`;

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = String(value);
    else if (key === 'component') node.dataset.designComponent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof node[key] !== 'function' && !key.startsWith('aria')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

class PluginManagerHome extends HTMLElement {
  constructor() {
    super();
    this.tab = 'installed';
    this._loading = false;
    this._audit = null;
    this._installedText = '';
    this._filter = '';
    this._selectedInfo = null;
    this._searchQuery = '';
    this._searchResult = null;
    this._availableText = '';
    this._peersText = '';
    this._depAudit = null;
    this._notice = null;
    this._error = null;
  }

  set host(value) {
    this._host = value;
    this.load();
  }

  get host() {
    return this._host;
  }

  connectedCallback() {
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    this.paint();
  }

  async call(cmd, args = []) {
    if (!this._host?.run) throw new Error('Host command bridge unavailable');
    const raw = await this._host.run(cmd, args);
    const out = raw?.output ?? raw;
    if (typeof out === 'string') {
      try { return JSON.parse(out); } catch { return out; }
    }
    return out;
  }

  async load() {
    if (!this._host?.run || this._loading) return;
    this._loading = true;
    this._error = null;
    this.paint();
    try {
      const [audit, listOut] = await Promise.allSettled([
        this.call('audit-skills', ['--json']),
        this.call('list', []),
      ]);
      if (audit.status === 'fulfilled' && audit.value && typeof audit.value === 'object') this._audit = audit.value;
      if (listOut.status === 'fulfilled') {
        this._installedText = typeof listOut.value === 'string' ? listOut.value : JSON.stringify(listOut.value, null, 2);
      }
      if (audit.status === 'rejected') this._error = audit.reason?.message || String(audit.reason);
    } finally {
      this._loading = false;
      this.paint();
    }
  }

  async runAction(label, cmd, args = [], reloadAfter = false) {
    if (this._loading) return;
    this._loading = true;
    this._error = null;
    this._notice = null;
    this.paint();
    try {
      const res = await this.call(cmd, args);
      this._notice = typeof res === 'string' ? `${label}: ${res.slice(0, 220)}` : `${label} completed.`;
      if (reloadAfter) {
        this._loading = false;
        await this.load();
        return;
      }
      return res;
    } catch (err) {
      this._error = `${label} failed: ${err?.message || String(err)}`;
    } finally {
      this._loading = false;
      this.paint();
    }
  }

  async inspectPlugin(id) {
    const res = await this.runAction(`Inspect ${id}`, 'info', [id]);
    if (res !== undefined) {
      this._selectedInfo = { id, text: typeof res === 'string' ? res : JSON.stringify(res, null, 2) };
      this.paint();
    }
  }

  async searchCatalog() {
    if (!this._searchQuery.trim()) return;
    const res = await this.runAction('Search', 'search', [this._searchQuery.trim(), '--json']);
    if (res !== undefined) {
      this._searchResult = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
      this.paint();
    }
  }

  async loadDiscover() {
    if (this._loading) return;
    this._loading = true;
    this._error = null;
    this.paint();
    try {
      const [avail, peers] = await Promise.allSettled([this.call('available', []), this.call('peers', [])]);
      this._availableText = avail.status === 'fulfilled'
        ? (typeof avail.value === 'string' ? avail.value : JSON.stringify(avail.value, null, 2))
        : `Unavailable: ${avail.reason?.message || avail.reason}`;
      this._peersText = peers.status === 'fulfilled'
        ? (typeof peers.value === 'string' ? peers.value : JSON.stringify(peers.value, null, 2))
        : `Unavailable: ${peers.reason?.message || peers.reason}`;
    } finally {
      this._loading = false;
      this.paint();
    }
  }

  async runDependencyAudit() {
    const res = await this.runAction('Dependency audit', 'dependency-audit', ['--json']);
    if (res !== undefined) {
      this._depAudit = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
      this.paint();
    }
  }

  installedPlugins() {
    const rows = Array.isArray(this._audit?.plugins) ? this._audit.plugins : [];
    const q = this._filter.trim().toLowerCase();
    return q ? rows.filter((p) => String(p.id || p.name || '').toLowerCase().includes(q)) : rows;
  }

  paint() {
    if (!this.shadowRoot) return;
    const audit = this._audit;
    const ok = audit && audit.compliant === audit.total;
    const pillState = this._error ? 'bad' : !audit ? 'warn' : ok ? 'ok' : 'warn';
    const pillText = !audit ? 'Loading' : `${audit.compliant}/${audit.total} SKILL.md compliant`;

    const header = el('header', {}, [
      el('div', {}, [
        el('h1', { text: 'Plugin Manager' }),
        el('p', { class: 'muted', text: 'Installed plugins, discovery, peer sharing, and dependency audits.' }),
      ]),
      el('div', { class: 'row', style: 'margin:0' }, [
        el('span', { component: 'status-pill', 'data-state': pillState, text: pillText }),
        el('button', { component: 'action-button', disabled: this._loading, text: this._loading ? 'Working…' : 'Refresh inventory', onclick: () => this.runAction('Refresh', 'refresh', ['--json'], true) }),
      ]),
    ]);

    const tabs = el('div', { class: 'tabs', role: 'tablist' }, [
      el('button', { class: 'tab', role: 'tab', 'aria-selected': String(this.tab === 'installed'), text: `Installed (${audit?.total ?? '—'})`, onclick: () => { this.tab = 'installed'; this.paint(); } }),
      el('button', { class: 'tab', role: 'tab', 'aria-selected': String(this.tab === 'discover'), text: 'Discover & Peers', onclick: () => { this.tab = 'discover'; this.paint(); if (!this._availableText) this.loadDiscover(); } }),
      el('button', { class: 'tab', role: 'tab', 'aria-selected': String(this.tab === 'audits'), text: 'Audits & Dependencies', onclick: () => { this.tab = 'audits'; this.paint(); } }),
    ]);

    let body;
    if (this.tab === 'installed') {
      const plugins = this.installedPlugins();
      body = el('section', { class: 'panel' }, [
        el('h2', { text: 'Installed Plugins' }),
        el('div', { class: 'row' }, [
          el('input', { type: 'search', value: this._filter, placeholder: 'Filter installed plugins…', oninput: (e) => { this._filter = e.target.value; this.paint(); } }),
          el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'Update all', onclick: () => this.runAction('Update', 'update', ['--json'], true) }),
        ]),
        plugins.length
          ? el('div', {}, plugins.map((p) => {
              const id = p.id || p.plugin || p.name;
              const compliant = p.compliant !== false && !p.missing;
              return el('div', { component: 'plugin-row' }, [
                el('div', {}, [
                  el('strong', { class: 'mono', text: id }),
                  el('span', { class: 'muted', text: p.version ? ` v${p.version}` : '' }),
                ]),
                el('div', { class: 'row', style: 'margin:0' }, [
                  el('span', { component: 'status-pill', 'data-state': compliant ? 'ok' : 'warn', text: compliant ? 'SKILL ok' : 'SKILL missing' }),
                  el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'Inspect', onclick: () => this.inspectPlugin(id) }),
                  el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'On', onclick: () => this.runAction(`Enable ${id}`, 'on', [id]) }),
                  el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'Off', onclick: () => this.runAction(`Disable ${id}`, 'off', [id]) }),
                ]),
              ]);
            }))
          : (this._installedText
              ? el('pre', { component: 'detail-box', text: this._installedText })
              : el('p', { class: 'muted', text: this._loading ? 'Loading installed plugins…' : 'No plugins matched.' })),
        this._selectedInfo
          ? el('div', { style: 'margin-top:14px' }, [
              el('h2', { text: `Plugin Info · ${this._selectedInfo.id}` }),
              el('pre', { component: 'detail-box', text: this._selectedInfo.text }),
            ])
          : null,
      ]);
    } else if (this.tab === 'discover') {
      body = el('div', {}, [
        el('section', { class: 'panel' }, [
          el('h2', { text: 'Search Bundled & Peer Plugins' }),
          el('div', { class: 'row' }, [
            el('input', { type: 'search', value: this._searchQuery, placeholder: 'Search plugins by capability or name…', oninput: (e) => { this._searchQuery = e.target.value; } }),
            el('button', { component: 'action-button', disabled: this._loading, text: 'Search', onclick: () => this.searchCatalog() }),
            el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'Reload lists', onclick: () => this.loadDiscover() }),
          ]),
          this._searchResult ? el('pre', { component: 'detail-box', text: this._searchResult }) : null,
        ]),
        el('section', { class: 'panel' }, [
          el('h2', { text: 'Bundled Available' }),
          el('pre', { component: 'detail-box', text: this._availableText || 'Click Reload lists to read available plugins.' }),
        ]),
        el('section', { class: 'panel' }, [
          el('h2', { text: 'Mesh Peers' }),
          el('pre', { component: 'detail-box', text: this._peersText || 'Click Reload lists to read peer plugins.' }),
        ]),
      ]);
    } else {
      body = el('section', { class: 'panel' }, [
        el('h2', { text: 'Skill Coverage & Dependency Audits' }),
        el('div', { class: 'row' }, [
          el('button', { component: 'action-button', disabled: this._loading, text: 'Run Skill Audit', onclick: () => this.load() }),
          el('button', { component: 'action-button', 'data-variant': 'quiet', disabled: this._loading, text: 'Run Dependency Audit', onclick: () => this.runDependencyAudit() }),
        ]),
        audit ? el('pre', { component: 'detail-box', text: JSON.stringify(audit, null, 2) }) : null,
        this._depAudit ? el('pre', { component: 'detail-box', text: this._depAudit }) : null,
      ]);
    }

    this.shadowRoot.replaceChildren(
      el('style', { text: STYLE }),
      header,
      this._error ? el('div', { component: 'notice', 'data-tone': 'bad', role: 'alert', text: this._error }) : null,
      this._notice ? el('div', { component: 'notice', role: 'status', text: this._notice }) : null,
      tabs,
      body,
    );
  }
}

if (!customElements.get('tr-plugin-manager-home')) {
  customElements.define('tr-plugin-manager-home', PluginManagerHome);
}
export default PluginManagerHome;
