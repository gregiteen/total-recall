const channels = {
  os: 'Desktop',
  email: 'Email',
  sms: 'SMS',
  webhook: 'Webhook',
  telegram: 'Direct message',
  slack: 'Team chat',
  discord: 'Community chat',
  github: 'Issue tracker',
  webpush: 'Browser notifications',
};
const states = {
  accepted: 'Accepted',
  failed: 'Failed',
  pending: 'Pending',
  duplicate: 'Duplicate',
  suppressed: 'Suppressed',
  'dry-run': 'Dry run passed',
};
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const needsAttention = row => row.outcome === 'unknown' || row.status === 'failed' || row.status === 'pending';
const fromHost = response => typeof response === 'string' ? JSON.parse(response) : response;
const channelName = channel => Object.hasOwn(channels, channel) ? channels[channel] : 'Unknown route';
const stateName = state => Object.hasOwn(states, state) ? states[state] : 'Unavailable';
const incidentIdPattern = /^[a-f0-9]{64}$/;

function timestamp(value) {
  const date = new Date(value);
  const time = document.createElement('time');
  time.dateTime = date.toISOString();
  time.textContent = timeFormat.format(date);
  return time;
}

export class OperatorAlertsHome extends HTMLElement {
  filter = 'all';
  loading = false;
  incidentState = 'unreviewed';
  incidentCursors = { unreviewed: null, archived: null };
  incidentHistory = { unreviewed: [null], archived: [null] };
  incidentPages = { unreviewed: null, archived: null };
  selectedIncident = null;

  connectedCallback() {
    if (!this.shadowRoot) {
      this.attachShadow({ mode: 'open' }).innerHTML = `
        <style>
          :host {
            display: block;
            container-type: inline-size;
            background: var(--color-background, #1c1714);
            color: var(--color-text, #fff5e8);
            font: var(--typography-body-font-size, 15px)/1.5 var(--typography-body-font-family, system-ui, sans-serif);
          }
          *, *::before, *::after { box-sizing: border-box; }
          main { max-width: 78rem; margin-inline: auto; padding: clamp(12px, 3cqi, 36px); overflow-wrap: anywhere; }
          header {
            display: flex;
            align-items: end;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 12px 24px;
            border-block-start: 4px solid var(--color-primary, #ffb069);
            border-block-end: 1px solid var(--color-border, #6d5546);
            padding-block: 18px 16px;
          }
          h2 { margin: .15em 0; font: 700 clamp(2rem, 6cqi, 3.6rem)/1.03 var(--typography-title-font-family, Georgia, serif); }
          h3 { margin: 0; font-size: 1.25rem; }
          p { margin: .35em 0; color: var(--color-muted, #dac0aa); }
          .marker, time {
            font: .82rem var(--typography-label-font-family, ui-monospace, monospace);
            color: var(--color-muted, #dac0aa);
          }
          .marker { color: var(--color-primary, #ffb069); font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
          #status { margin-block: 12px 0; min-block-size: 1.5em; }
          .split {
            display: grid;
            align-items: start;
            gap: var(--spacing-lg, 24px);
            grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr);
            margin-block: var(--spacing-lg, 24px);
          }
          aside { background: var(--color-surface, #2a211c); padding: var(--spacing-md, 16px); border-radius: var(--radius-sm, 4px); }
          ul, ol { list-style: none; margin: 12px 0; padding: 0; }
          .receipts { display: grid; gap: var(--spacing-sm, 8px); }
          .receipts li {
            display: grid;
            grid-template-columns: minmax(0, 1fr) auto;
            align-items: center;
            gap: 8px 12px;
            padding: 12px;
            border-inline-start: 2px solid var(--color-border, #6d5546);
            border-radius: var(--radius-sm, 4px);
            background: var(--color-surface, #2a211c);
          }
          .receipt-heading, .filters, .routes { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
          .receipt-heading + time { display: block; margin-block-start: 5px; }
          .receipts .notice { border-inline-start-color: var(--color-notice, #ffcc9d); }
          .notice .state, .checks .notice { color: var(--color-notice, #ffcc9d); }
          .badge {
            border: 1px solid var(--color-border, #6d5546);
            border-radius: var(--radius-sm, 4px);
            padding: 2px 7px;
            color: var(--color-muted, #dac0aa);
            font-size: .875rem;
          }
          .checks li {
            display: flex;
            flex-wrap: wrap;
            justify-content: space-between;
            gap: 4px 8px;
            padding-block: 8px;
            border-block-start: 1px solid var(--color-border, #6d5546);
          }
          .filters { margin-block-start: 12px; }
          .incident-inbox { margin-block: var(--spacing-lg, 24px); padding: var(--spacing-md, 16px); background: var(--color-surface, #2a211c); border-radius: var(--radius-sm, 4px); }
          .incident-heading, .incident-pager { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
          .incident-heading { justify-content: space-between; }
          .incident-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--spacing-lg, 24px); }
          .incidents { display: grid; gap: var(--spacing-sm, 8px); }
          .incidents li { padding: 10px; border-inline-start: 2px solid var(--color-border, #6d5546); background: var(--color-background, #1c1714); }
          .incidents button { min-height: 44px; width: 100%; text-align: start; }
          .incident-meta { display: flex; gap: 8px; flex-wrap: wrap; color: var(--color-muted, #dac0aa); }
          .incident-detail { min-width: 0; padding: 12px; border: 1px solid var(--color-border, #6d5546); border-radius: var(--radius-sm, 4px); }
          .incident-detail h4 { margin: 0 0 8px; overflow-wrap: anywhere; }
          .incident-detail p { overflow-wrap: anywhere; }
          button, summary { font: inherit; min-height: var(--spacing-touch, 44px); cursor: pointer; }
          button {
            border: 1px solid var(--color-border, #6d5546);
            border-radius: var(--radius-sm, 4px);
            background: transparent;
            color: inherit;
            padding: .45em .8em;
          }
          .check { background: var(--color-primary, #ffb069); color: var(--color-on-primary, #2c1708); font-weight: 700; width: 100%; }
          .header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
          #route-shortcut { display: none; }
          .filters button[aria-pressed="true"] { border-color: var(--color-primary, #ffb069); color: var(--color-primary, #ffb069); }
          button:disabled { opacity: .6; cursor: wait; }
          button:focus-visible, summary:focus-visible, .reviewed:focus-visible {
            outline: 2px solid var(--color-primary, #ffb069);
            outline-offset: 3px;
          }
          details { border-block-start: 1px solid var(--color-border, #6d5546); }
          summary { display: list-item; line-height: var(--spacing-touch, 44px); }
          @container (max-width: 650px) {
            .split { grid-template-columns: minmax(0, 1fr); }
            .incident-layout { grid-template-columns: minmax(0, 1fr); }
            #route-shortcut { display: inline-block; }
          }
          @container (max-width: 360px) {
            .receipts li { grid-template-columns: minmax(0, 1fr); }
            .receipts button { justify-self: start; }
          }
        </style>
        <main>
          <header>
            <div>
              <p class="marker">Operator Alerts</p>
              <h2>Dispatch Watch</h2>
            </div>
            <div class="header-actions">
              <button type="button" id="refresh">Refresh receipts</button>
              <button type="button" id="route-shortcut">Check routes</button>
            </div>
          </header>
          <p id="status" role="status">Reading alert status…</p>
          <section class="incident-inbox" aria-labelledby="incident-title">
            <div class="incident-heading">
              <div><h3 id="incident-title">Incident inbox</h3><p>Review incidents independently from delivery receipts.</p></div>
              <div class="filters" role="group" aria-label="Incident review state">
                <button type="button" id="unreviewed-incidents" aria-pressed="true">Unreviewed</button>
                <button type="button" id="archived-incidents" aria-pressed="false">Archived</button>
              </div>
            </div>
            <p id="incident-status" role="status">Reading incidents…</p>
            <div class="incident-layout">
              <div>
                <ol class="incidents" id="incidents" aria-label="Incidents"></ol>
                <nav class="incident-pager" aria-label="Incident pages">
                  <button type="button" id="incident-previous" disabled>Previous</button>
                  <button type="button" id="incident-next" disabled>Next</button>
                </nav>
              </div>
              <section class="incident-detail" aria-labelledby="incident-detail-title" aria-live="polite">
                <h4 id="incident-detail-title">Incident details</h4>
                <div id="incident-detail"><p>Select an incident to see its safe details.</p></div>
              </section>
            </div>
          </section>
          <div class="split">
            <section aria-labelledby="ledger-title">
              <h3 id="ledger-title">Recent receipts</h3>
              <p>Accepted means the channel accepted the submission. Recipient delivery is separate.</p>
              <div class="filters" role="group" aria-label="Filter alert receipts">
                <button type="button" id="all-receipts" aria-pressed="true">All receipts</button>
                <button type="button" id="needs-attention" aria-pressed="false">Needs attention</button>
              </div>
              <ol class="receipts" id="receipts" aria-label="Recent recorded receipts"></ol>
              <p id="ack-status" role="status" hidden></p>
            </section>
            <aside aria-labelledby="routes-title" tabindex="-1">
              <h3 id="routes-title">Configured routes</h3>
              <ul class="routes" id="routes" aria-label="Configured routes"></ul>
              <button class="check" type="button" id="check">Run dry check</button>
              <p id="check-status" role="status">A dry check reviews local settings without sending a notification.</p>
              <ul class="checks" id="checks" aria-label="Dry-run results" hidden></ul>
            </aside>
          </div>
          <details>
            <summary>Terminal operations</summary>
            <p>Use <code>total-recall alerts config</code> for routing settings and <code>total-recall alerts log</code> for private receipts.</p>
          </details>
        </main>`;
      this.element('refresh').addEventListener('click', () => this.refresh());
      this.element('check').addEventListener('click', () => this.refresh(true));
      this.element('route-shortcut').addEventListener('click', () => this.element('check').closest('aside').focus());
      this.element('all-receipts').addEventListener('click', () => this.selectFilter('all'));
      this.element('needs-attention').addEventListener('click', () => this.selectFilter('attention'));
      this.element('unreviewed-incidents').addEventListener('click', () => this.selectIncidentState('unreviewed'));
      this.element('archived-incidents').addEventListener('click', () => this.selectIncidentState('archived'));
      this.element('incident-previous').addEventListener('click', () => this.pageIncidents(-1));
      this.element('incident-next').addEventListener('click', () => this.pageIncidents(1));
    }
    void this.initialize();
    this.timer = setInterval(() => {
      if (!this.ownerDocument.hidden && !this.shadowRoot.activeElement) void this.refresh(false, true);
    }, 60_000);
  }

  disconnectedCallback() {
    clearInterval(this.timer);
  }

  element(id) {
    return this.shadowRoot.getElementById(id);
  }

  async initialize() {
    const id = this.incidentId;
    if (typeof id === 'string') {
      const detail = this.element('incident-detail').closest('.incident-detail');
      detail.parentElement.prepend(detail);
      await this.openIncident(id, true);
    }
    await this.refresh();
  }

  setBusy(loading) {
    this.loading = loading;
    this.element('refresh').disabled = loading;
    this.element('check').disabled = loading;
    for (const button of this.element('receipts').querySelectorAll('button')) button.disabled = loading;
    for (const button of this.element('incidents').querySelectorAll('button')) button.disabled = loading;
    this.element('unreviewed-incidents').disabled = loading;
    this.element('archived-incidents').disabled = loading;
    this.element('incident-previous').disabled = loading || this.incidentHistory[this.incidentState].length < 2;
    this.element('incident-next').disabled = loading || !this.incidentPages[this.incidentState]?.nextCursor;
    const review = this.element('incident-detail').querySelector('button');
    if (review) review.disabled = loading;
  }

  async refresh(check = false, automatic = false) {
    if (this.loading) return;
    this.setBusy(true);
    const status = this.element('status');
    const checkStatus = this.element('check-status');
    if (check) checkStatus.textContent = 'Checking local route settings…';
    else if (!automatic) status.textContent = 'Reading alert status…';

    try {
      const args = check ? ['--check', '--watch', '--json'] : ['--watch', '--json'];
      const data = fromHost(await this.host.run('status', args));
      if (data?.ok !== true || !Array.isArray(data.configuredChannels) || !Array.isArray(data.recentReceipts) ||
          (check && !Array.isArray(data.channelChecks))) throw new Error('Invalid alerts status');
      this.showStatus(data);
      status.replaceChildren('Receipts refreshed ', timestamp(Date.now()), '.');
      if (check) this.showChecks(data.channelChecks);
    } catch {
      if (check) {
        checkStatus.textContent = 'Could not complete the dry check.';
        this.element('checks').hidden = true;
      } else status.textContent = this.snapshot ? 'Could not refresh. Showing the previous snapshot.' : 'Could not read alert status.';
    } finally {
      await this.loadIncidentPage(this.incidentState, this.incidentCursors[this.incidentState], true);
      this.setBusy(false);
    }
  }

  async loadIncidentPage(state, cursor = null, quiet = false) {
    const status = this.element('incident-status');
    if (!quiet) status.textContent = 'Reading incidents…';
    try {
      const args = ['--state', state, '--limit', '20', '--json'];
      if (cursor) args.push('--cursor', cursor);
      const data = fromHost(await this.host.run('incidents', args));
      if (data?.ok !== true || data.state !== state || !Array.isArray(data.incidents) ||
          !(data.nextCursor === null || typeof data.nextCursor === 'string')) throw new Error('Invalid incident list');
      this.incidentCursors[state] = cursor;
      this.incidentPages[state] = data;
      this.showIncidents(data, state);
      if (data.incidents.length) status.replaceChildren('Incidents refreshed ', timestamp(Date.now()), '.');
      else status.textContent = state === 'unreviewed' ? 'No unreviewed incidents.' : 'No archived incidents.';
      return true;
    } catch {
      if (!quiet || !this.incidentPages[state]) status.textContent = this.incidentPages[state]
        ? 'Could not refresh incidents. Showing the previous page.' : 'Could not read incidents.';
      if (this.incidentPages[state]) this.showIncidents(this.incidentPages[state], state);
      return false;
    }
  }

  showIncidents(data, state) {
    if (state !== this.incidentState) return;
    const list = this.element('incidents');
    const focused = this.shadowRoot.activeElement?.dataset.incident;
    const items = data.incidents.map(row => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.incident = row.id;
      button.textContent = row.title;
      button.disabled = this.loading;
      button.addEventListener('click', () => this.openIncident(row.id));
      const meta = document.createElement('div');
      meta.className = 'incident-meta';
      meta.append(timestamp(row.createdAt));
      const source = document.createElement('span');
      source.textContent = row.source || 'Operator alert';
      meta.append(source);
      item.append(button, meta);
      return item;
    });
    if (!items.length) {
      const empty = document.createElement('li');
      empty.textContent = state === 'unreviewed' ? 'No unreviewed incidents' : 'No archived incidents';
      items.push(empty);
    }
    list.replaceChildren(...items);
    this.element('unreviewed-incidents').setAttribute('aria-pressed', String(state === 'unreviewed'));
    this.element('archived-incidents').setAttribute('aria-pressed', String(state === 'archived'));
    this.element('incident-previous').disabled = this.incidentHistory[state].length < 2 || this.loading;
    this.element('incident-next').disabled = !data.nextCursor || this.loading;
    if (focused) {
      const successor = Array.from(list.querySelectorAll('[data-incident]')).find(element => element.dataset.incident === focused);
      (successor || this.element('incident-next')).focus();
    }
  }

  async selectIncidentState(state) {
    if (this.loading || !['unreviewed', 'archived'].includes(state)) return;
    this.incidentState = state;
    this.element('unreviewed-incidents').setAttribute('aria-pressed', String(state === 'unreviewed'));
    this.element('archived-incidents').setAttribute('aria-pressed', String(state === 'archived'));
    this.setBusy(true);
    try { await this.loadIncidentPage(state, this.incidentCursors[state]); }
    finally { this.setBusy(false); }
  }

  async pageIncidents(direction) {
    if (this.loading) return;
    const state = this.incidentState;
    let cursor = this.incidentCursors[state];
    let nextHistory = this.incidentHistory[state].slice();
    if (direction > 0) {
      const next = this.incidentPages[state]?.nextCursor;
      if (!next) return;
      nextHistory.push(next);
      cursor = next;
    } else {
      if (nextHistory.length < 2) return;
      nextHistory.pop();
      cursor = nextHistory.at(-1);
    }
    this.setBusy(true);
    try {
      if (await this.loadIncidentPage(state, cursor)) this.incidentHistory[state] = nextHistory;
    }
    finally { this.setBusy(false); }
  }

  async openIncident(id, fromLink = false) {
    if (this.loading) return;
    const detail = this.element('incident-detail');
    this.selectedIncident = null;
    if (!incidentIdPattern.test(id)) {
      detail.textContent = 'This incident is unavailable.';
      return;
    }
    this.setBusy(true);
    detail.replaceChildren(document.createTextNode('Reading incident details…'));
    try {
      const data = fromHost(await this.host.run('incident', ['--id', id, '--json']));
      const row = data?.incident;
      if (data?.ok !== true || row?.id !== id || typeof row.title !== 'string' ||
          typeof row.createdAt !== 'string' || Object.hasOwn(row, 'message')) throw new Error('Invalid incident details');
      this.selectedIncident = row;
      if (fromLink) {
        this.incidentState = row.reviewedAt ? 'archived' : 'unreviewed';
        this.element('archived-incidents').setAttribute('aria-pressed', String(this.incidentState === 'archived'));
        this.element('unreviewed-incidents').setAttribute('aria-pressed', String(this.incidentState === 'unreviewed'));
      }
      this.showIncidentDetail();
    } catch {
      detail.textContent = 'This incident is unavailable.';
    } finally {
      this.setBusy(false);
    }
  }

  showIncidentDetail() {
    const row = this.selectedIncident;
    const detail = this.element('incident-detail');
    if (!row) { detail.replaceChildren(document.createTextNode('Select an incident to see its safe details.')); return; }
    const title = document.createElement('p');
    title.textContent = row.title;
    const meta = document.createElement('p');
    meta.textContent = [row.source || 'Operator alert', row.severity, timeFormat.format(new Date(row.createdAt))].join(' · ');
    const children = [title, meta];
    if (row.sourceUrl) {
      const link = document.createElement('a');
      link.href = row.sourceUrl;
      link.rel = 'noreferrer noopener';
      link.textContent = 'Open incident source';
      children.push(link);
    }
    if (row.reviewedAt) {
      const reviewed = document.createElement('p');
      reviewed.textContent = `Reviewed ${timeFormat.format(new Date(row.reviewedAt))}`;
      children.push(reviewed);
    } else {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Mark reviewed';
      button.addEventListener('click', () => this.reviewSelectedIncident());
      children.push(button);
    }
    detail.replaceChildren(...children);
  }

  async reviewSelectedIncident() {
    const row = this.selectedIncident;
    if (this.loading || !row || row.reviewedAt) return;
    this.setBusy(true);
    try {
      const data = fromHost(await this.host.run('review-incident', ['--id', row.id, '--json']));
      if (data?.ok !== true || data.incident?.id !== row.id || !Number.isFinite(Date.parse(data.incident.reviewedAt))) {
        throw new Error('Invalid incident review');
      }
      this.selectedIncident = data.incident;
      this.showIncidentDetail();
      await this.loadIncidentPage('unreviewed', this.incidentCursors.unreviewed, true);
      await this.loadIncidentPage('archived', this.incidentCursors.archived, true);
      this.element('incident-status').textContent = 'Incident marked reviewed.';
    } catch {
      this.element('incident-status').textContent = 'Could not mark the incident reviewed.';
    } finally {
      this.setBusy(false);
    }
  }

  showStatus(data) {
    if (JSON.stringify(data.configuredChannels) !== JSON.stringify(this.snapshot?.configuredChannels)) {
      const routes = data.configuredChannels.map(channel => {
        const item = document.createElement('li');
        item.className = 'badge';
        item.textContent = channelName(channel);
        return item;
      });
      if (!routes.length) {
        const item = document.createElement('li');
        item.textContent = 'No configured routes';
        routes.push(item);
      }
      this.element('routes').replaceChildren(...routes);
      this.element('checks').hidden = true;
      this.element('check-status').textContent = 'A dry check reviews local settings without sending a notification.';
    }
    const receiptsChanged = JSON.stringify(data.recentReceipts) !== JSON.stringify(this.snapshot?.recentReceipts);
    this.snapshot = data;
    if (receiptsChanged) this.showReceipts();
  }

  showChecks(checks) {
    const list = this.element('checks');
    list.replaceChildren(...checks.map(row => {
      const item = document.createElement('li');
      const channel = document.createElement('strong');
      channel.textContent = channelName(row.channel);
      const result = document.createElement('span');
      result.textContent = stateName(row.status);
      if (row.status !== 'dry-run') item.className = 'notice';
      item.append(channel, result);
      return item;
    }));
    list.hidden = !checks.length;
    this.element('check-status').replaceChildren(...(checks.length
      ? ['Checked ', timestamp(Date.now()), '.']
      : ['No configured routes to check.']));
  }

  selectFilter(filter) {
    this.filter = filter;
    this.element('all-receipts').setAttribute('aria-pressed', String(filter === 'all'));
    this.element('needs-attention').setAttribute('aria-pressed', String(filter === 'attention'));
    if (this.snapshot) this.showReceipts();
  }

  showReceipts() {
    const list = this.element('receipts');
    const focused = this.shadowRoot.activeElement?.dataset.receipt;
    const rows = this.snapshot.recentReceipts;
    const attention = rows.filter(row => needsAttention(row) && !row.acknowledgedAt);
    this.element('needs-attention').textContent = `Needs attention (${attention.length})`;
    const items = (this.filter === 'all' ? rows : attention).map(row => this.receiptItem(row));
    if (!items.length) {
      const empty = document.createElement('li');
      empty.textContent = this.filter === 'all' ? 'No recorded delivery receipts' : 'No recent receipts need attention';
      items.push(empty);
    }
    list.replaceChildren(...items);
    if (focused) {
      const successor = Array.from(list.querySelectorAll('[data-receipt]')).find(element => element.dataset.receipt === focused);
      (successor || this.element(this.filter === 'attention' ? 'needs-attention' : 'all-receipts')).focus();
    }
  }

  receiptItem(row) {
    const item = document.createElement('li');
    if (needsAttention(row) && !row.acknowledgedAt) item.className = 'notice';
    const evidence = document.createElement('div');
    const heading = document.createElement('div');
    heading.className = 'receipt-heading';
    const channel = document.createElement('strong');
    channel.textContent = channelName(row.channel);
    const outcome = document.createElement('span');
    outcome.className = 'badge state';
    outcome.textContent = row.outcome === 'unknown' ? 'Outcome unknown' : stateName(row.status);
    heading.append(channel, outcome);
    evidence.append(heading);
    if (row.at && Number.isFinite(Date.parse(row.at))) evidence.append(timestamp(row.at));
    item.append(evidence);
    if (row.acknowledgedAt) {
      const reviewed = document.createElement('span');
      reviewed.className = 'badge reviewed';
      reviewed.tabIndex = -1;
      reviewed.dataset.receipt = row.receipt;
      reviewed.textContent = 'Acknowledged';
      reviewed.title = `Acknowledged ${timeFormat.format(new Date(row.acknowledgedAt))}`;
      item.append(reviewed);
    } else if (row.receipt) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Acknowledge';
      button.dataset.receipt = row.receipt;
      button.disabled = this.loading;
      button.addEventListener('click', () => this.acknowledge(row));
      item.append(button);
    }
    return item;
  }

  async acknowledge(row) {
    if (this.loading) return;
    const restoreFocus = this.shadowRoot.activeElement?.dataset.receipt === row.receipt;
    this.setBusy(true);
    const status = this.element('ack-status');
    status.hidden = false;
    status.textContent = 'Recording acknowledgement…';
    try {
      const result = fromHost(await this.host.run('acknowledge', ['--receipt', row.receipt, '--json']));
      if (result?.ok !== true || result.receipt !== row.receipt || !Number.isFinite(Date.parse(result.acknowledgedAt))) {
        throw new Error('Invalid acknowledgement');
      }
      row.acknowledgedAt = result.acknowledgedAt;
      this.showReceipts();
      status.textContent = 'Receipt acknowledged.';
    } catch (error) {
      status.textContent = /insufficient token scope/i.test(error?.message)
        ? 'This device needs write access to acknowledge receipts.'
        : 'Could not acknowledge this receipt.';
    } finally {
      this.setBusy(false);
      if (restoreFocus && !this.shadowRoot.activeElement) {
        const successor = Array.from(this.element('receipts').querySelectorAll('[data-receipt]'))
          .find(element => element.dataset.receipt === row.receipt);
        (successor || this.element('needs-attention')).focus();
      }
    }
  }
}

if (!customElements.get('tr-operator-alerts-home')) {
  customElements.define('tr-operator-alerts-home', OperatorAlertsHome);
}
