import { describe, it, expect } from 'vitest';
import { orderExpandedPath, SYSTEM_PATH_DIRS } from './path-expansion.mjs';

describe('process PATH expansion order (PR-09)', () => {
  const everything = () => true;
  const common = ['/opt/homebrew/bin', '/usr/local/bin', '/home/u/.local/bin', ...SYSTEM_PATH_DIRS];

  it('puts user tool directories before the system defaults on a bare launchd PATH', () => {
    const result = orderExpandedPath(['/usr/bin', '/bin', '/usr/sbin', '/sbin'], common, everything);
    expect(result).toEqual([
      '/opt/homebrew/bin', '/usr/local/bin', '/home/u/.local/bin',
      '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    ]);
    expect(result.indexOf('/opt/homebrew/bin')).toBeLessThan(result.indexOf('/usr/bin'));
  });

  it('leaves a shell PATH that already lists Homebrew first in the same order', () => {
    const shell = ['/opt/homebrew/bin', '/usr/local/bin', '/home/u/.local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
    expect(orderExpandedPath(shell, common, everything)).toEqual(shell);
  });

  it('keeps the caller order and inserts only the missing directories before the first system default', () => {
    const active = ['/custom/bin', '/usr/local/bin', '/usr/bin', '/extra/bin', '/bin'];
    expect(orderExpandedPath(active, common, everything)).toEqual([
      '/custom/bin', '/usr/local/bin', '/opt/homebrew/bin', '/home/u/.local/bin',
      '/usr/bin', '/extra/bin', '/bin', '/usr/sbin', '/sbin',
    ]);
  });

  it('appends at the end when the active PATH has no system default, system defaults last', () => {
    expect(orderExpandedPath(['/custom/bin'], common, everything)).toEqual([
      '/custom/bin', '/opt/homebrew/bin', '/usr/local/bin', '/home/u/.local/bin', ...SYSTEM_PATH_DIRS,
    ]);
    expect(orderExpandedPath([], common, everything)).toEqual(common);
  });

  it('drops duplicates, empty entries and directories that do not exist', () => {
    const exists = dir => dir !== '/usr/local/bin' && dir !== '/gone/bin';
    const result = orderExpandedPath(['/usr/bin', '', '/gone/bin', '/usr/bin', '/bin'], [...common, '/opt/homebrew/bin'], exists);
    expect(result).toEqual(['/opt/homebrew/bin', '/home/u/.local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']);
  });
});
