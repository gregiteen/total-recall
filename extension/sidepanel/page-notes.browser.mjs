import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const extension = join(import.meta.dirname, '..');
const screenshotDir = join(extension, '../docs/projects/in-progress/PAGE_NOTES/screenshots');
const screenshot = process.argv.includes('--screenshots');
const workspace = 'project:field-guide';
const sharedPage = 'https://manuals.example.test/guides/field-kit';
const otherPage = 'https://manuals.example.test/guides/spare-parts';
const rawPage = sharedPage + '?access_token=fixture-only#draft';
const authorRiley = { kind: 'pat', id: 'riley', label: 'Agent Riley' };
const authorSam = { kind: 'pat', id: 'sam', label: 'Agent Sam' };
const analyzer = { kind: 'analyzer', id: 'fixture-tool-list', label: 'Analyzer · Tool list' };
const notes = [
  { id: 'note-riley', url: sharedPage, text: 'The packing checklist lives in Appendix A.', author: authorRiley },
  { id: 'note-analyzer', url: sharedPage, text: 'The guide lists two tool trays and a spare battery.', author: analyzer },
];
const trace = [];
const assets = new Set([
  '/sidepanel/sidepanel.html', '/sidepanel/sidepanel.js', '/sidepanel/sidepanel.css', '/sidepanel/page-notes.js',
  '/lib/tokens.css', '/lib/brain-client.js', '/lib/ui-helpers.js', '/icons/mark.svg',
]);
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
let failNext = false;
let denyAccess = false;
let slowNext;
let fault;

function send(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function serve(req, res) {
  const url = new URL(req.url, origin);
  if (assets.has(url.pathname)) {
    const type = url.pathname.split('.').at(-1);
    res.writeHead(200, { 'Content-Type': types[type] });
    res.end(await readFile(join(extension, url.pathname)));
    return;
  }
  if (url.pathname === '/config.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end('');
    return;
  }
  if (url.pathname === '/health') return send(res, { version: 'fixture', daemon: 'running' });
  if (url.pathname === '/api/brains') {
    return send(res, { brains: [{ id: workspace, name: 'Field Guide' }, { id: 'project:other', name: 'Other workspace' }] });
  }
  if (url.pathname === '/api/memory') {
    if (denyAccess && url.searchParams.get('limit') === '1') return send(res, {}, 401);
    assert.ok(!url.searchParams.get('q')?.includes('fixture-only'));
    return send(res, { nodes: [] });
  }
  if (url.pathname === '/api/research') return send(res, { items: [] });
  if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
  assert.match(url.pathname, /^\/api\/page-notes(?:\/[a-z-]+)?$/);
  assert.equal(req.headers.authorization, 'Bearer synthetic-page-notes-browser-test');

  const scope = req.headers['x-total-recall-brain'];
  let page = url.searchParams.get('url');
  let body;
  if (req.method !== 'GET') {
    let payload = '';
    for await (const piece of req) payload += piece;
    body = JSON.parse(payload);
    page = body.url;
    assert.deepEqual(Object.keys(body).sort(), ['text', 'url']);
  }
  assert.ok([sharedPage, otherPage].includes(page), `Unexpected page identifier ${page}`);
  trace.push({ method: req.method, scope, page });
  if (req.method === 'GET') {
    if (failNext) {
      failNext = false;
      return send(res, { error: 'Synthetic transient error' }, 503);
    }
    if (slowNext && page === sharedPage) {
      const blocked = slowNext;
      slowNext = undefined;
      await blocked;
    }
    return send(res, {
      destination: scope === workspace ? 'Field Guide' : 'Other workspace',
      page: { url: page },
      notes: scope === workspace
        ? notes.filter((note) => note.url === page).map((note) => ({ ...note, canEdit: note.author.id === authorSam.id }))
        : [],
    });
  }

  assert.equal(scope, workspace);
  if (req.method === 'POST') {
    const note = { id: 'note-sam', url: page, text: body.text, author: authorSam, canEdit: true };
    notes.push(note);
    return send(res, { note }, 201);
  }

  assert.equal(req.method, 'PATCH');
  assert.equal(url.pathname, '/api/page-notes/note-sam');
  const note = notes.find(({ id }) => id === 'note-sam');
  note.text = body.text;
  return send(res, { note });
}

const server = createServer((req, res) => {
  serve(req, res).catch((error) => {
    fault = error;
    res.writeHead(500).end();
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--disable-background-networking', '--disable-component-update', '--disable-extensions', '--disable-sync',
      '--disable-crash-reporter', '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1'],
  });
  const context = await browser.newContext({ viewport: { width: 392, height: 854 }, deviceScaleFactor: 2 });
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // Only the extension platform is simulated. Load the real panel HTML, CSS,
  // client and event handlers without installing it into a Chrome profile.
  await page.addInitScript(({ origin, workspace, rawPage }) => {
    const event = () => {
      const listeners = new Set();
      return { addListener: (fn) => listeners.add(fn), emit: (...args) => listeners.forEach((fn) => fn(...args)) };
    };
    const changed = event();
    const storage = (area, init = {}) => ({
      async get(keys) {
        if (typeof keys === 'string') return { [keys]: init[keys] };
        if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, init[key]]));
        return { ...keys, ...init };
      },
      async set(values) {
        Object.assign(init, values);
        changed.emit(Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }])), area);
      },
      async remove(keys) {
        for (const key of [keys].flat()) delete init[key];
      },
    });
    let selected = { id: 1, url: rawPage, title: 'Field Kit Guide' };
    const activated = event();
    const updated = event();
    Object.assign(chrome, {
      tabs: {
        query: async () => [selected],
        onActivated: activated,
        onUpdated: updated,
        sendMessage: () => { throw new Error('Page Notes attempted to read a selected page'); },
      },
      storage: {
        local: storage('local', { brainUrl: origin, pat: 'synthetic-page-notes-browser-test' }),
        sync: storage('sync', { activeBrainId: workspace, pageRecall: false }),
        session: storage('session'),
        onChanged: changed,
      },
      runtime: {
        getManifest: () => ({ version: '0.2.0' }),
        onMessage: event(),
        sendMessage: () => { throw new Error('Page Notes attempted to invoke page capture'); },
      },
      windows: { onFocusChanged: event() },
    });
    const schedule = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (ms === 30000) window.runFixtureConnectionCheck = fn;
      return schedule(fn, ms, ...args);
    };
    window.selectFixtureTab = (next) => {
      const same = next.id === selected.id;
      selected = next;
      if (same) updated.emit(next.id, { url: next.url, status: 'complete' });
      else activated.emit({ tabId: next.id, windowId: 1 });
    };
  }, { origin, workspace, rawPage });

  const select = (id, url, title) => page.evaluate((next) => window.selectFixtureTab(next), { id, url, title });
  const hasStatus = (copy) => page.getByText(copy, { exact: true }).waitFor();
  const notesList = page.getByRole('list', { name: 'Notes for the selected page' });
  const screenshotPath = (name) => join(screenshotDir, name);
  await page.goto(origin + '/sidepanel/sidepanel.html');
  await notesList.getByText(authorRiley.label).waitFor();
  assert.equal(await page.locator('#page-notes-scope').textContent(), sharedPage);
  assert.equal(await page.getByRole('button', { name: 'Edit note by Agent Riley' }).count(), 0);
  await page.getByText('Shared with everyone, including agents, who has access to Field Guide.').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await page.getByLabel('Add a note').fill('Confirm the tool count before closing the kit.');
  await page.getByRole('button', { name: 'Share note' }).click();
  await notesList.getByText(authorSam.label).waitFor();
  assert.equal(await notesList.getByRole('listitem').count(), 3);
  await page.getByRole('button', { name: 'Edit note by Agent Sam' }).click();
  await page.getByLabel('Edit note', { exact: true }).fill('Confirm the tool count and record any missing items.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await notesList.getByText('Confirm the tool count and record any missing items.').waitFor();
  assert.deepEqual(trace.filter((entry) => entry.method !== 'GET').map((entry) => entry.method), ['POST', 'PATCH']);

  let release;
  slowNext = new Promise((resolve) => { release = resolve; });
  await page.getByRole('button', { name: 'Refresh page notes' }).click();
  await hasStatus('Loading page notes…');
  await select(2, otherPage, 'Spare Parts Guide');
  assert.equal(await notesList.getByRole('listitem').count(), 0);
  await hasStatus('No notes on this page yet.');
  release();
  await delay(80);
  await hasStatus('No notes on this page yet.');
  assert.equal(await notesList.getByRole('listitem').count(), 0);
  if (screenshot) {
    await mkdir(screenshotDir, { recursive: true });
    await page.screenshot({ path: screenshotPath('different-page-empty.png'), animations: 'disabled' });
  }

  await select(2, rawPage, 'Field Kit Guide');
  await notesList.getByText(authorRiley.label).waitFor();
  await notesList.getByText(authorSam.label).waitFor();
  await notesList.getByText(analyzer.label).waitFor();
  if (screenshot) await page.screenshot({ path: screenshotPath('workspace-shared-notes.png'), animations: 'disabled' });

  failNext = true;
  await page.getByRole('button', { name: 'Refresh page notes' }).click();
  await hasStatus('Couldn’t load page notes. Try again.');
  await page.getByRole('button', { name: 'Refresh page notes' }).click();
  await notesList.getByText(authorRiley.label).waitFor();

  notes[0].text = '<script data-untrusted>untrusted</script>';
  await page.getByRole('button', { name: 'Refresh page notes' }).click();
  await notesList.getByText(notes[0].text, { exact: true }).waitFor();
  assert.equal(await notesList.locator('script').count(), 0);

  const noLookup = trace.length;
  await select(2, 'https://manuals.example.test/%63heckout?token=unused', 'Private checkout');
  await hasStatus('Page Notes is unavailable on this page.');
  assert.ok(await page.locator('#page-note-form').isHidden());
  await select(2, 'chrome://settings/passwords', 'Browser settings');
  await hasStatus('Page Notes is unavailable on this page.');
  await delay(200);
  assert.equal(trace.length, noLookup);
  const verifyUrlPolicy = await page.evaluate(() => {
    const canonical = self.TRPageNotes.canonicalUrl;
    return [
      canonical('HTTPS://EXAMPLE.TEST.:443/%67uide/%c3%a9?secret=ignored#fragment'),
      canonical('https://partner.internal/docs'),
      canonical('http://127.1/docs'),
      canonical('http://[::1]/docs'),
      canonical('https://manuals.example.test/%72eset/abc'),
      canonical('https://manuals.example.test/credential/abc'),
      canonical('https://manuals.example.test/te%2Fst'),
      canonical('https://user:secret@manuals.example.test/docs'),
    ];
  });
  assert.deepEqual(verifyUrlPolicy, ['https://example.test/guide/%C3%A9', null, null, null, null, null, null, null]);

  await select(2, rawPage, 'Field Kit Guide');
  await notesList.getByText(authorRiley.label).waitFor();
  await page.evaluate(() => chrome.storage.sync.set({ activeBrainId: 'project:other' }));
  await hasStatus('No notes on this page yet.');
  await page.getByText('Shared with everyone, including agents, who has access to Other workspace.').waitFor();
  assert.equal(await notesList.getByRole('listitem').count(), 0);
  assert.ok(trace.some((entry) => entry.scope === 'project:other'));

  await page.evaluate(() => chrome.storage.sync.set({ activeBrainId: 'project:field-guide' }));
  await notesList.getByText(authorRiley.label).waitFor();
  denyAccess = true;
  await page.evaluate(() => window.runFixtureConnectionCheck());
  await page.getByRole('heading', { name: 'Access token rejected' }).waitFor();
  assert.equal(await page.locator('#page-notes-list li').count(), 0);
  assert.equal(fault, undefined);
  assert.deepEqual(errors, []);
  console.log(`Chrome ${browser.version()}: create, edit, two agents and an analyzer, scope copy, URL policy, tab and navigation isolation, stale response, retry, plain text, sensitive pages, workspace isolation, revoked auth and 392 px layout passed (${trace.length} notes requests).`);
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
