const views = { query: 'Search', categories: 'Categories', deep: 'Research', health: 'Health', engines: 'Engines', stats: 'Engine statistics', config: 'Settings' };

function sourceAddress(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      return (url.origin + url.pathname).slice(0, 240);
    }
  } catch { /* Invalid external URL. */ }
  return '';
}

class CreativeSearchHome extends HTMLElement {
  connectedCallback() {
    if (this.shadowRoot) return;
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host{display:block;background:var(--color-background,#f5eee8);color:var(--color-text,#382431);font:var(--typography-body-font-size,15px)/1.55 var(--typography-body-font-family,system-ui,sans-serif)}
        main{padding:clamp(16px,5vw,42px)}p,h2,h3{margin:.3em 0}h2{font:700 clamp(2.3rem,8vw,4.5rem)/1.02 var(--typography-title-font-family,Georgia,serif)}
        .label{font:650 .76rem var(--typography-label-font-family,ui-monospace,monospace);letter-spacing:.06em;text-transform:uppercase;color:var(--color-accent,#a04c32)}
        .query{display:grid;grid-template-columns:minmax(0,3fr) minmax(9rem,1fr);gap:var(--spacing-md,16px);margin-top:var(--spacing-lg,24px)}
        label{display:grid;gap:.2em;font-weight:650}input,select,button,summary{font:inherit;min-height:var(--spacing-touch,44px)}
        input,select,button{box-sizing:border-box;padding:.3em .65em;background:var(--color-surface,#fffbf7);color:inherit;border:1px solid var(--color-border,#cbb8bd);border-radius:var(--radius-sm,4px)}
        button,summary{cursor:pointer}.actions{display:flex;flex-wrap:wrap;gap:var(--spacing-sm,8px);margin:.8em 0}
        .primary{background:var(--color-primary,#773b54);color:var(--color-on-primary,#fff)}button:disabled{opacity:.6;cursor:wait}
        button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--color-primary,#773b54);outline-offset:3px}
        ol{padding-inline-start:1.5em}.source{border-block-start:1px solid var(--color-border,#cbb8bd);padding:.55em 0;overflow-wrap:anywhere}
        .source strong{font-size:1.1rem}.source p,.muted{color:var(--color-muted,#65515d)}.address{font: .82rem var(--typography-label-font-family,ui-monospace,monospace)}
        details{background:var(--color-surface,#fffbf7);padding:.3em var(--spacing-md,16px);border:1px solid var(--color-border,#cbb8bd);border-radius:var(--radius-md,8px)}
        summary{line-height:var(--spacing-touch,44px);font-weight:700}footer{margin-top:var(--spacing-md,16px)}
        @media(max-width:570px){.query{grid-template-columns:minmax(0,1fr)}}
      </style>
      <main>
        <header><p class="label">Creative Search</p><h2>Source Desk</h2><p class="muted">Find sources, refine the search scope and read where the results came from.</p></header>
        <div class="query">
          <label>Query<input id="query" maxlength="500" required></label>
          <label>Category<select id="category"><option value="">Instance defaults</option></select></label>
        </div>
        <div class="actions">
          <button type="button" class="primary" id="search">Search</button>
          <button type="button" id="deep">Run deeper research</button>
          <button type="button" id="load-categories">Load categories</button>
        </div>
        <section aria-labelledby="sources-title">
          <h3 id="sources-title">Sources</h3>
          <p id="search-status" role="status">Enter a query to start.</p>
          <ol id="sources" aria-label="Ranked sources"></ol>
        </section>
        <details>
          <summary>Instance evidence</summary>
          <div class="actions">
            <button type="button" data-check="health">Check connection</button>
            <button type="button" data-check="engines">Observed engines</button>
            <button type="button" data-check="stats">Engine statistics</button>
            <button type="button" data-check="config">Read settings</button>
          </div>
          <p id="diagnostic-status" role="status">Choose a check.</p>
          <ul id="diagnostics" aria-label="Evidence details"></ul>
        </details>
        <footer class="muted">Save selected findings through <code>total-recall csearch remember</code> in the terminal.</footer>
      </main>`;
    const root = this.shadowRoot;
    root.getElementById('search').addEventListener('click', () => this.search());
    root.getElementById('deep').addEventListener('click', () => this.search(true));
    root.getElementById('load-categories').addEventListener('click', () => this.request('categories', ['list'], 'categories'));
    root.getElementById('query').addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void this.search(); }
    });
    for (const button of root.querySelectorAll('[data-check]')) {
      const command = button.dataset.check;
      button.addEventListener('click', () => this.request(command, command === 'config' ? ['show'] : [], 'diagnostic'));
    }
  }

  search(deep = false) {
    const root = this.shadowRoot;
    const query = root.getElementById('query').value.trim();
    const category = root.getElementById('category').value;
    if (!query) {
      root.getElementById('search-status').textContent = 'Enter a query to start.';
      return;
    }
    if (deep) return this.request('deep', ['--', query], 'sources');
    return this.request(category ? 'categories' : 'query', category ? ['--', category, query] : ['--', query], 'sources');
  }

  async request(command, args, area) {
    if (this.pending) return;
    this.pending = true;
    const root = this.shadowRoot;
    const buttons = root.querySelectorAll('button');
    const status = root.getElementById(area === 'diagnostic' ? 'diagnostic-status' : 'search-status');
    if (area === 'sources') root.getElementById('sources').replaceChildren();
    if (area === 'diagnostic') root.getElementById('diagnostics').replaceChildren();
    for (const button of buttons) button.disabled = true;
    status.textContent = 'Running ' + views[command].toLowerCase() + '…';
    try {
      const options = args[0] === '--' ? ['--json', ...args] : [...args, '--json'];
      const response = await this.host.run(command, options);
      const data = typeof response === 'string' ? JSON.parse(response) : response;
      if (!data || data.ok === false) throw new Error('Unavailable evidence');
      if (area === 'categories') status.textContent = this.showCategories(data.categories);
      else if (area === 'sources') status.textContent = this.showSources(data);
      else status.textContent = this.showDiagnostics(command, data);
    } catch {
      status.textContent = views[command] + ' unavailable. Check the configured search instance.';
    } finally {
      this.pending = false;
      for (const button of buttons) button.disabled = false;
    }
  }

  showCategories(categories) {
    if (!Array.isArray(categories)) throw new Error('Missing categories');
    const select = this.shadowRoot.getElementById('category');
    const options = [...new Set(categories.filter(value => typeof value === 'string' && value.trim() && value.length <= 100))].slice(0, 40);
    select.replaceChildren(new Option('Instance defaults', ''), ...options.map(value => new Option(value, value)));
    return options.length ? options.length + ' configured categories loaded.' : 'The instance reported no categories.';
  }

  showSources(data) {
    if (!Array.isArray(data.results)) throw new Error('Missing sources');
    const items = data.results.slice(0, 12).map(row => {
      const li = document.createElement('li');
      li.className = 'source';
      const title = document.createElement('strong');
      title.textContent = typeof row.title === 'string' ? row.title.slice(0, 240) : 'Untitled source';
      const address = document.createElement('p');
      address.className = 'address';
      address.textContent = sourceAddress(row.url);
      const excerpt = document.createElement('p');
      excerpt.textContent = typeof row.content === 'string' ? row.content.slice(0, 320) : '';
      li.append(title);
      if (address.textContent) li.append(address);
      if (excerpt.textContent) li.append(excerpt);
      return li;
    });
    this.shadowRoot.getElementById('sources').replaceChildren(...items);
    if (!items.length) return 'No sources returned.';
    return 'Showing ' + items.length + ' of ' + data.results.length + ' sources.' +
      (data.status === 'degraded' ? ' Some engines reported failures.' : '');
  }

  showDiagnostics(command, data) {
    let values;
    let message;
    if (command === 'config') {
      const sources = { auth: 'Shared Auth', settings: 'Plugin settings', environment: 'Runtime environment' };
      values = [
        'Endpoint · ' + (data.endpointConfigured ? sources[data.endpointSource] || 'Configured' : 'Not configured'),
        'Language · ' + data.defaultLang,
        'Result limit · ' + data.maxResults,
        'Request timeout · ' + data.timeoutMs + ' ms',
      ];
      message = 'Current search settings.';
    } else if (command === 'stats') {
      values = data.probes.map(probe => probe.label + ' · ' + probe.status + ' · ' + probe.ms + ' ms');
      message = 'Engine probes · ' + data.status;
    } else {
      values = data.engines;
      message = command === 'health' ? 'Connection · ' + data.status + ' · ' + data.ms + ' ms' : data.count + ' engines observed · ' + data.status;
    }
    this.shadowRoot.getElementById('diagnostics').replaceChildren(...values.slice(0, 16).map(value => {
      const item = document.createElement('li');
      item.textContent = value;
      return item;
    }));
    return message;
  }
}

if (!customElements.get('tr-creative-search-home')) customElements.define('tr-creative-search-home', CreativeSearchHome);
