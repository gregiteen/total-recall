import { createHash } from 'node:crypto';
import { normalizePageNoteUrl } from './page-note-url.mjs';
import { createPageNote } from './page-notes.mjs';

const ANALYZER = Object.freeze({ kind: 'analyzer', id: 'post-thread-analyzer', label: 'Post-thread analyzer' });
const IDENTIFIER = /^[a-z0-9][a-z0-9._:-]{0,159}$/i;
const RESTRICTED_TEXT = /[<>@\p{Cc}\p{Cf}]|https?:|www[.]|\b(?:password|passwd|bearer|token|(?:recovery|verification|one-time) code|(?:api|private) key)\b|\b[0-9]{6,}\b|\b[a-z0-9_-]{24,}\b/iu;

/**
 * Internal completion adapter. The host resolver must recheck access to the
 * finished source in this workspace, permission to publish, and that its
 * short note is safe to share and contains no verbatim private thread text.
 * The resolver supplies the selected page from trusted metadata. Neither a
 * model response nor a legacy lesson task is a publication grant.
 */
export async function publishPostThreadPageNote(analysisId, { workspace, resolvePublication } = {}) {
  if (typeof analysisId !== 'string' || !IDENTIFIER.test(analysisId)
    || !workspace?.id || typeof resolvePublication !== 'function') {
    return { status: 'skipped', reason: 'missing-publication-context' };
  }

  const { id, brainDir, name } = workspace;
  const publication = await resolvePublication({ analysisId, workspaceId: id, permission: 'page-notes:publish' });
  if (!publication || publication.status !== 'completed' || publication.share !== 'page-notes'
    || publication.analysisId !== analysisId || publication.workspaceId !== id
    || typeof publication.sourceRef !== 'string' || !IDENTIFIER.test(publication.sourceRef)) {
    return { status: 'skipped', reason: 'source-not-authorized' };
  }

  let url;
  try {
    url = normalizePageNoteUrl(publication.selectedPage);
  } catch (error) {
    if (error.status !== 400 && error.status !== 403) throw error;
    return { status: 'skipped', reason: 'ineligible-page' };
  }

  const text = typeof publication.noteText === 'string' ? publication.noteText.trim() : '';
  if (!text || text.length > 240 || RESTRICTED_TEXT.test(text)) {
    return { status: 'skipped', reason: 'unsafe-or-empty-summary' };
  }

  // One note slot per source and page. A replay with different wording still
  // points to the original note, and the private source handle stays local.
  const digest = createHash('sha256').update(JSON.stringify([id, publication.sourceRef, 'page-summary-v1'])).digest('hex');
  const note = await createPageNote({ workspace: { id, brainDir, name }, author: ANALYZER }, { url, text }, { sourceId: `analysis-${digest}` });
  return { status: 'saved', note };
}
