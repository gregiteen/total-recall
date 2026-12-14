/** npm 11 emits an array; npm 12 emits an object keyed by package name. */
export function parseNpmPackInventory(stdout, expectedName) {
  const raw = String(stdout || '').trim();
  // Older npm wrappers can put a notice before the JSON.
  const start = raw.search(/^\s*[\[{]/m);
  if (start === -1) throw new Error('npm pack did not return a JSON inventory');
  const parsed = JSON.parse(raw.slice(start));
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const matches = expectedName ? entries.filter(entry => entry?.name === expectedName) : entries;
  if (matches.length !== 1 || !Array.isArray(matches[0]?.files) || !matches[0].files.length ||
      matches[0].files.some(file => typeof file?.path !== 'string' || !file.path)) {
    throw new Error('npm pack did not return exactly one valid package inventory');
  }
  return matches[0];
}
