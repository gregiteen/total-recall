import crypto from 'node:crypto';
import { hostSecretsBrainDir } from './host-secrets-store.mjs';
import { loadSecretsSync } from './secrets-gateway.mjs';

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_CHALLENGES = 12;
const MAX_VERIFY_ATTEMPTS = 5;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : '';
}

export function normalizePhone(raw) {
  if (typeof raw !== 'string') return '';
  const digits = raw.replace(/[^\d+]/g, '');
  if (/^\+[1-9]\d{7,14}$/.test(digits)) return digits;
  const bare = digits.replace(/\D/g, '');
  if (bare.length === 10) return `+1${bare}`;
  if (bare.length === 11 && bare.startsWith('1')) return `+${bare}`;
  return '';
}

export function maskEmail(email) {
  const clean = normalizeEmail(email);
  if (!clean) return null;
  const [local, domain] = clean.split('@');
  const head = local.slice(0, 2);
  return `${head}${'*'.repeat(Math.max(2, Math.min(6, local.length - head.length)))}@${domain}`;
}

export function maskPhone(phone) {
  const clean = normalizePhone(phone);
  if (!clean) return null;
  return `${clean.slice(0, 3)}•••${clean.slice(-4)}`;
}

function splitList(val) {
  if (Array.isArray(val)) return val.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof val === 'string') return val.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function firstNonEmpty(secrets, keys) {
  for (const key of keys) {
    const val = secrets?.[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function sanitizeNextPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return '/';
  return raw;
}

export function createPasswordlessAuth({
  authBrainDir = hostSecretsBrainDir(),
  loadSecurityConfig,
  loadSecrets = () => loadSecretsSync(authBrainDir),
  fetchImpl = globalThis.fetch,
  logger,
} = {}) {
  const challenges = new Map();
  let cachedTelnyxFrom = '';

  function pruneExpired() {
    const now = Date.now();
    for (const [id, entry] of challenges.entries()) {
      if (entry.expiresAt <= now || entry.attempts >= MAX_VERIFY_ATTEMPTS) {
        challenges.delete(id);
      }
    }
    while (challenges.size > MAX_ACTIVE_CHALLENGES) {
      const oldestKey = challenges.keys().next().value;
      if (!oldestKey) break;
      challenges.delete(oldestKey);
    }
  }

  function resolveRecoveryTargets() {
    const config = (typeof loadSecurityConfig === 'function' ? loadSecurityConfig() : {}) || {};
    let secrets = {};
    try {
      secrets = loadSecrets() || {};
    } catch {
      secrets = {};
    }

    const emailCandidates = [
      ...splitList(config.dashboard?.recovery_emails),
      ...splitList(secrets.AUTH_RECOVERY_EMAIL),
      ...splitList(secrets.GOOGLE_ALLOWED_EMAILS),
      ...splitList(secrets.OPERATOR_EMAIL),
      ...splitList(secrets.JSN_NOTIFY_OPERATOR_EMAIL),
      ...splitList(secrets.PORTFOLIO_WEBMAIL_EMAIL),
    ]
      .map(normalizeEmail)
      .filter(Boolean);

    const phoneCandidates = [
      ...splitList(config.dashboard?.recovery_phones),
      ...splitList(secrets.AUTH_RECOVERY_PHONE),
      ...splitList(secrets.OPERATOR_PHONE),
      ...splitList(secrets.JSN_NOTIFY_OPERATOR_PHONE),
    ]
      .map(normalizePhone)
      .filter(Boolean);

    const allowedEmails = [...new Set(emailCandidates)];
    const allowedPhones = [...new Set(phoneCandidates)];

    const smtp2goKey = firstNonEmpty(secrets, [
      'AUTH_SMTP2GO_API_KEY',
      'SMTP2GO_API_KEY',
      'DEVELOPER_SMTP2GO_API_KEY',
    ]);
    const senderEmail = normalizeEmail(
      config.dashboard?.recovery_sender_email ||
        firstNonEmpty(secrets, ['AUTH_RECOVERY_SENDER', 'SMTP2GO_SENDER_EMAIL', 'PORTFOLIO_WEBMAIL_EMAIL']) ||
        allowedEmails[0] ||
        '',
    );

    const telnyxKey = firstNonEmpty(secrets, [
      'AUTH_TELNYX_API_KEY',
      'DEVELOPER_TELNYX_API_KEY',
      'TELNYX_API_KEY',
    ]);
    const telnyxFrom = normalizePhone(
      config.dashboard?.recovery_sender_phone ||
        firstNonEmpty(secrets, ['AUTH_TELNYX_FROM', 'TELNYX_FROM_NUMBER']),
    );
    const telnyxMessagingProfileId = firstNonEmpty(secrets, [
      'AUTH_TELNYX_MESSAGING_PROFILE_ID',
      'DEVELOPER_TELNYX_MESSAGING_PROFILE_ID',
      'TELNYX_MESSAGING_PROFILE_ID',
    ]);

    return {
      allowedEmails,
      allowedPhones,
      smtp2goKey,
      senderEmail,
      telnyxKey,
      telnyxFrom,
      telnyxMessagingProfileId,
    };
  }

  function status() {
    const targets = resolveRecoveryTargets();
    const emailReady = Boolean(targets.smtp2goKey && targets.senderEmail && targets.allowedEmails.length > 0);
    const smsReady = Boolean(targets.telnyxKey && targets.allowedPhones.length > 0);
    return {
      enabled: emailReady || smsReady,
      email: emailReady,
      sms: smsReady,
      masked_email: targets.allowedEmails[0] ? maskEmail(targets.allowedEmails[0]) : null,
      masked_phone: targets.allowedPhones[0] ? maskPhone(targets.allowedPhones[0]) : null,
    };
  }

  async function resolveTelnyxSender(targets) {
    if (targets.telnyxFrom) return { from: targets.telnyxFrom };
    if (targets.telnyxMessagingProfileId) {
      return { messaging_profile_id: targets.telnyxMessagingProfileId };
    }
    if (cachedTelnyxFrom) return { from: cachedTelnyxFrom };

    const endpoint = `https://${'api.telnyx.com'}/v2/phone_numbers?page[size]=5`;
    const res = await fetchImpl(endpoint, {
      headers: {
        Authorization: `Bearer ${targets.telnyxKey}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`SMS sender lookup failed (HTTP ${res.status})`);
    }
    const body = await res.json().catch(() => ({}));
    const firstPhone = (body?.data || [])
      .map((item) => normalizePhone(item?.phone_number || ''))
      .find(Boolean);
    if (!firstPhone) {
      throw new Error('No outbound SMS number is configured in Auth');
    }
    cachedTelnyxFrom = firstPhone;
    return { from: firstPhone };
  }

  async function sendEmailChallenge({ to, code, magicUrl, targets }) {
    const endpoint = `https://${'api.smtp2go.com'}/v3/email/send`;
    const subject = `Your Total Recall sign-in code: ${code}`;
    const textBody = [
      `Your Total Recall sign-in & recovery code is: ${code}`,
      '',
      `One-tap magic link (valid for 10 minutes):`,
      magicUrl,
      '',
      'If you did not request this sign-in, you can ignore this message.',
    ].join('\n');
    const htmlBody = [
      '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#0b1220;color:#f8fafc;border-radius:16px;border:1px solid #1e293b">',
      '<h2 style="margin:0 0 8px;font-size:20px;color:#f8fafc">Total Recall Sign-In</h2>',
      '<p style="margin:0 0 16px;color:#94a3b8;font-size:14px">Enter this 6-digit verification code or tap the magic link below (expires in 10 minutes):</p>',
      `<div style="font-size:32px;font-weight:700;letter-spacing:0.22em;padding:16px;text-align:center;background:#070d1a;border:1px solid #38bdf8;border-radius:12px;color:#f8fafc;margin-bottom:18px">${code}</div>`,
      `<a href="${magicUrl}" style="display:block;text-align:center;padding:12px 18px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:600;font-size:14px">Sign In to Total Recall</a>`,
      '</div>',
    ].join('');

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        api_key: targets.smtp2goKey,
        to: [to],
        sender: targets.senderEmail,
        subject,
        text_body: textBody,
        html_body: htmlBody,
      }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || payload?.data?.failed > 0) {
      throw new Error(payload?.data?.error || `Email delivery failed (HTTP ${res.status})`);
    }
  }

  async function sendSmsChallenge({ to, code, magicUrl, targets }) {
    const senderFields = await resolveTelnyxSender(targets);
    const endpoint = `https://${'api.telnyx.com'}/v2/messages`;
    const text = `Total Recall code: ${code}\nSign in: ${magicUrl}`;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${targets.telnyxKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ...senderFields,
        to,
        text,
      }),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const detail = payload?.errors?.[0]?.detail || `HTTP ${res.status}`;
      throw new Error(`SMS delivery failed (${detail})`);
    }
  }

  async function requestChallenge({ channel = 'email', destination = '', baseUrl, nextPath = '/' } = {}) {
    pruneExpired();
    const targets = resolveRecoveryTargets();
    const cleanNext = sanitizeNextPath(nextPath);

    let resolvedChannel = channel === 'sms' ? 'sms' : 'email';
    let targetAddress = '';

    if (resolvedChannel === 'sms') {
      if (!targets.telnyxKey || targets.allowedPhones.length === 0) {
        throw new Error('SMS sign-in is not configured in Auth secrets');
      }
      if (destination && destination.trim()) {
        const candidate = normalizePhone(destination);
        if (!targets.allowedPhones.includes(candidate)) {
          throw new Error('Phone number does not match an authorized operator phone');
        }
        targetAddress = candidate;
      } else {
        targetAddress = targets.allowedPhones[0];
      }
    } else {
      if (!targets.smtp2goKey || !targets.senderEmail || targets.allowedEmails.length === 0) {
        throw new Error('Email sign-in is not configured in Auth secrets');
      }
      if (destination && destination.trim()) {
        const candidate = normalizeEmail(destination);
        if (!targets.allowedEmails.includes(candidate)) {
          throw new Error('Email address does not match an authorized operator email');
        }
        targetAddress = candidate;
      } else {
        targetAddress = targets.allowedEmails[0];
      }
    }

    const challengeId = crypto.randomUUID();
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const magicToken = crypto.randomBytes(24).toString('base64url');
    const origin = String(baseUrl || 'http://localhost:3000').replace(/\/+$/, '');
    const magicUrl = `${origin}/auth/magic?token=${encodeURIComponent(magicToken)}&next=${encodeURIComponent(cleanNext)}`;

    challenges.set(challengeId, {
      id: challengeId,
      channel: resolvedChannel,
      destination: targetAddress,
      codeHash: sha256Hex(code),
      tokenHash: sha256Hex(magicToken),
      nextPath: cleanNext,
      expiresAt: Date.now() + CHALLENGE_TTL_MS,
      attempts: 0,
    });

    try {
      if (resolvedChannel === 'sms') {
        await sendSmsChallenge({ to: targetAddress, code, magicUrl, targets });
      } else {
        await sendEmailChallenge({ to: targetAddress, code, magicUrl, targets });
      }
    } catch (err) {
      challenges.delete(challengeId);
      logger?.warn?.('auth', `Passwordless ${resolvedChannel} delivery failed: ${err.message}`);
      throw err;
    }

    return {
      ok: true,
      challengeId,
      channel: resolvedChannel,
      maskedDestination:
        resolvedChannel === 'sms' ? maskPhone(targetAddress) : maskEmail(targetAddress),
      expiresInSeconds: Math.floor(CHALLENGE_TTL_MS / 1000),
    };
  }

  function verifyCode({ challengeId, code } = {}) {
    pruneExpired();
    const cleanCode = String(code || '').trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      return { ok: false, error: 'Enter a valid 6-digit verification code' };
    }
    const codeDigest = sha256Hex(cleanCode);

    if (challengeId && challenges.has(challengeId)) {
      const entry = challenges.get(challengeId);
      entry.attempts += 1;
      if (timingSafeHexEqual(entry.codeHash, codeDigest)) {
        challenges.delete(challengeId);
        return { ok: true, destination: entry.destination, channel: entry.channel, nextPath: entry.nextPath };
      }
      if (entry.attempts >= MAX_VERIFY_ATTEMPTS) challenges.delete(challengeId);
      return { ok: false, error: 'Invalid or expired verification code' };
    }

    // Fallback when challengeId was omitted (e.g. user refreshed page before entering code)
    for (const [id, entry] of challenges.entries()) {
      entry.attempts += 1;
      if (timingSafeHexEqual(entry.codeHash, codeDigest)) {
        challenges.delete(id);
        return { ok: true, destination: entry.destination, channel: entry.channel, nextPath: entry.nextPath };
      }
      if (entry.attempts >= MAX_VERIFY_ATTEMPTS) challenges.delete(id);
    }

    return { ok: false, error: 'Invalid or expired verification code' };
  }

  function verifyMagicToken(rawToken) {
    pruneExpired();
    if (typeof rawToken !== 'string' || rawToken.length < 16) {
      return { ok: false, error: 'Invalid or expired magic link' };
    }
    const tokenDigest = sha256Hex(rawToken.trim());
    for (const [id, entry] of challenges.entries()) {
      if (timingSafeHexEqual(entry.tokenHash, tokenDigest)) {
        challenges.delete(id);
        return { ok: true, destination: entry.destination, channel: entry.channel, nextPath: entry.nextPath };
      }
    }
    return { ok: false, error: 'Invalid or expired magic link' };
  }

  return {
    status,
    requestChallenge,
    verifyCode,
    verifyMagicToken,
  };
}
