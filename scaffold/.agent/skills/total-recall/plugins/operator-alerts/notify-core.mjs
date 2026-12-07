/**
 * notify-core: send an alert to the operator over one or more channels.
 *
 * Generic: no recipients, senders or key names are hardcoded. Everything comes
 * from flags, a notify.json config, or the Total Recall secret store.
 * See README.md.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readAuthSecret } from './auth-client.mjs';
import { PluginStateStore, listPluginStates, globalPluginsDir } from './ssss-store.mjs';
import { pressureEvent } from './pressure-response.mjs';
import { attachScheduledOrigin, captureSourceContext, safeAlertText, scrubAlertUrl } from './source-context.mjs';

const run = promisify(execFile);
const HOME_DIR = process.env.TR_NOTIFY_HOME || path.join(os.homedir(), '.total-recall', 'notifications');
const LEDGER = path.join(HOME_DIR, 'sent.jsonl');
const ledger = new PluginStateStore(LEDGER, 'operator-alerts');
const settings = new PluginStateStore(path.join(HOME_DIR, 'config.json'), 'operator-alerts');
const history = new PluginStateStore(path.join(HOME_DIR, 'notification-history.jsonl'), 'operator-alerts');
const DECISION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const privateTelegramId = value => /^[1-9][0-9]{0,15}$/.test(String(value));
const ownerId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : null;
const incidentIdPattern = /^[a-f0-9]{64}$/;
const incidentDirectory = path.join(HOME_DIR, 'incidents');
const incidentStore = (id, directory = incidentDirectory) =>
  new PluginStateStore(path.join(directory, id + '.json'), 'operator-alerts');
const decisionStore = chat => new PluginStateStore(path.join(HOME_DIR, `telegram-decisions-${crypto.createHash('sha256').update(chat).digest('hex')}.json`), 'operator-alerts');
const emptyDecisions = () => ({ offset: 0, messages: {}, pending: {} });

function updateDecisions(chat, change) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const store = decisionStore(chat);
    const state = store.read(emptyDecisions());
    const result = change(state);
    try { store.write(state); return result; }
    catch (error) { if (!error.message.includes('version conflict') || attempt === 7) throw error; }
  }
}
export function readNotificationLedger() { const rows = ledger.read([]); if (!Array.isArray(rows)) throw new Error('Invalid notification ledger'); return rows; }

/** Internal responder evidence. The public incident operation exposes only its safe summary. */
export function responseIncident(source, eventId) {
  if (!eventId) return null;
  const value = incidentStore(incidentIdentity(source, eventId)).read(null);
  if (!value || value.reviewedAt) return null;
  return retainedIncident(value, { source, eventId });
}

function retainedIncident(value, fallback = {}) {
  return { title: safeAlertText(value.title, 200), message: safeAlertText(value.message, 2400),
    source: value.source || fallback.source, eventId: value.eventId || fallback.eventId,
    severity: value.severity, at: value.createdAt, incidentId: value.id,
    sourceContext: value.sourceContext, sourceUrl: retainedSourceUrl(value.sourceUrl) };
}
function producerUrl(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 4096 || !/^https:\/\/[^/\\?#\s]/i.test(value)) {
    throw new Error('Incident URL must be an absolute HTTPS URL without credentials');
  }
  let url;
  try { url = new URL(value); } catch { throw new Error('Incident URL must be an absolute HTTPS URL without credentials'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new Error('Incident URL must be an absolute HTTPS URL without credentials');
  }
  return scrubAlertUrl(url).href;
}

function retainedSourceUrl(value) {
  try { return producerUrl(value); }
  catch { return null; }
}

function macIncidentUrl(id) {
  if (typeof id !== 'string' || !incidentIdPattern.test(id)) {
    throw new Error('Clickable incident destination is unavailable');
  }
  return 'vibebrain-remote://operator-alerts/incident/' + id;
}

function readableIncidentDirectory() {
  // The HTTP runner supplies both the Auth brain and the selected state scope.
  const { TR_SECRETS_BRAIN, TR_PLUGIN_STATE_DIR } = process.env;
  if (!TR_SECRETS_BRAIN || !TR_PLUGIN_STATE_DIR) return incidentDirectory;
  const selectedBrain = path.resolve(TR_PLUGIN_STATE_DIR, '../..');
  const globalBrain = path.dirname(globalPluginsDir());
  // The unqualified daemon route builds a state path from its serving cwd.
  // Registered project selections always have a brain identity at that path.
  return selectedBrain === globalBrain || !fs.existsSync(path.join(selectedBrain, 'config', 'brain.json'))
    ? incidentDirectory
    : path.join(TR_PLUGIN_STATE_DIR, 'incidents');
}

function incidentIdentity(source, eventId) {
  return eventId
    ? crypto.createHash('sha256').update(JSON.stringify([source || 'operator-alerts', eventId])).digest('hex')
    : crypto.randomBytes(32).toString('hex');
}

async function persistIncident(candidate) {
  const store = incidentStore(candidate.id);
  const existing = store.read(null);
  if (existing) return existing;
  try { await store.writeInProcess(candidate); return candidate; }
  catch (error) {
    if (!String(error.message).includes('version conflict')) throw error;
    const winner = incidentStore(candidate.id).read(null);
    if (winner) return winner;
    throw error;
  }
}

function safeIncidentSummary(value) {
  const createdAt = new Date(value.createdAt).toISOString();
  const sourceUrl = retainedSourceUrl(value.sourceUrl);
  return {
    id: value.id,
    title: safeAlertText(value.title, 200) || 'Operator alert',
    source: ownerId(value.source) || null,
    severity: ['info', 'high', 'critical'].includes(value.severity) ? value.severity : 'info',
    createdAt,
    reviewedAt: value.reviewedAt && Number.isFinite(Date.parse(value.reviewedAt)) ? new Date(value.reviewedAt).toISOString() : null,
    ...(value.sourceContext ? { sourceKind: value.sourceContext.kind, ownerState: value.sourceContext.owner?.state } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

export function listIncidents({ state = 'unreviewed', cursor = null, limit = 20 } = {}) {
  if (!['unreviewed', 'archived'].includes(state)) throw new Error('Incident state must be unreviewed or archived');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Incident page size must be an integer from 1 to 100');
  const after = cursor ? decodeIncidentCursor(cursor) : null;
  const records = listPluginStates(readableIncidentDirectory(), 'operator-alerts')
    .map(item => item?.value)
    .filter(value => value && incidentIdPattern.test(value.id) && typeof value.createdAt === 'string' &&
      Number.isFinite(Date.parse(value.createdAt)) &&
      (state === 'archived'
        ? Number.isFinite(Date.parse(value.reviewedAt))
        : !Number.isFinite(Date.parse(value.reviewedAt))))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const filtered = after ? records.filter(value => value.createdAt < after.createdAt ||
    (value.createdAt === after.createdAt && value.id < after.id)) : records;
  const page = filtered.slice(0, limit);
  const last = page.at(-1);
  const hasMore = filtered.length > page.length;
  return {
    ok: true, state, incidents: page.map(safeIncidentSummary),
    nextCursor: hasMore && last ? encodeIncidentCursor(last) : null,
  };
}

const encodeIncidentCursor = incident => Buffer.from(JSON.stringify({ createdAt: incident.createdAt, id: incident.id })).toString('base64url');
function decodeIncidentCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error('Invalid incident cursor');
  let parsed;
  try { parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { throw new Error('Invalid incident cursor'); }
  if (!parsed || typeof parsed.createdAt !== 'string' || !Number.isFinite(Date.parse(parsed.createdAt)) ||
      typeof parsed.id !== 'string' || !incidentIdPattern.test(parsed.id)) throw new Error('Invalid incident cursor');
  return { createdAt: new Date(parsed.createdAt).toISOString(), id: parsed.id };
}

export function getIncident(id) {
  if (typeof id !== 'string' || !incidentIdPattern.test(id)) throw new Error('Unknown incident.');
  const value = incidentStore(id, readableIncidentDirectory()).read(null);
  if (!value || value.id !== id) throw new Error('Unknown incident.');
  return { ok: true, incident: safeIncidentSummary(value) };
}

export async function reviewIncident(id) {
  if (typeof id !== 'string' || !incidentIdPattern.test(id)) throw new Error('Unknown incident.');
  for (let attempt = 0; attempt < 8; attempt++) {
    const store = incidentStore(id, readableIncidentDirectory());
    const current = store.read(null);
    if (!current || current.id !== id) throw new Error('Unknown incident.');
    if (Number.isFinite(Date.parse(current.reviewedAt))) return { ok: true, incident: safeIncidentSummary(current) };
    const updated = { ...current, reviewedAt: new Date().toISOString() };
    try { await store.writeInProcess(updated); return { ok: true, incident: safeIncidentSummary(updated) }; }
    catch (error) {
      if (!String(error.message).includes('version conflict') || attempt === 7) throw error;
    }
  }
  throw new Error('Could not record incident review.');
}

function isUsageSignal(source, eventId, title) {
  return (source === 'meta-harness' && /^meta-harness-(runaway|usage|wall)-/.test(eventId || '')) ||
    (source === 'ai-models' && /^Ecosystem Spend\/Velocity Alert\b/.test(title));
}
function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Notification configuration must be an object');
  for (const [channel, cfg] of Object.entries(value)) {
    if ((!Object.hasOwn(ADAPTERS, channel) && channel !== 'expo') || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('Invalid notification channel configuration');
    if (channel === 'webpush' && Object.keys(cfg).some(key => !['endpoint_origins', 'navigate'].includes(key))) {
      throw new Error('Web Push configuration accepts only endpoint_origins and navigate. Store credentials in Auth.');
    }
    for (const [key, item] of Object.entries(cfg)) {
      if (['key', 'token', 'password', 'api_key', 'url'].includes(key)) throw new Error('Store credentials and private webhook URLs through auth and reference their secret names');
      if (key.endsWith('_secret') && (typeof item !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(item))) throw new Error('Invalid auth credential reference');
    }
  }
  return value;
}
export function setNotificationChannel(channel, config) {
  const current = settings.read({});
  const updated = validateSettings({ ...current, [channel]: config });
  settings.write(updated); return updated;
}

function readJson(p) {
  try { return validateSettings(JSON.parse(fs.readFileSync(p, 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`Notification configuration is unreadable: ${p}`, { cause: error }); }
}

export function loadConfig(cwd = process.cwd(), explicit = null) {
  const layers = [
    validateSettings(settings.read({})),
    readJson(path.join(cwd, '.agent', 'notify.json')),
    explicit ? readJson(explicit) : {},
  ];
  const out = {};
  for (const layer of layers) {
    for (const [k, v] of Object.entries(layer)) out[k] = { ...(out[k] || {}), ...v };
  }
  return out;
}

async function secret(name, cwd) {
  if (!name) return null;
  return readAuthSecret(name);
}

/** A recipient is a literal (contains @ or starts with +) or `secret:NAME`. */
async function recipient(spec, cwd) {
  if (!spec) return null;
  if (spec.startsWith('secret:')) return secret(spec.slice(7), cwd);
  return spec;
}

async function need(cfg, field, cwd, channel) {
  const v = field.endsWith('_secret') ? await secret(cfg[field], cwd) : await recipient(cfg[field], cwd);
  if (!v) throw new Error(`${channel}: missing ${field} (set it in notify.json or via flags)`);
  return v;
}

async function post(url, body, headers, ctx) {
  const destination = new URL(url);
  if (destination.protocol !== 'https:' || destination.username || destination.password) throw new Error('An HTTPS notification endpoint is required');
  ctx.attempted = true;
  const res = await fetch(destination.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Notification endpoint rejected the request (HTTP ${res.status})`);
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

export async function pollTelegramReplies({ config = loadConfig(), now = Date.now(), respond } = {}) {
  if (!config.telegram) return { ok: true, status: 'unconfigured' };
  const chat = String(await need(config.telegram, 'to', process.cwd(), 'telegram'));
  if (!privateTelegramId(chat)) throw new Error('Telegram decisions require a configured private operator chat');
  const initial = decisionStore(chat).read(emptyDecisions());
  if (!Object.values(initial.messages).some(item => item.expiresAt > now) && !Object.keys(initial.pending).length) {
    return { ok: true, status: 'idle' };
  }
  const token = await need(config.telegram, 'key_secret', process.cwd(), 'telegram');
  const response = await post(`https://api.telegram.org/bot${token}/getUpdates`,
    { offset: initial.offset, timeout: 0, allowed_updates: ['message'], limit: 25 }, {}, {});
  if (response?.ok !== true || !Array.isArray(response.result)) throw new Error('Telegram reply intake could not be verified');
  const received = updateDecisions(chat, state => {
    for (const [id, item] of Object.entries(state.messages)) if (item.expiresAt <= now) delete state.messages[id];
    let accepted = 0;
    for (const update of [...response.result].sort((a, b) => a.update_id - b.update_id)) {
      const id = update.update_id;
      if (!Number.isSafeInteger(id) || id < state.offset) continue;
      state.offset = id + 1;
      const reply = update.message;
      if (reply?.chat?.type !== 'private' || String(reply.chat.id) !== chat ||
        String(reply.from?.id) !== chat || reply.from?.is_bot || typeof reply.text !== 'string' || !reply.text.trim()) continue;
      const original = reply.reply_to_message;
      const incident = state.messages[original?.message_id];
      if (!incident || String(original.from?.id) !== incident.botId || original.from?.is_bot !== true) continue;
      state.pending[id] = { ...incident, operatorReply: { updateId: id, text: safeAlertText(reply.text.trim(), 4000) } };
      accepted++;
    }
    return accepted;
  });
  const pending = Object.entries(decisionStore(chat).read(emptyDecisions()).pending).find(([, item]) => !item.retryAt || item.retryAt <= now);
  if (!pending) return { ok: true, status: 'idle', received };
  const [id, reply] = pending;
  const original = incidentIdPattern.test(reply.incidentId || '')
    ? incidentStore(reply.incidentId).read(null) : null;
  const incident = original ? { ...retainedIncident(original, reply), operatorReply: reply.operatorReply } : reply;
  respond ??= (await import('./responder.mjs')).respondToAlert;
  const handoff = await respond(incident);
  if (handoff.status === 'dispatched' || handoff.terminal) {
    updateDecisions(chat, state => { delete state.pending[id]; });
    return { ok: !handoff.terminal, status: handoff.terminal ? 'failed' : 'routed', received };
  }
  updateDecisions(chat, state => {
    if (state.pending[id]) state.pending[id].retryAt = handoff.retryAt || now + 60_000;
  });
  return { ok: true, status: 'queued', received, reason: handoff.status };
}

const CHANNEL_BODY_LIMITS = { os: 1000, sms: 1400, slack: 3000, discord: 3900, telegram: 3800, webpush: 2400 };
const escapeEntities = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function formatDeliveryMessage({ title, message, context, sourceUrl, incidentId, channel, config }) {
  const { operation, component, source, scheduled, evidenceSummary, result, exitStatus } = context;
  const sourceName = component || scheduled?.component || source;
  const op = operation || scheduled?.operation || context.declaredEvent;
  const summary = evidenceSummary || (result === 'exit-code' && exitStatus ? `Exit status ${exitStatus}.`
    : [result, exitStatus ? `exit status ${exitStatus}` : null].filter(Boolean).join(', '));
  const reference = sourceUrl || (context.receipt && incidentId ? incidentId : null);
  const escape = value => {
    if (channel === 'slack' || (channel === 'telegram' && config.parse_mode?.toLowerCase() === 'html')) return escapeEntities(value);
    if (channel === 'telegram' && config.parse_mode === 'MarkdownV2') return value.replace(/[_*\[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
    if (channel === 'telegram' && config.parse_mode === 'Markdown') return value.replace(/[_*`\[]/g, '\\$&');
    return value;
  };
  const original = `${title}\n${message}`.toLowerCase();
  const missing = value => value && !original.includes(value.toLowerCase());
  const details = [
    missing(sourceName) && (sourceName !== source || !['slack', 'discord', 'telegram'].includes(channel)) && `From ${sourceName}`,
    missing(op) && `Operation ${op}`,
    missing(summary) && summary,
    missing(reference) && `Incident ${reference}`,
  ].filter(Boolean);
  const limit = CHANNEL_BODY_LIMITS[channel] || 4000;
  let output = message;
  for (const detail of details) {
    const line = '\n\n' + escape(detail);
    // Keep caller markup and links intact. Add whole lines when the channel has room.
    if (Buffer.byteLength(output + line) <= (channel === 'sms' ? limit - Buffer.byteLength(title) : limit)) output += line;
  }
  return output;
}

function terminalNotifierCandidates() {
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'terminal-notifier'));
  return [...new Set([...paths, '/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier'])];
}

async function resolveTerminalNotifier() {
  let found = false;
  for (const candidate of terminalNotifierCandidates()) {
    try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
    found = true;
    try {
      const version = await run(candidate, ['-version']);
      const output = `${version.stdout || ''} ${version.stderr || ''}`;
      const major = output.match(/\bterminal-notifier\s+(\d+)\.\d+\b/i)?.[1];
      if (Number(major) >= 3) return candidate;
    } catch { /* Try the next supported PATH or Homebrew location. */ }
  }
  if (!found) throw new Error('macOS notification sender is unavailable');
  throw new Error('macOS notification sender must be terminal-notifier 3 or later');
}

const ADAPTERS = {
  async os({ title, message, incidentId }, cfg, ctx) {
    if (ctx.dry) return { dry: true };
    if (process.platform === 'darwin') {
      const incidentUrl = macIncidentUrl(incidentId);
      const binary = await resolveTerminalNotifier();
      ctx.attempted = true;
      try { await run(binary, ['-title', title, '-message', message, '-open', incidentUrl, '-group', `operator-alert-${incidentId}`]); }
      catch (error) {
        if ([2, 3, 5].includes(Number(error.code))) ctx.attempted = false;
        throw error;
      }
    } else {
      ctx.attempted = true;
      await run('notify-send', [title, message]);
    }
    return { accepted: true };
  },

  // SMTP2GO
  async email({ title, message }, cfg, ctx) {
    const to = await need(cfg, 'to', ctx.cwd, 'email');
    const sender = cfg.from;
    if (!sender) throw new Error('email: missing from (a verified SMTP2GO sender)');
    if (ctx.dry) return { dry: true, to, sender };
    const key = await need(cfg, 'key_secret', ctx.cwd, 'email');
    const r = await post('https://api.smtp2go.com/v3/email/send', {
      to: [to], sender, subject: title, text_body: message,
    }, { 'X-Smtp2go-Api-Key': key }, ctx);
    if (!Number.isInteger(r?.data?.succeeded) || r.data.succeeded < 1 || !r.data.email_id) throw new Error('Email acceptance could not be verified');
    return { accepted: true, provider_id: r.data.email_id };
  },

  // Telnyx Messaging
  async sms({ title, message }, cfg, ctx) {
    const to = await need(cfg, 'to', ctx.cwd, 'sms');
    const from = cfg.from;
    if (!from) throw new Error('sms: missing from (a Telnyx number or messaging profile sender)');
    if (ctx.dry) return { dry: true, to, from };
    const key = await need(cfg, 'key_secret', ctx.cwd, 'sms');
    const r = await post('https://api.telnyx.com/v2/messages', { from, to, text: `${title}\n${message}` }, { Authorization: `Bearer ${key}` }, ctx);
    if (!r?.data?.id) throw new Error('SMS acceptance could not be verified');
    return { accepted: true, provider_id: r.data.id };
  },

  // Slack incoming webhook
  async slack({ title, message, eventId, severity, source }, cfg, ctx) {
    if (!cfg.url_secret) throw new Error('Slack requires an Auth URL reference');
    if (ctx.dry) return { dry: true };
    const url = await need(cfg, 'url_secret', ctx.cwd, 'slack');
    const blocks = [
      { type: 'header', text: { type: 'plain_text', text: title } },
      { type: 'section', text: { type: 'mrkdwn', text: message } },
    ];
    if (severity || source) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `*${severity || 'info'}* · ${source || 'alert'}` }] });
    }
    const result = await post(url, { text: `${title}\n${message}`, blocks, attachments: [{ color: severity === 'critical' ? 'danger' : severity === 'high' ? 'warning' : 'good' }] }, {}, ctx);
    if (result?.raw?.trim() !== 'ok') throw new Error('Slack acceptance could not be verified');
    return { accepted: true };
  },

  // Discord webhook
  async discord({ title, message, eventId, severity, source }, cfg, ctx) {
    if (!cfg.url_secret) throw new Error('Discord requires an Auth URL reference');
    if (ctx.dry) return { dry: true };
    const url = await need(cfg, 'url_secret', ctx.cwd, 'discord');
    const color = severity === 'critical' ? 0xe74c3c : severity === 'high' ? 0xe67e22 : 0x3498db;
    const embed = { title, description: message, color, timestamp: new Date().toISOString(), footer: { text: `${severity || 'info'} · ${source || 'alert'}` } };
    const target = new URL(url);
    target.searchParams.set('wait', 'true');
    const receipt = await post(target.href, { content: `**${title}**`, embeds: [embed], allowed_mentions: { parse: [] } }, {}, ctx);
    if (!receipt?.id) throw new Error('Discord acceptance could not be verified');
    return { accepted: true };
  },

  // Telegram Bot API. Recipients and credentials come from config exactly like the other
  // adapters (key_secret TELEGRAM_BOT_TOKEN, to secret:TELEGRAM_ALLOWED_USERS); nothing is hardcoded.
  async telegram({ title, message, eventId, severity, source, decision, incidentId }, cfg, ctx) {
    const chat = String(await need(cfg, 'to', ctx.cwd, 'telegram'));
    if (decision && !privateTelegramId(chat)) throw new Error('Telegram decisions require a private operator chat');
    if (ctx.dry) return { dry: true, to: chat };
    const token = await need(cfg, 'key_secret', ctx.cwd, 'telegram');
    const text = `${title}\n\n${message}${severity || source ? `\n\n(${severity || 'info'} · ${source || 'alert'})` : ''}`;
    const body = { chat_id: chat, text, disable_notification: cfg.silent === true };
    if (decision) body.reply_markup = { force_reply: true };
    // HTML is used by the callers that send links; plain text parses fine either way, so it is only
    // set when the config asks for it.
    if (cfg.parse_mode) body.parse_mode = cfg.parse_mode;
    const r = await post(`https://api.telegram.org/bot${token}/sendMessage`, body, {}, ctx);
    if (!r?.ok || !r?.result?.message_id) throw new Error('Telegram acceptance could not be verified');
    if (decision) {
      const botId = String(r.result.from?.id);
      if (!privateTelegramId(botId) || String(r.result.chat?.id) !== chat) throw new Error('Telegram decision delivery could not be correlated');
      updateDecisions(chat, state => {
        state.messages[r.result.message_id] = { incidentId, source, eventId, severity, botId,
          expiresAt: Date.now() + DECISION_TTL_MS };
      });
    }
    return { accepted: true, provider_id: r.result.message_id };
  },

  async webpush(alert, cfg, ctx) {
    const { sendWebPush } = await import('./webpush.mjs');
    return sendWebPush(alert, cfg, ctx);
  },

  async webhook({ title, message, eventId, severity, source }, cfg, ctx) {
    if (!cfg.url_secret) throw new Error('Webhook requires an Auth URL reference');
    if (ctx.dry) return { dry: true };
    const url = await need(cfg, 'url_secret', ctx.cwd, 'webhook');
    await post(url, { title, message, event_id: eventId, severity, source }, {}, ctx);
    return { accepted: true };
  },

  async github({ title, message }, cfg, ctx) {
    const repo = cfg.repo;
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('github: expected repo (owner/name)');
    if (ctx.dry) return { dry: true, repo };
    const token = await need(cfg, 'key_secret', ctx.cwd, 'github');
    const r = await post(`https://api.github.com/repos/${repo}/issues`, { title, body: message, labels: cfg.labels || [] }, {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
    }, ctx);
    if (!Number.isSafeInteger(r?.number) || r.number < 1) throw new Error('Issue creation could not be verified');
    return { accepted: true, provider_id: r.number };
  },
};

function inQuietHours(spec, now = new Date()) {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(spec || '');
  if (!m) return false;
  const [s, e, h] = [Number(m[1]), Number(m[2]), now.getHours()];
  return s <= e ? h >= s && h < e : h >= s || h < e;
}

async function reserve(eventId, channel, source = '') {
  const hash = crypto.createHash('sha256').update(JSON.stringify([source, eventId, channel])).digest('hex');
  const record = new PluginStateStore(path.join(HOME_DIR, 'reservations', `${hash}.json`), 'operator-alerts');
  const existing = record.read(null);
  if (existing?.status === 'accepted' && existing.source === source) return { status: 'duplicate' };
  if (existing && existing.status !== 'retryable') return { status: 'pending', error: 'Prior submission requires reconciliation' };
  const legacyHash = crypto.createHash('sha256').update(JSON.stringify([eventId, channel])).digest('hex');
  if (legacyHash !== hash) {
    const legacy = new PluginStateStore(path.join(HOME_DIR, 'reservations', `${legacyHash}.json`), 'operator-alerts').read(null);
    if (legacy?.status === 'accepted') return { status: 'duplicate' };
    if (legacy && legacy.status !== 'retryable') return { status: 'pending', error: 'Prior submission requires reconciliation' };
  }
  try {
    await record.writeInProcess({ eventId, source, channel, status: 'reserved' });
  } catch (error) {
    if (String(error.message).includes('version conflict')) return { status: 'pending', error: 'Another submission reserved this event' };
    throw error;
  }
  return { record };
}

function logMarkdown(title, message, results, severity, source) {
  return history.appendInProcess({ timestamp: new Date().toISOString(), title, message, results, severity, source });
}

/** Unforgeable in-process marker used by watch.mjs to bind verified operational watch alerts. */
export const WATCH_ORIGIN = Symbol('operator-alerts.watch-origin');

export async function sendNotification(opts) {
  const {
    channels = null, eventId: rawEventId, incidentUrl: suppliedIncidentUrl = null, severity = 'info', source: rawSource = '',
    dry = false, quietHours = null, cwd = process.cwd(), config = null, respond = true, sourceContext: provided,
    trustedOrigin = null,
  } = opts;
  const source = ownerId(safeAlertText(rawSource, 120)) || '';
  const eventId = typeof rawEventId === 'string' && rawEventId
    ? /^[\w.:-]{1,256}$/.test(rawEventId) && safeAlertText(rawEventId, 256) === rawEventId
      ? rawEventId : 'event-' + crypto.createHash('sha256').update(rawEventId).digest('hex')
    : null;
  if (opts.decision != null && (typeof opts.decision !== 'string' || !opts.decision.trim() || opts.decision.length > 500 || !eventId || !source)) {
    throw new Error('A decision alert requires a question of at most 500 characters, a stable event ID and an owner source');
  }
  const title = safeAlertText(opts.title, 200);
  const message = safeAlertText(opts.message, 2000);
  const decision = opts.decision == null ? null : safeAlertText(opts.decision, 500);
  const input = { source: source || safeAlertText(rawSource, 120), eventId, title };
  let context;
  try { context = captureSourceContext(input, provided); }
  catch { context = { ...captureSourceContext(input, provided, { plugins: [], projects: [] }), registryUnavailable: true }; }
  if (source === 'automations') context = await attachScheduledOrigin(context, eventId);
  if (trustedOrigin === WATCH_ORIGIN && source && eventId?.startsWith('watch:')) {
    context = { ...context, origin: { verified: true, binding: 'operational-watch', source } };
  }
  const owner = ownerId(context.scheduled?.component || source);
  const sourceUrl = producerUrl(suppliedIncidentUrl);
  const fullMessage = decision ? `${message}\n\nDecision needed: ${decision}` : message;
  let incident = null;
  const incidentId = incidentIdentity(source, eventId);
  if (!dry) {
    incident = await persistIncident({
      id: incidentId, title, message: fullMessage, source: ownerId(source) || '', severity, eventId,
      createdAt: new Date().toISOString(), reviewedAt: null, sourceUrl, sourceContext: context,
    });
  }
  if (isUsageSignal(source, eventId, title) && !decision) {
    const row = { channel: 'internal', event_id: eventId, ...(!dry ? { incident_id: incidentId } : {}), source, at: new Date().toISOString(),
      status: 'suppressed', reason: 'no-operator-decision' };
    if (!dry) {
      const recorded = eventId && readNotificationLedger().some(entry =>
        entry.channel === 'internal' && entry.event_id === eventId && entry.source === source);
      if (!recorded) await ledger.appendInProcess({ ...row, owner, title, message, severity });
    }
    return [{ ...row, ...(dry ? { dry: true } : {}) }];
  }
  const cfg = config || loadConfig(cwd);
  const configured = Object.keys(cfg);
  const resolvedChannels = channels === null ? (configured.length ? configured : ['os']) : channels;
  if (!Array.isArray(resolvedChannels) || !resolvedChannels.length) throw new Error('Select at least one notification channel');
  const priorRows = dry ? [] : readNotificationLedger();
  if (!dry) history.read([]); // Resolve persistence before any external submission.
  const dispatchTitle = safeAlertText(incident?.title || title, 200);
  const dispatchMessage = safeAlertText(incident?.message || fullMessage, 2500);
  const dispatchSeverity = incident?.severity || severity;
  const dispatchContext = incident?.sourceContext || context;
  const dispatchUrl = incident ? retainedSourceUrl(incident.sourceUrl) : sourceUrl;
  const critical = dispatchSeverity === 'critical' || dispatchSeverity === 'high';
  const quiet = !critical && inQuietHours(quietHours);
  const results = [];
  for (const channel of new Set(resolvedChannels)) {
    const base = { channel, event_id: eventId, ...(!dry ? { incident_id: incidentId } : {}), source, at: new Date().toISOString() };
    if (!Object.hasOwn(ADAPTERS, channel)) { results.push({ ...base, status: 'failed', error: 'Notification channel is unavailable' }); continue; }
    if (quiet && channel !== 'os') { results.push({ ...base, status: 'suppressed', reason: 'quiet-hours' }); continue; }
    if (eventId && priorRows.some(row => row.channel === channel && row.status === 'accepted' &&
        (row.incident_id ? row.incident_id === incidentId : row.event_id === eventId &&
          (row.source === source || (row.source == null && (row.owner === owner || (!row.owner && !owner))))))) {
      results.push({ ...base, status: 'duplicate' });
      continue;
    }
    const reservation = !dry && eventId ? await reserve(eventId, channel, source) : {};
    if (reservation.status) { results.push({ ...base, ...reservation }); continue; }
    const ctx = { dry, cwd, source, attempted: false };
    let row;
    try {
      const channelConfig = cfg[channel] || {};
      const operatorMessage = formatDeliveryMessage({ title: dispatchTitle, message: dispatchMessage, context: dispatchContext,
        sourceUrl: dispatchUrl, incidentId, channel, config: channelConfig });
      const r = await ADAPTERS[channel]({ title: channel === 'slack' ? dispatchTitle.slice(0, 150) : dispatchTitle,
        message: operatorMessage, eventId, severity: dispatchSeverity, source, decision, incidentId }, channelConfig, ctx);
      row = { ...base, status: dry ? 'dry-run' : 'accepted', ...r };
    } catch (e) {
      row = { ...base, status: 'failed', error: safeAlertText(e.message || e, 500) };
      if (ctx.attempted) row.outcome = 'unknown';
    }
    results.push(row);
    if (!dry) {
      try {
        await reservation.record?.writeInProcess({
          eventId, source, channel,
          status: row.accepted ? 'accepted' : ctx.attempted ? 'unknown' : 'retryable',
          ...(row.provider_id ? { providerId: row.provider_id } : {}),
        });
        await ledger.appendInProcess({ ...row, owner });
      } catch {
        row.persistence = 'unverified';
      }
    }
  }
  if (!dry && results.some(row => row.status === 'accepted')) {
    try { await logMarkdown(dispatchTitle, dispatchMessage, results, dispatchSeverity, source); }
    catch { for (const row of results.filter(item => item.accepted)) row.persistence = 'unverified'; }
  }
  // A pressure sender can retry after delivery succeeded but before the response was recorded.
  // The responder verifies and deduplicates the episode independently of delivery.
  if (respond && !decision && (pressureEvent({ source, eventId }) || results.some(row => row.status !== 'duplicate'))) {
    const { respondToAlert } = await import('./responder.mjs');
    const response = await respondToAlert({ title: dispatchTitle, message: dispatchMessage, eventId, severity: dispatchSeverity,
      source, ...(dry ? {} : { incidentId }), sourceContext: dispatchContext, sourceUrl: dispatchUrl,
      at: incident?.createdAt }, { dry });
    Object.defineProperty(results, 'response', { value: response, enumerable: false });
  }
  if (dry) Object.defineProperty(results, 'sourceContext', { value: context, enumerable: false });
  return results;
}

const receiptStates = new Set(['accepted', 'failed', 'pending', 'duplicate', 'suppressed']);
const isDeliveryReceipt = row => row && Object.hasOwn(ADAPTERS, row.channel) &&
  receiptStates.has(row.status) && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at));
// Ledger positions are stable across appends and distinguish receipts with identical public evidence.
const receiptReference = (row, index) => crypto.createHash('sha256')
  .update(JSON.stringify([index, row.channel, row.status, row.at, row.outcome === 'unknown']))
  .digest('hex');
const acknowledgementStore = receipt => new PluginStateStore(
  path.join(HOME_DIR, `acknowledgements/${receipt}.json`), 'operator-alerts',
);

export function acknowledgeReceipt(receipt) {
  if (typeof receipt !== 'string' || !/^[a-f0-9]{64}$/.test(receipt) ||
      !readNotificationLedger().findLast((row, index) => isDeliveryReceipt(row) && receiptReference(row, index) === receipt)) {
    throw new Error('Unknown alert receipt.');
  }
  const store = acknowledgementStore(receipt);
  const existing = store.read(null);
  if (existing) return existing;
  const result = { receipt, acknowledgedAt: new Date().toISOString() };
  try {
    store.write(result);
    return result;
  } catch (error) {
    if (!error.message.includes('version conflict')) throw error;
    const concurrent = store.read(null);
    if (!concurrent) throw error;
    return concurrent;
  }
}

/** Browser-safe evidence from the same configuration, ledger and dry-run path as the CLI. */
export async function notificationStatus(config, { check = false, plugin, watch = false } = {}) {
  if (plugin !== undefined && !ownerId(plugin)) throw new Error('Invalid plugin identifier.');
  const configuredChannels = Object.keys(config).sort();
  const attributedOwner = row => ownerId(row?.owner || row?.source);
  const receipts = readNotificationLedger();
  const matching = receipts.map((row, index) => ({ row, index }))
    .filter(({ row }) => (!plugin || attributedOwner(row) === plugin) && (!watch || isDeliveryReceipt(row)));
  const recentReceipts = matching.slice(-12).reverse().flatMap(({ row, index }) => {
    if (!row || typeof row.channel !== 'string' || (row.channel !== 'internal' && !Object.hasOwn(ADAPTERS, row.channel)) ||
        !receiptStates.has(row.status) || typeof row.at !== 'string') return [];
    const timestamp = Date.parse(row.at);
    if (!Number.isFinite(timestamp)) return [];
    const receipt = watch ? receiptReference(row, index) : null;
    return [{
      channel: row.channel,
      status: row.status,
      at: new Date(timestamp).toISOString(),
      ...(attributedOwner(row) ? { owner: attributedOwner(row) } : {}),
      ...(row.outcome === 'unknown' ? { outcome: 'unknown' } : {}),
      ...(watch ? { receipt, acknowledgedAt: acknowledgementStore(receipt).read(null)?.acknowledgedAt ?? null } : {}),
    }];
  });
  const result = { ok: true, authOwner: 'auth', configuredChannels, recentReceipts,
    ...(plugin ? { plugin, coverage: recentReceipts.length ? 'observed' : 'unobserved' } : {}) };
  if (check) {
    const checks = configuredChannels.length ? await sendNotification({
      title: 'Route readiness', message: 'Local dry run', channels: configuredChannels, config, dry: true,
    }) : [];
    result.channelChecks = checks.map(({ channel, status }) => ({ channel, status }));
  }
  return result;
}
