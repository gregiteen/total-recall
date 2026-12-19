const counts = Object.freeze({ ready: 'Ready', running: 'Running', blocked: 'Blocked', complete: 'Complete' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function pill(text, tone = 'neutral') {
  return element('span', text, `pill pill-${tone}`);
}

function shortDate(iso) {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const diffMin = Math.round((Date.now() - parsed) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  return new Date(parsed).toLocaleDateString();
}

function statusTone(status) {
  if (status === 'complete') return 'ok';
  if (status === 'archived') return 'neutral';
  if (status === 'running' || status === 'dispatching') return 'accent';
  if (status === 'ready') return 'info';
  if (status === 'lost' || status === 'failed') return 'danger';
  return 'warn';
}

function progressInfo(project) {
  const total = project.tasks?.total ?? 0;
  const done = project.tasks?.done ?? 0;
  const percent = Number.isFinite(project.tasks?.percent)
    ? project.tasks.percent
    : (total > 0 ? Math.round((done / total) * 100) : (project.status === 'complete' ? 100 : 0));
  const label = total > 0 ? `${done}/${total} tasks (${percent}%)` : (project.lane === 'completed' ? 'Completed (no checklist)' : 'No checklist tasks');
  return { total, done, percent, label };
}

class ProjectManagerHome extends HTMLElement {
  set host(value) {
    this.bridge = value;
    if (this.isConnected && this.bridge?.run) void this.refresh();
  }

  connectedCallback() {
    if (this.shadowRoot) return;
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{display:block;color:var(--color-text,#f1faf8);background:var(--color-background,#0f2226);font:15px/1.5 "IBM Plex Sans",system-ui,sans-serif}
      main{padding:clamp(16px,3vw,28px);margin:auto;max-width:1080px}
      h1,h2,h3,p{margin:0} h1{font-size:30px;line-height:1.15} h2{font-size:18px}
      header,.controls,.repo-head,.card-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px}
      .controls{margin:16px 0;justify-content:flex-start}
      label{display:flex;align-items:center;gap:8px}
      button,select{min-height:44px;color:inherit;background:var(--color-surface,#142d31);border:1px solid var(--color-border,#416568);border-radius:4px;padding:0 12px;font:inherit;cursor:pointer}
      button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--color-accent,#95d5cb);outline-offset:3px}
      .banner{margin-top:8px;padding:10px 12px;background:var(--color-surface,#142d31);border-left:3px solid var(--color-accent,#95d5cb);border-radius:4px;font-size:13px}
      .totals{display:grid;grid-template-columns:repeat(auto-fit,minmax(108px,1fr));gap:8px;margin:16px 0}
      .totals p{padding:10px 12px;background:var(--color-surface,#142d31);border-top:2px solid var(--color-border,#416568);border-radius:4px}
      .totals strong{display:block;font-size:22px;color:var(--color-accent,#95d5cb)}
      .muted{color:var(--color-muted,#b3ccc7)}
      .repo{padding:16px;margin-bottom:14px;background:var(--color-surface,#142d31);border:1px solid var(--color-border,#416568);border-radius:8px}
      .telemetry{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:8px 0 4px;font-size:12px}
      .commit-line{font-size:12px;margin:4px 0 8px;overflow-wrap:anywhere}
      details.worktrees{font-size:12px;margin:4px 0 8px}
      details.worktrees summary{cursor:pointer;color:var(--color-accent,#95d5cb)}
      details.worktrees ul{margin:4px 0 0 14px;padding:0;list-style:disc}
      .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:10px;margin-top:12px}
      .card{padding:12px;background:var(--color-background,#0f2226);border:1px solid var(--color-border,#416568);border-radius:6px;display:flex;flex-direction:column;gap:8px}
      .card-alert{border-color:#e57373}
      .card-title{font-weight:600;font-size:15px;overflow-wrap:anywhere}
      .pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:500;border:1px solid var(--color-border,#416568);background:#123338}
      .pill-ok{border-color:#4caf50;color:#b9f6ca;background:#10321f}
      .pill-accent{border-color:var(--color-accent,#95d5cb);color:var(--color-accent,#95d5cb)}
      .pill-info{border-color:#64b5f6;color:#bbdefb}
      .pill-warn{border-color:#ffb74d;color:#ffe0b2;background:#332510}
      .pill-danger{border-color:#e57373;color:#ffcdd2;background:#3b1518}
      .progress-wrap{display:flex;flex-direction:column;gap:4px}
      .progress-meta{display:flex;justify-content:space-between;font-size:12px;color:var(--color-muted,#b3ccc7)}
      .progress-track{height:8px;width:100%;background:#183a40;border-radius:999px;overflow:hidden;border:1px solid var(--color-border,#416568)}
      .progress-fill{height:100%;background:var(--color-accent,#95d5cb)}
      .progress-fill-ok{background:#66bb6a}
      .progress-fill-warn{background:#ffb74d}
      .switch{display:inline-flex;align-items:center;gap:6px;font-size:12px;min-height:36px;cursor:pointer;user-select:none}
      .switch input{width:18px;height:18px;accent-color:var(--color-accent,#95d5cb);cursor:pointer}
      .blocker{font-size:13px;padding:6px 8px;border-left:2px solid #ffb74d;background:#1e261e;border-radius:3px;overflow-wrap:anywhere}
      .next-task{font-size:13px;overflow-wrap:anywhere}
      code{font-size:12px;color:var(--color-accent,#95d5cb)}
      @media(max-width:520px){label{align-items:flex-start;flex-direction:column} select{max-width:100%}}
    </style><main>
      <header><h1>Project Manager</h1><button type="button" class="refresh-btn">Refresh</button></header>
      <p class="execution muted"></p>
      <div class="banner restrictions" hidden></div>
      <div class="totals" aria-label="Project counts"></div>
      <p class="jobs muted" aria-label="Job counts"></p>
      <div class="controls">
        <label>Repository <select class="repo-filter"><option value="">All repositories</option></select></label>
        <label>View <select class="status-filter">
          <option value="current">Current projects</option>
          <option value="all">All projects</option>
          <option value="archived">Historical archive</option>
          <option value="active">Active (in-progress / ready / running)</option>
          <option value="blocked">Blocked &amp; alerts</option>
          <option value="needs-verification">Needs verification</option>
          <option value="complete">Complete</option>
        </select></label>
      </div>
      <p class="muted" role="status">Loading project status…</p>
      <p role="alert"></p><div class="results"></div>
    </main>`;
    this.filter = root.querySelector('.repo-filter');
    this.statusFilter = root.querySelector('.status-filter');
    this.refreshButton = root.querySelector('.refresh-btn');
    this.feedback = root.querySelector('[role="status"]');
    this.alert = root.querySelector('[role="alert"]');
    this.controls = root.querySelector('.totals');
    this.execution = root.querySelector('.execution');
    this.restrictions = root.querySelector('.restrictions');
    this.jobs = root.querySelector('.jobs');
    this.results = root.querySelector('.results');
    this.refreshButton.addEventListener('click', () => void this.refresh());
    this.filter.addEventListener('change', () => this.renderResults());
    this.statusFilter.addEventListener('change', () => this.renderResults());
    if (this.bridge?.run) void this.refresh();
  }

  async toggleAutoAdvance(repo, project, checkbox) {
    if (!this.bridge?.run) return;
    const next = checkbox.checked;
    checkbox.disabled = true;
    this.alert.textContent = '';
    try {
      const reply = await this.bridge.run('auto-advance', [
        '--repo', repo.path, '--project', project.name, next ? '--on' : '--off', '--json',
      ]);
      const output = reply?.output ?? reply;
      const result = typeof output === 'string' ? JSON.parse(output) : output;
      if (reply?.success === false || result?.ok === false) {
        throw new Error(result?.error || 'Could not update auto-advance setting.');
      }
      project.autoAdvance = Boolean(result?.autoAdvance ?? next);
      this.feedback.textContent = `Auto-advance ${project.autoAdvance ? 'enabled' : 'paused'} for ${repo.name}/${project.name}.`;
    } catch (error) {
      checkbox.checked = !next;
      this.alert.textContent = error.message;
    } finally {
      checkbox.disabled = false;
    }
  }

  async toggleRepositoryAutoAdvance(repo, checkbox) {
    if (!this.bridge?.run) return;
    const next = checkbox.checked;
    checkbox.disabled = true;
    this.alert.textContent = '';
    try {
      // Repository scope: --repo without --project sets every project in the
      // repository. An existing per-project opt-out would still win, so for
      // "on" also clear each project's explicit exemption first.
      if (next) {
        for (const project of repo.projects ?? []) {
          if (project.autoAdvance === false) {
            await this.bridge.run('auto-advance', ['--repo', repo.path, '--project', project.name, '--on', '--json']);
          }
        }
      }
      const reply = await this.bridge.run('auto-advance', ['--repo', repo.path, next ? '--on' : '--off', '--json']);
      const output = reply?.output ?? reply;
      const result = typeof output === 'string' ? JSON.parse(output) : output;
      if (reply?.success === false || result?.ok === false) {
        throw new Error(result?.error || 'Could not update repository auto-advance setting.');
      }
      repo.autoAdvance = Boolean(result?.autoAdvance ?? next);
      this.feedback.textContent = `Auto-advance ${repo.autoAdvance ? 'enabled' : 'paused'} for repository ${repo.name}.`;
      this.renderResults();
    } catch (error) {
      checkbox.checked = !next;
      this.alert.textContent = error.message;
    } finally {
      checkbox.disabled = false;
    }
  }

  async refresh() {
    if (!this.bridge?.run || this.refreshButton.disabled) return;
    this.refreshButton.disabled = true;
    this.alert.textContent = '';
    this.feedback.textContent = 'Reading project status and repo telemetry…';
    try {
      const reply = await this.bridge.run('status', ['--json', '--include-archive']);
      const output = reply?.output ?? reply;
      const result = typeof output === 'string' ? JSON.parse(output) : output;
      if (reply?.success === false || !result?.totals || !Array.isArray(result.repositories)) {
        throw new Error(result?.error || 'Project status is unavailable.');
      }
      this.report = result;
      const selected = this.filter.value;
      this.filter.replaceChildren(new Option('All repositories', ''),
        ...result.repositories.map(repo => new Option(repo.name, repo.path)));
      this.filter.value = result.repositories.some(repo => repo.path === selected) ? selected : '';
      this.feedback.textContent = `Updated ${new Date(result.generatedAt).toLocaleTimeString()}`;
      this.renderResults();
    } catch (error) {
      this.report = null;
      this.controls.replaceChildren();
      this.execution.textContent = '';
      this.restrictions.hidden = true;
      this.jobs.textContent = '';
      this.results.replaceChildren();
      this.feedback.textContent = '';
      this.alert.textContent = error.message;
    } finally {
      this.refreshButton.disabled = false;
    }
  }

  matchesStatusFilter(project) {
    const mode = this.statusFilter.value;
    if (mode === 'all') return true;
    if (mode === 'current') return project.status !== 'archived';
    if (mode === 'archived') return project.status === 'archived';
    if (mode === 'active') return project.lane !== 'completed' || project.status === 'running' || project.status === 'ready';
    if (mode === 'blocked') return project.state === 'blocked' && project.status !== 'needs-verification' || project.status === 'lost' || project.status === 'failed';
    if (mode === 'needs-verification') return project.status === 'needs-verification';
    if (mode === 'complete') return project.status === 'complete';
    return true;
  }

  renderTelemetry(repo) {
    const t = repo.telemetry;
    if (!t) return null;
    const frag = document.createDocumentFragment();
    const strip = element('div', null, 'telemetry');
    if (t.version) strip.append(pill(`v${t.version}`, t.versionMismatch ? 'danger' : 'accent'));
    if (t.isGit && t.statusAvailable !== true) {
      strip.append(pill('Git status unavailable', 'danger'));
    } else if (t.isGit) {
      const branchText = [
        t.branch || 'detached',
        t.ahead ? `↑${t.ahead}` : '',
        t.behind ? `↓${t.behind}` : '',
      ].filter(Boolean).join(' ');
      strip.append(pill(branchText, t.ahead || t.behind ? 'warn' : 'neutral'));
      if (t.unmerged > 0) strip.append(pill(`${t.unmerged} unmerged path(s)`, 'danger'));
      if (t.dirty) strip.append(pill(`Dirty (${t.modified}M ${t.untracked}U)`, 'warn'));
      else strip.append(pill('Clean', 'ok'));
      if (t.extraWorktrees > 0) strip.append(pill(`${t.worktrees.length} worktrees`, 'info'));
    }
    if (t.publishStatus?.label) {
      const pubTone = t.publishStatus.state === 'tagged' ? 'ok'
        : ['version-mismatch', 'status-unavailable', 'conflicted'].includes(t.publishStatus.state) ? 'danger'
        : ['dirty', 'unpushed', 'private-dirty', 'private-unpushed', 'unreleased'].includes(t.publishStatus.state) ? 'warn'
        : 'neutral';
      strip.append(pill(t.publishStatus.label, pubTone));
    }
    frag.append(strip);

    const latest = t.latestCommits?.[0];
    if (latest) {
      const commit = element('p', null, 'commit-line muted');
      commit.append(document.createTextNode('Latest commit: '), element('code', latest.sha),
        document.createTextNode(` · ${latest.subject}${latest.date ? ` (${shortDate(latest.date)})` : ''}`));
      frag.append(commit);
    }

    if (t.extraWorktrees > 0 && Array.isArray(t.worktrees)) {
      const details = element('details', null, 'worktrees');
      details.append(element('summary', `Checkouts & worktrees (${t.worktrees.length})`));
      const ul = element('ul');
      for (const wt of t.worktrees) {
        const li = element('li', `${wt.primary ? '[primary] ' : ''}${wt.path}${wt.branch ? ` (${wt.branch})` : wt.detached ? ' (detached)' : ''}`);
        ul.append(li);
      }
      details.append(ul);
      frag.append(details);
    }
    return frag;
  }

  renderResults() {
    if (!this.report) return;
    const statusCounts = this.report.statusCounts ?? Object.entries(counts)
      .map(([state, label]) => ({ label, count: this.report.totals[state] }));
    const mode = this.statusFilter.value;
    const totals = statusCounts.filter(({ status, count }) => count && (mode === 'all' || (mode === 'archived' ? status === 'archived' : status !== 'archived'))).map(({ label, count }) => {
      const tile = element('p', null, 'muted');
      tile.append(element('strong', String(count)), document.createTextNode(label));
      return tile;
    });
    this.controls.replaceChildren(...totals);
    this.execution.textContent = [
      this.report.campaign ? 'Automatic dispatch scheduled.' : 'Automatic dispatch paused.',
      this.report.execution?.reason,
    ].filter(Boolean).join(' ');
    if (this.report.restrictions?.summary) {
      this.restrictions.hidden = false;
      this.restrictions.textContent = `Orchestrator guardrails: ${this.report.restrictions.summary}`;
    } else {
      this.restrictions.hidden = true;
    }
    const jobCounts = Object.entries(this.report.jobCounts ?? {}).filter(([, count]) => count);
    this.jobs.textContent = jobCounts.map(([state, count]) => `${count} ${count === 1 ? 'job' : 'jobs'} ${state}`).join(' · ');

    const repos = this.report.repositories
      .filter(repo => this.filter.value ? repo.path === this.filter.value : repo.error || repo.projects.length)
      .map(repo => ({ repo, projects: repo.projects.filter(project => this.matchesStatusFilter(project)) }))
      .filter(({ repo, projects }) => this.filter.value || repo.error || projects.length);

    this.results.replaceChildren(...repos.map(({ repo, projects }) => {
      const section = element('section', null, 'repo');
      const head = element('div', null, 'repo-head');
      head.append(element('h2', repo.name));
      if (repo.path) head.append(element('code', repo.path));
      section.append(head);

      const repoSwitch = element('label', null, 'switch repo-switch');
      const repoInput = document.createElement('input');
      repoInput.type = 'checkbox';
      repoInput.setAttribute('role', 'switch');
      repoInput.setAttribute('aria-label', `${repo.name} repository auto-advance`);
      repoInput.checked = Boolean(repo.autoAdvance);
      repoInput.addEventListener('change', () => void this.toggleRepositoryAutoAdvance(repo, repoInput));
      repoSwitch.append(repoInput, document.createTextNode('Auto-advance this repository when campaign runs'));
      section.append(repoSwitch);

      const telemetry = this.renderTelemetry(repo);
      if (telemetry) section.append(telemetry);

      if (repo.error || !projects.length) {
        section.append(element('p', repo.error || 'No matching project documents.', 'muted'));
      }

      if (projects.length) {
        const cards = element('div', null, 'cards');
        for (const project of projects) {
          const isAlert = project.status === 'lost' || project.status === 'failed';
          const card = element('article', null, isAlert ? 'card card-alert' : 'card');
          const cardHead = element('div', null, 'card-head');
          const titleWrap = element('div');
          titleWrap.append(element('div', project.name, 'card-title'));
          const label = project.statusLabel ?? counts[project.state] ?? project.state;
          cardHead.append(titleWrap, pill(label, statusTone(project.status)));
          card.append(cardHead);

          // Progress bar
          const prog = progressInfo(project);
          const progressWrap = element('div', null, 'progress-wrap');
          const meta = element('div', null, 'progress-meta');
          meta.append(element('span', `Lane: ${project.lane}`), element('span', prog.label));
          const track = element('div', null, 'progress-track');
          track.setAttribute('role', 'progressbar');
          track.setAttribute('aria-label', `${project.name} progress`);
          track.setAttribute('aria-valuemin', '0');
          track.setAttribute('aria-valuemax', '100');
          track.setAttribute('aria-valuenow', String(prog.percent));
          const fillClass = project.status === 'complete' ? 'progress-fill progress-fill-ok'
            : project.state === 'blocked' ? 'progress-fill progress-fill-warn'
            : 'progress-fill';
          const fill = element('div', null, fillClass);
          fill.style.width = `${Math.max(0, Math.min(100, prog.percent))}%`;
          track.append(fill);
          progressWrap.append(meta, track);
          card.append(progressWrap);

          // Auto-advance toggle for non-completed projects
          if (project.lane !== 'completed') {
            const toggleLabel = element('label', null, 'switch');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.setAttribute('role', 'switch');
            input.checked = Boolean(project.autoAdvance);
            input.addEventListener('change', () => void this.toggleAutoAdvance(repo, project, input));
            toggleLabel.append(input, document.createTextNode('Auto-advance when campaign runs'));
            card.append(toggleLabel);
          }

          // Blockers / reasons / next task
          const job = project.job;
          const blockerReason = project.statusReason || (project.reason !== job?.reason ? project.reason : null);
          if (blockerReason) card.append(element('p', blockerReason, 'blocker'));
          if (project.tasks?.next) {
            card.append(element('p', `Next: ${project.tasks.next}`, 'next-task muted'));
          }

          const closure = project.closure;
          if (closure && !closure.terminal) {
            const open = closure.checks.filter(item => !item.ok).map(item => item.label);
            card.append(element('p', `Closure ${closure.state}: ${open.length ? open.join('; ') : 'pending'}`, 'muted'));
          }
          if (job) {
            const phase = job.state === 'cancelled' ? 'canceled' : job.state;
            const detail = element('p', null, 'muted');
            detail.append(document.createTextNode(`Job ${phase} (last recorded)`));
            if (job.id) detail.append(document.createTextNode(' · '), element('code', job.id));
            const jobReason = job.reason?.replace(/; run total-recall plugin on meta-harness$/, '');
            if (jobReason && jobReason !== blockerReason) detail.append(document.createTextNode(` · ${jobReason}`));
            card.append(detail);
          }
          cards.append(card);
        }
        section.append(cards);
      }
      return section;
    }));
    if (!repos.length) this.results.append(element('p', 'No project documents found.'));
  }
}

if (!customElements.get('tr-project-manager-home')) customElements.define('tr-project-manager-home', ProjectManagerHome);
