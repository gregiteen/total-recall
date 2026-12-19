import { gitText, helpOnly, invocation, prospectiveCommit } from './_support.mjs';

/**
 * A Project Manager document: one of the five-document suite files under
 * `docs/projects/<state>/<PROJECT>/` (AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN,
 * PROJECT_TRACKER). The same rule holds for every repository and every harness,
 * because this guard runs inside the git plugin that owns every commit.
 */
export function isProjectDocPath(target) {
  const norm = String(target || '').replace(/\\/g, '/');
  if (!/(?:^|\/)docs\/projects\/(?:in-progress|planned|completed|archived)\/[^/]+\/[^/]+\.md$/i.test(norm)) return false;
  return /(?:^|[\/_])(?:PROJECT_)?(?:AUDIT|PRD|ARCHITECTURE|DEVELOPMENT_PLAN|DEV_PLAN|TRACKER)\.md$/i.test(norm);
}

/**
 * Documentation guard: a commit that changes code but leaves the owning project's
 * documents untouched is refused. The project documents are what agents read first
 * and update when behavior, contracts, or architecture change; this is the commit-
 * time half of that rule.
 *
 * A changed file is a "code" change when it is not one of the Project Manager
 * documents and not documentation that the project itself keeps (AGENTS.md,
 * CLAUDE.md, README.md, docs/ outside docs/projects). A commit that only touches
 * docs passes, and a commit that touches both code and a project doc passes.
 *
 * The repository must already have a project document suite; a repository with no
 * docs/projects suite is not held to this rule (it has nothing to update).
 */
export function checkDocs(args, ctx) {
  const call = invocation(args, ctx);
  if (call.command !== 'commit' || helpOnly(args)) return;
  let prospective;
  try {
    prospective = prospectiveCommit(call.ctx, call.args);
    call.ctx = prospective.ctx;
    const changed = gitText(call.ctx, ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z', '--']).split('\0').filter(Boolean);
    if (!changed.length) return;
    let docSuite = [];
    try {
      docSuite = [...new Set(
        gitText(call.ctx, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'docs/projects']).split('\n').filter(Boolean)
      )];
    } catch { /* no HEAD yet or no docs tree; fall back to the changed set only */ }
    const hasSuite = changed.some(isProjectDocPath) || docSuite.some(isProjectDocPath);
    if (!hasSuite) return;
    const touchesProjectDoc = changed.some(isProjectDocPath);
    const codeChanges = changed.filter(file => !isProjectDocPath(file));
    if (touchesProjectDoc || !codeChanges.length) return;
    return {
      refuse: `Project documents were not updated: this commit changes code (${codeChanges.slice(0, 5).join(', ')}${codeChanges.length > 5 ? `, and ${codeChanges.length - 5} more` : ''}) but no Project Manager document under docs/projects/<state>/<PROJECT>/ (AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN, PROJECT_TRACKER). Update the owning project's documents, then commit again.`,
    };
  } catch (error) {
    return { refuse: `Documentation guard could not complete: ${error.message}` };
  } finally { prospective?.cleanup(); }
}

export const guards = [{ name: 'docs', before: checkDocs }];
