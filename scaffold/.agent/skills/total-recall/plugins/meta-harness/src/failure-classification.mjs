/** Shared failure classification for the portable worker and native session adapters. */
export function parseResetTime(text, now = new Date()) {
  const input = String(text || '');
  const iso = input.match(/(?:resets?(?: at)?|try again at)\s*(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d))/i);
  if (iso) {
    const date = new Date(iso[1]);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const span = input.match(/resets? in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i);
  if (span && (span[1] || span[2] || span[3])) return new Date(now.getTime() + ((+span[1] || 0) * 3600 + (+span[2] || 0) * 60 + (+span[3] || 0)) * 1000).toISOString();
  const dated = input.match(/(?:try again at|resets)\s+([A-Z][a-z]{2,8})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}),?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (dated) {
    const at = new Date(`${dated[1]} ${dated[2]}, ${dated[3]} ${dated[4]}:${dated[5] || '00'} ${dated[6]}`);
    if (!Number.isNaN(at.getTime())) return at.toISOString();
  }
  const clock = input.match(/(?:try again at|resets)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([\w/+.-]+)\))?/i);
  if (clock) {
    const hour = (+clock[1] % 12) + (/pm/i.test(clock[3]) ? 12 : 0);
    const minute = +clock[2] || 0;
    if (+clock[1] < 1 || +clock[1] > 12 || minute > 59) return null;
    if (clock[4]) {
      let time;
      try { time = new Intl.DateTimeFormat('en-GB', { timeZone: clock[4], hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
      catch { return null; }
      const target = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      const first = (Math.floor(now.getTime() / 60000) + 1) * 60000;
      for (let candidate = first; candidate < first + 48 * 3600_000; candidate += 60000) {
        if (time.format(candidate) === target) return new Date(candidate).toISOString();
      }
      return null;
    }
    const at = new Date(now); at.setSeconds(0, 0);
    at.setHours(hour, minute);
    if (at <= now) at.setDate(at.getDate() + 1);
    return at.toISOString();
  }
  return null;
}

export function classifyFailure(message, now) {
  const text = String(message || '');
  if (/resource_exhausted|quota|usage limit|rate.?limit|too many requests|\b429\b|out of (?:credits|extra usage|usage credits)|hit your (?:\d+[- ](?:hour|day|week) )?limit|insufficient credits|credit balance (?:is )?too low|credit_balance_exhausted|session limit|requires more credits|can only afford|\b402\b/i.test(text)) {
    return { failureKind: 'quota', resetsAt: parseResetTime(text, now) };
  }
  if (/not logged in|not authenticated|unauthenticated|please (log|sign) in|run ['"`]?[\w.-]+['"`]? to (log|sign) in|failed to authenticate|authentication required|authentication failed|\b(?:login|oauth (?:session|token)|access token) (?:has )?(?:expired|been revoked)\b|oauth (?:session|token).*(?:invalid|revoked|expired)|organization has disabled.*subscription|disabled .*subscription access|subscription access (?:is |has been )?disabled|subscription (?:has )?(?:expired|been (?:disabled|revoked|cancelled))|invalid_grant|authentication_error|\b401\b|invalid api key|missing_credential|no api key/i.test(text)) return { failureKind: 'auth' };
  return { failureKind: 'agent' };
}

/** Classify the structured quota fields of a native Claude frame. */
export function classifyNativeFailure(event, now = new Date()) {
  if (!event || typeof event !== 'object') return { failureKind: 'agent' };
  if (event.type === 'rate_limit_event') {
    const info = event.rate_limit_info;
    if (info?.status !== 'rejected') return { failureKind: 'agent' };
    const reset = Number.isFinite(info.resetsAt) ? new Date(info.resetsAt * 1000) : null;
    return { failureKind: 'quota', resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null };
  }
  const error = event.error;
  const labels = [event.code, event.subtype, event.error_type, event.error_code,
    error && typeof error === 'object' ? error.type : null,
    error && typeof error === 'object' ? error.code : null,
    typeof error === 'string' ? error : null].filter(value => typeof value === 'string');
  const explicitLimit = labels.some(value => /^(?:rate_limit(?:_error|_exceeded)?|session_limit|usage_limit|resource_exhausted)$/i.test(value.trim()));
  const status = Number(event.error_status ?? event.status ?? (error && typeof error === 'object' ? error.status : NaN));
  const nativeRateLimit = explicitLimit || status === 429;
  if (!nativeRateLimit) return { failureKind: 'agent' };

  const explicitReset = [event.resetsAt, event.resetAt, event.reset_at, event.reset_time,
    error && typeof error === 'object' ? error.resetsAt : null,
    error && typeof error === 'object' ? error.reset_at : null].find(value =>
    typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value)));
  const resetText = [event.message, error?.message, ...labels].filter(value => typeof value === 'string').join(' ');
  return { failureKind: 'quota', resetsAt: explicitReset ? new Date(explicitReset).toISOString() : parseResetTime(resetText, now) };
}
