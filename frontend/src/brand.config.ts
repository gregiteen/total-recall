/**
 * Canonical single-source brand identity for the web and PWA surface.
 * Decoupled from the underlying CLI binary (`total-recall`) and domain name
 * so renaming or switching domains requires editing only this file (or running
 * `total-recall brand-sync set --name <brand> --domain <domain>`).
 */
export const BRAND = {
  id: 'present',
  wordmark: 'present',
  displayName: 'Present',
  domain: '',
  cliCommand: 'present',
  tagline: 'Current awareness, portable SSSS memory, and compiled CLI actions across every device and AI tool.',
  assets: {
    lockupDark: '/brand/present-lockup-dark.svg',
    lockupLight: '/brand/present-lockup-light.svg',
    markDark: '/brand/present-mark-dark.svg',
    markLight: '/brand/present-mark-light.svg',
  },
  theme: {
    surfaceLight: '#ffffff',
    surfaceDark: '#09090b',
    inkLight: '#111113',
    inkDark: '#f4f4f5',
    borderLight: '#e2e8f0',
    borderDark: '#27272a',
  },
} as const;
