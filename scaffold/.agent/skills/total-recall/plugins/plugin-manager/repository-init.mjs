// Plugin Manager owns creation intent; Core owns the scaffold and GitHub adapter.
export function supportsManagedLifecycle(help) {
  return typeof help === 'string' && /--managed-lifecycle\s+Require complete SSSS, Project Manager and quality provisioning/.test(help);
}

export function creationArgs(args) {
  if (!args.length || args.includes('--help') || args.includes('-h')) return args.slice();
  const local = args.includes('--local-only');
  if (local && (args.includes('--github') || args.includes('--public'))) {
    throw new Error('--local-only cannot be combined with --github or --public');
  }
  const forwarded = args.filter(arg => arg !== '--local-only' && arg !== '--managed-lifecycle');
  forwarded.push('--managed-lifecycle');
  if (!local && !forwarded.includes('--github')) forwarded.push('--github');
  return forwarded;
}
