/** Parse explicit backend endpoints before resolving an origin-bound credential. */
export function credentialOrigin(endpoint) {
  if (typeof endpoint !== 'string' || /[\s\u0000-\u001f\u007f\\]/u.test(endpoint)) return null;

  // URL intentionally repairs inputs such as omitted separators and strips userinfo
  // from an origin. Require an explicit authority before letting it canonicalize.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(endpoint)?.[1];
  if (!authority || /[@%*]/.test(authority) || authority.endsWith(':')) return null;

  try {
    const url = new URL(endpoint);
    const ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (ipv4 && authority.split(':', 1)[0] !== url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}
