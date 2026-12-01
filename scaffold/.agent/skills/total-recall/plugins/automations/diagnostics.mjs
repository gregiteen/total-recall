const credentialLine = /\b(?:authorization|bearer|password|token|credential|secret|api[-_ ]?key)\b|(?:_KEY|_TOKEN|_SECRET|_PASSWORD)\b|\b(?:sk[-_]|gh[pousr]_|github_pat_|eyJ)[a-z0-9_-]{12,}/i;

export function redactCredentialDiagnostics(output) {
  return output.split('\n')
    .map(line => credentialLine.test(line) ? '[credential diagnostic omitted]' : line)
    .join('\n');
}
