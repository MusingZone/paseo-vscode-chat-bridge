/**
 * REF resolution per PLAN §3.1:
 * Accepts a full URI, a 1-based index from the last `vsc ls`, an ID prefix,
 * or a case-insensitive title fragment. Ambiguous matches fail non-zero and
 * list every candidate clearly.
 */

import { BridgeError } from './protocol.mjs';
import { formatRefCandidates as formatCandidates } from './format.mjs';

function extractId(uri) {
  if (typeof uri !== 'string') return '';
  const idx = uri.lastIndexOf('/');
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

/**
 * Resolve `ref` against `sessions` (and optional `lastLs` index snapshot).
 * Returns `{ session, chatUri? }`.
 */
export function resolveSessionRef(ref, sessions, lastLs = []) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    throw new BridgeError('Missing chat reference (URI, index from `vsc ls`, ID prefix, or title fragment).', {
      code: 'REF_REQUIRED',
    });
  }
  const q = ref.trim();

  // 1. Exact full session URI
  const exactSession = sessions.find((s) => s.resource === q);
  if (exactSession) return { session: exactSession };

  // 1b. Exact chat URI inside a session
  for (const s of sessions) {
    if (s.defaultChat === q || (s.chats || []).some((c) => c.resource === q)) {
      return { session: s, chatUri: q };
    }
  }

  // 2. 1-based numeric index from the last `vsc ls`
  let missedIndex = null;
  if (/^\d+$/.test(q)) {
    const idx = Number(q);
    if (idx >= 1) {
      const cached = lastLs.find((item) => item.index === idx);
      if (cached) {
        const match = sessions.find((s) => s.resource === cached.resource);
        if (match) return { session: match };
      }
      // Fall back to current live list order if no cache
      if (lastLs.length === 0 && idx <= sessions.length) {
        return { session: sessions[idx - 1] };
      }
      // Remember out-of-range index, but still allow all-digit UUID prefixes or numeric titles
      missedIndex = idx;
    }
  }

  const qLower = q.toLowerCase();

  // 3. Session or chat ID prefix (at least 4 hex/id chars, or exact ID)
  const idPrefixMatches = sessions.filter((s) => {
    const sid = extractId(s.resource).toLowerCase();
    if (sid.startsWith(qLower)) return true;
    return (s.chats || []).some((c) => extractId(c.resource).toLowerCase().startsWith(qLower));
  });
  if (idPrefixMatches.length === 1) {
    const s = idPrefixMatches[0];
    const matchedChat = (s.chats || []).find((c) => extractId(c.resource).toLowerCase().startsWith(qLower));
    return { session: s, ...(matchedChat ? { chatUri: matchedChat.resource } : {}) };
  }
  if (idPrefixMatches.length > 1) {
    throw new BridgeError(
      `Ambiguous reference "${q}" matches ${idPrefixMatches.length} chats; use a longer ID prefix:\n${formatCandidates(idPrefixMatches)}`,
      { code: 'REF_AMBIGUOUS' }
    );
  }

  // 4. Case-insensitive title fragment
  const titleMatches = sessions.filter((s) => (s.title || '').toLowerCase().includes(qLower));
  if (titleMatches.length === 1) {
    return { session: titleMatches[0] };
  }
  if (titleMatches.length > 1) {
    // If exactly one matches the full title case-insensitively, prefer it
    const exactTitle = titleMatches.filter((s) => (s.title || '').trim().toLowerCase() === qLower);
    if (exactTitle.length === 1) return { session: exactTitle[0] };
    throw new BridgeError(
      `Ambiguous title "${q}" matches ${titleMatches.length} chats; use one of these IDs:\n${formatCandidates(titleMatches)}`,
      { code: 'REF_AMBIGUOUS' }
    );
  }

  if (missedIndex !== null) {
    throw new BridgeError(
      `Index ${missedIndex} not found in last \`vsc ls\` list. Run \`vsc ls\` again to refresh the numbers.`,
      { code: 'REF_NOT_FOUND' }
    );
  }
  throw new BridgeError(`No VS Code chat matched "${q}". Try \`vsc ls\`, an ID prefix or a title fragment.`, {
    code: 'REF_NOT_FOUND',
  });
}
