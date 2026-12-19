import path from 'node:path';
import { FileSystemVfs, VfsConflictError } from '@gregiteen/ssss-cli/vfs';

// All Project Manager writers share the SSSS VFS lock and compare the content
// version before replacing a tracker. A losing writer re-applies its mutation
// to the newest bytes instead of overwriting a successful concurrent entry.
export async function mutateTracker(repoRoot, target, transform, { maxAttempts = 32 } = {}) {
  const vfs = new FileSystemVfs(repoRoot, { createRoot: false });
  const relative = path.relative(vfs.root, target).split(path.sep).join('/');
  if (!relative.startsWith('docs/projects/in-progress/') || !/(?:^|[\/_])(?:PROJECT_)?TRACKER\.md$/i.test(relative)) {
    throw new Error('Tracker mutation requires a canonical active project tracker.');
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await vfs.read(relative);
    if (!current) throw new Error('Project tracker disappeared during mutation.');
    const { next, result } = transform(current.bytes.toString('utf8'));
    try {
      await vfs.writeAtomic(relative, next, { version: current.version });
      return result;
    } catch (error) {
      if (!(error instanceof VfsConflictError)) throw error;
      if (attempt + 1 === maxAttempts) throw new Error('Project tracker is changing concurrently; no update committed.', { cause: error });
    }
  }
}

/** The same CAS write for any of the five project documents (never a rival copy). */
export async function mutateDoc(repoRoot, target, transform, { maxAttempts = 32 } = {}) {
  const vfs = new FileSystemVfs(repoRoot, { createRoot: false });
  const relative = path.relative(vfs.root, target).split(path.sep).join('/');
  if (!relative.startsWith('docs/projects/in-progress/') ||
      !/(?:^|[\/_])(?:AUDIT|PRD|ARCHITECTURE|DEVELOPMENT_PLAN|DEV_PLAN|PROJECT_)?(?:TRACKER\.md|(?:AUDIT|PRD|ARCHITECTURE|DEVELOPMENT_PLAN)\.md)$/i.test(relative)) {
    throw new Error('Project document mutation requires a canonical active project document under docs/projects/in-progress/.');
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const current = await vfs.read(relative);
    if (!current) throw new Error('Project document disappeared during mutation.');
    const { next, result } = transform(current.bytes.toString('utf8'));
    try {
      await vfs.writeAtomic(relative, next, { version: current.version });
      return result;
    } catch (error) {
      if (!(error instanceof VfsConflictError)) throw error;
      if (attempt + 1 === maxAttempts) throw new Error('Project document is changing concurrently; no update committed.', { cause: error });
    }
  }
}
