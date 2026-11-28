const restricted = /(^|[.\-_/~])(?:auth|oauth2?|authorize|accounts?|myaccount|log[-_]?in|sign[-_]?in|sso|mfa|passwords?|checkout|payments?|billing|wallet|credentials?|reset|recover(?:y)?|secrets?|tokens?|passkeys?|sign[-_]?up|register|registration)(?=$|[.\-_/~])/i;
const invalid = () => Object.assign(new Error('Use a valid public http or https page URL.'), { status: 400 });
const denied = () => Object.assign(new Error('Page Notes are unavailable on internal, sign-in and payment pages.'), { status: 403 });

export function normalizePageNoteUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value) ||
      /[\u0000-\u0020\u007f\\]/.test(value)) throw invalid();
  let url, pathname;
  try {
    url = new URL(value);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw invalid();
  }
  if (url.username || url.password || /\/\/[^/?#]*@/u.test(value.split(/[?#]/, 1)[0])) throw invalid();
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host) ||
      /\.(?:localhost|local|internal)$/.test(host) || restricted.test(host) ||
      restricted.test(pathname)) throw denied();
  if (/%(?:2f|5c)/i.test(url.pathname) || /[%\\\u0000-\u001f\u007f]/.test(pathname)) throw invalid();
  url.hostname = host;
  url.pathname = url.pathname.replace(/%[0-9a-f]{2}/gi, value => {
    const character = String.fromCharCode(Number.parseInt(value.slice(1), 16));
    return /[A-Za-z0-9._~-]/.test(character) ? character : value.toUpperCase();
  });
  url.search = '';
  url.hash = '';
  if (url.href.length > 2048) throw invalid();
  return url.href;
}
