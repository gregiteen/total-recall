// Total Recall — pure ChatGPT thread extraction and distillation helpers.
// Shared by the content script and service worker (classic script, no bundler,
// no chrome.* access), exposed as `self.TRChatGptThread` and unit-tested under
// vitest (see chatgpt-thread.spec.mjs).

(function (root) {
  'use strict';

  const DEFAULT_MAX_CHARS = 12000;
  const THREAD_PATH_RE = /^\/c\/([A-Za-z0-9_-]+)(?:\/.*)?$/;

  function isChatGptThreadUrl(url) {
    return extractChatGptThreadId(url) !== null;
  }

  function extractChatGptThreadId(url) {
    if (!url) return null;
    try {
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'https:') return null;
      const host = parsed.hostname.toLowerCase();
      if (host !== 'chatgpt.com' && host !== 'www.chatgpt.com') return null;
      const match = parsed.pathname.match(THREAD_PATH_RE);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  function canonicalThreadUrl(url) {
    const threadId = extractChatGptThreadId(url);
    return threadId ? `https://chatgpt.com/c/${threadId}` : null;
  }

  function normalizeText(raw) {
    return String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t\f\v\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function readElementText(el) {
    if (!el) return '';
    if (typeof el.querySelector === 'function') {
      const preferred = el.querySelector('.markdown, .whitespace-pre-wrap');
      if (preferred) {
        const preferredText = normalizeText(preferred.innerText ?? preferred.textContent ?? '');
        if (preferredText) return preferredText;
      }
    }
    return normalizeText(el.innerText ?? el.textContent ?? '');
  }

  function isNestedInAny(el, set) {
    let parent = el && el.parentElement;
    while (parent) {
      if (set.has(parent)) return true;
      parent = parent.parentElement;
    }
    return false;
  }

  /**
   * Extract chronological user/assistant turns from a ChatGPT conversation DOM.
   *
   * @param {Document|{querySelectorAll?: Function}} doc
   * @returns {Array<{ role: 'user'|'assistant', text: string }>}
   */
  function extractMessagesFromDocument(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];

    const roleNodes = Array.from(doc.querySelectorAll('[data-message-author-role]') || []);
    const messages = [];

    if (roleNodes.length > 0) {
      const nodeSet = new Set(roleNodes);
      for (const el of roleNodes) {
        if (isNestedInAny(el, nodeSet)) continue;
        const role = String(el.getAttribute ? el.getAttribute('data-message-author-role') : '').toLowerCase();
        if (role !== 'user' && role !== 'assistant') continue;
        const text = readElementText(el);
        if (!text) continue;
        messages.push({ role, text });
      }
      return messages;
    }

    // Fallback for turn wrappers if ChatGPT alters data-message-author-role placement.
    const turnNodes = Array.from(doc.querySelectorAll('article[data-testid^="conversation-turn-"]') || []);
    for (const turn of turnNodes) {
      const attrRole = String(turn.getAttribute ? turn.getAttribute('data-turn') : '').toLowerCase();
      let role = attrRole === 'user' || attrRole === 'assistant' ? attrRole : '';
      if (!role && typeof turn.querySelector === 'function') {
        if (turn.querySelector('[data-testid="user-message"]')) role = 'user';
        else if (turn.querySelector('[data-testid="assistant-message"], .markdown')) role = 'assistant';
      }
      if (!role) continue;
      const text = readElementText(turn);
      if (!text) continue;
      messages.push({ role, text });
    }

    return messages;
  }

  function extractThreadTitle(doc, messages) {
    const rawTitle = String((doc && doc.title) || '').trim();
    const cleaned = rawTitle
      .replace(/\s*[|\-–—]\s*ChatGPT\s*$/i, '')
      .trim();
    if (cleaned && !/^(chatgpt|new chat)$/i.test(cleaned)) {
      return cleaned;
    }
    const firstUser = (Array.isArray(messages) ? messages : []).find((m) => m && m.role === 'user' && m.text);
    if (firstUser) {
      const firstLine = firstUser.text.split('\n')[0].trim();
      if (firstLine) return firstLine.length > 80 ? `${firstLine.slice(0, 79).trim()}…` : firstLine;
    }
    return 'ChatGPT Thread';
  }

  /**
   * Fast deterministic 32-bit FNV-1a hex fingerprint for client-side change detection.
   *
   * @param {string} input
   * @returns {string}
   */
  function fingerprintText(input) {
    let hash = 0x811c9dc5;
    const str = String(input || '');
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  function formatTurn(msg) {
    const label = msg.role === 'user' ? 'User' : 'Assistant';
    return `**${label}:**\n${msg.text}`;
  }

  function clipTurn(msg, maxChars) {
    const text = msg.text.length > maxChars
      ? `${msg.text.slice(0, Math.max(0, maxChars - 1)).trim()}…`
      : msg.text;
    return formatTurn({ role: msg.role, text });
  }

  /**
   * Distill a ChatGPT conversation into a bounded, SSSS-friendly share payload
   * compatible with BrainClient.share -> POST /api/share.
   *
   * @param {{ url: string, title?: string, messages: Array<{role: string, text: string}>, maxChars?: number }} input
   */
  function distillChatGptThread({ url, title, messages, maxChars = DEFAULT_MAX_CHARS } = {}) {
    const threadId = extractChatGptThreadId(url);
    if (!threadId) return null;

    const cleanMessages = (Array.isArray(messages) ? messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => ({ role: m.role, text: normalizeText(m.text) }))
      .filter((m) => m.text.length > 0);

    if (cleanMessages.length === 0) return null;

    const canonicalUrl = `https://chatgpt.com/c/${threadId}`;
    const resolvedTitle = String(title || '').trim() || extractThreadTitle(null, cleanMessages);
    const footer = `Source: ${canonicalUrl}`;
    const budget = Math.max(400, maxChars - footer.length - 4);

    const formatted = cleanMessages.map(formatTurn);
    let body = formatted.join('\n\n');

    if (body.length > budget) {
      // Preserve the opening user turn plus as many recent turns as fit the budget.
      const opening = clipTurn(cleanMessages[0], Math.floor(budget * 0.3));
      const omittedMarker = '[… earlier turns omitted …]';
      const remaining = budget - opening.length - omittedMarker.length - 6;
      const tail = [];
      let used = 0;

      for (let i = cleanMessages.length - 1; i >= 1; i--) {
        const entry = formatted[i];
        const needed = entry.length + (tail.length ? 2 : 0);
        if (used + needed <= remaining) {
          tail.unshift(entry);
          used += needed;
        } else if (tail.length === 0 && remaining > 120) {
          tail.unshift(clipTurn(cleanMessages[i], remaining - 20));
          break;
        } else {
          break;
        }
      }

      body = tail.length > 0
        ? [opening, omittedMarker, ...tail].join('\n\n')
        : clipTurn(cleanMessages[0], budget);
    }

    const excerpt = `${body}\n\n${footer}`;
    const last = cleanMessages[cleanMessages.length - 1];
    const fingerprint = fingerprintText(
      `${threadId}\n${resolvedTitle}\n${cleanMessages.length}\n${last.role}:${last.text.slice(-500)}`
    );

    return {
      threadId,
      url: canonicalUrl,
      title: resolvedTitle,
      excerpt,
      messageCount: cleanMessages.length,
      fingerprint,
      tags: ['chatgpt', 'chatgpt-sync', 'web', 'chatgpt.com'],
    };
  }

  /**
   * Check whether the ChatGPT UI is currently streaming an assistant response.
   *
   * @param {Document|{querySelector?: Function}} doc
   * @returns {boolean}
   */
  function isStreaming(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return false;
    return Boolean(
      doc.querySelector('[data-testid="stop-button"]') ||
      doc.querySelector('[data-message-streaming="true"]') ||
      doc.querySelector('button[aria-label="Stop streaming"]')
    );
  }

  /**
   * Extract and distill the current ChatGPT thread from a document + URL.
   *
   * @param {Document} doc
   * @param {string} url
   * @param {{ maxChars?: number }} [opts]
   */
  function extractChatGptThread(doc, url, opts = {}) {
    if (!isChatGptThreadUrl(url)) return null;
    const messages = extractMessagesFromDocument(doc);
    if (messages.length === 0) return null;
    const title = extractThreadTitle(doc, messages);
    return distillChatGptThread({ url, title, messages, maxChars: opts.maxChars });
  }

  const api = {
    DEFAULT_MAX_CHARS,
    isChatGptThreadUrl,
    extractChatGptThreadId,
    canonicalThreadUrl,
    extractMessagesFromDocument,
    extractThreadTitle,
    distillChatGptThread,
    extractChatGptThread,
    isStreaming,
    fingerprintText,
  };

  root.TRChatGptThread = api;
})(typeof self !== 'undefined' ? self : globalThis);
