/** Choose the configuration profile for a managed stage. */
export function routingProfileName(role) {
  const name = String(role ?? '').toLowerCase();
  if (name === 'repair') return 'repair';
  if (['review', 'reviewer', 'verifier'].includes(name)) return 'review';
  return 'default';
}

export function roleModelRefusal(harness, model, role, profiles) {
  const profile = routingProfileName(role);
  if (profile === 'default' || harness === undefined) return null;
  const pairs = profiles[profile];
  if (!pairs?.length) return `Configure the ${profile} routing profile before running this role.`;
  return pairs.some(pair => pair.harness === harness && pair.model === model)
    ? null : `The exact harness and model are outside the configured ${profile} routing profile.`;
}
