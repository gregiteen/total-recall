import { spawnSync } from 'node:child_process';

// Node's rename cannot replace an existing nonempty directory. Use the filesystem's
// exchange primitive so both the npm path and its existing bin links stay valid.
const EXCHANGE_DIRECTORIES = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
src, dst = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    swap = libc.renamex_np
    swap.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    status = swap(src, dst, 2)  # RENAME_SWAP
elif sys.platform.startswith('linux'):
    swap = libc.renameat2
    swap.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    status = swap(-100, src, -100, dst, 2)  # AT_FDCWD, RENAME_EXCHANGE
else:
    raise RuntimeError('atomic directory exchange is unavailable on this platform')
if status != 0:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))`;

export function exchangeDirectories(a, b) {
  const result = spawnSync('python3', ['-I', '-c', EXCHANGE_DIRECTORIES, a, b], { encoding: 'utf8', timeout: 15_000 });
  if (result.status !== 0) throw new Error(`Atomic directory exchange failed: ${result.error?.message || result.stderr?.trim() || result.signal || 'unknown failure'}`);
}

