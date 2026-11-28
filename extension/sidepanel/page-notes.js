(function () {
  'use strict';

  const restrictedSegment = /(^|[.\-_/~])(?:auth|oauth2?|authorize|accounts?|myaccount|log[-_]?in|sign[-_]?in|sso|mfa|passwords?|checkout|payments?|billing|wallet|credentials?|reset|recover(?:y)?|secrets?|tokens?|passkeys?|sign[-_]?up|register|registration)(?=$|[.\-_/~])/i;

  // Mirror the server's page policy before any request can leave the side panel.
  function canonicalUrl(raw) {
    if (typeof raw !== 'string' || raw.length > 8192 || !/^https?:\/\//i.test(raw) ||
        /[\u0000-\u0020\u007f\\]/.test(raw)) return null;
    try {
      const url = new URL(raw);
      const host = url.hostname.replace(/\.$/, '');
      const path = decodeURIComponent(url.pathname);
      if (url.username || url.password || /\/\/[^/?#]*@/.test(raw.split(/[?#]/, 1)[0]) ||
          !host.includes('.') || host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host) ||
          /(^localhost$|\.(?:localhost|local|internal)$)/i.test(host) ||
          restrictedSegment.test(host) || restrictedSegment.test(path) ||
          /[%\\\u0000-\u001f\u007f]/.test(path) || /%2f|%5c/i.test(url.pathname)) return null;
      url.hostname = host;
      url.pathname = url.pathname.replace(/%[\da-f]{2}/gi, (encoded) => {
        const character = String.fromCharCode(Number.parseInt(encoded.slice(1), 16));
        return /^[a-z\d._~-]$/i.test(character) ? character : encoded.toUpperCase();
      });
      url.search = '';
      url.hash = '';
      return url.href.length <= 2048 ? url.href : null;
    } catch {
      return null;
    }
  }

  function mount(brain, { currentTab }) {
    const form = document.getElementById('page-note-form');
    const input = document.getElementById('page-note-input');
    const label = document.getElementById('page-note-label');
    const submit = document.getElementById('page-note-submit');
    const cancel = document.getElementById('page-note-cancel');
    const retry = document.getElementById('page-notes-refresh');
    const status = document.getElementById('page-notes-status');
    const scope = document.getElementById('page-notes-scope');
    const audience = document.getElementById('page-notes-audience');
    const list = document.getElementById('page-notes-list');
    let page = null;
    let editing = null;
    let pendingCreate = null;
    let loading = false;
    let saving = false;

    function announce(message, error = false) {
      status.textContent = message;
      status.classList.toggle('error-note', error);
      status.hidden = !message;
    }

    function updateControls() {
      input.disabled = loading || saving;
      submit.disabled = loading || saving || !input.value.trim();
      cancel.hidden = !editing;
      cancel.disabled = saving;
      retry.disabled = !page || loading || saving;
    }

    function setEditor(note = null) {
      editing = note;
      pendingCreate = null;
      input.value = note?.text || '';
      label.textContent = note ? 'Edit note' : 'Add a note';
      submit.textContent = note ? 'Save changes' : 'Share note';
      updateControls();
    }

    function invalidate(message = 'Loading page notes…') {
      page = null;
      loading = false;
      saving = false;
      setEditor();
      list.replaceChildren();
      scope.hidden = true;
      form.hidden = true;
      announce(message);
    }

    function renderNotes(notes, context) {
      list.replaceChildren(...notes.map((note) => {
        const item = document.createElement('li');
        const text = document.createElement('p');
        const footer = document.createElement('div');
        const author = document.createElement('span');
        item.className = 'page-note';
        text.className = 'page-note-text';
        text.textContent = note.text;
        footer.className = 'page-note-meta';
        author.textContent = note.author?.label || 'Workspace author';
        footer.append(author);
        if (note.canEdit === true) {
          const edit = document.createElement('button');
          edit.type = 'button';
          edit.className = 'btn ghost small';
          edit.textContent = 'Edit';
          edit.setAttribute('aria-label', `Edit note by ${author.textContent}`);
          edit.addEventListener('click', () => {
            if (page !== context || saving || loading) return;
            setEditor(note);
            input.focus();
          });
          const actions = document.createElement('div');
          actions.className = 'page-note-item-actions';
          actions.append(edit, archiveButton(item, context, note, author.textContent));
          footer.append(actions);
        }
        item.prepend(text, footer);
        return item;
      }));
    }

    function archiveButton(item, context, note, author) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn ghost small';
      button.textContent = 'Archive';
      button.setAttribute('aria-label', 'Archive note by ' + author);

      const confirmation = document.createElement('div');
      confirmation.className = 'page-note-confirmation';
      confirmation.hidden = true;
      const prompt = document.createElement('p');
      prompt.textContent = 'Remove this note from the workspace page, search and graph?';
      const abort = document.createElement('button');
      abort.type = 'button';
      abort.className = 'btn ghost small';
      abort.textContent = 'Cancel';
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'btn danger small';
      confirm.textContent = 'Archive note';
      abort.addEventListener('click', () => {
        confirmation.hidden = true;
        button.focus();
      });
      button.addEventListener('click', () => {
        if (page !== context || loading || saving) return;
        confirmation.hidden = false;
        abort.focus();
      });
      confirm.addEventListener('click', () => {
        if (page !== context || loading || saving) return;
        mutate(context, 'Archiving note…', 'Couldn’t archive the note. Try again.',
          () => brain.archivePageNote(context.url, context.brainId, note.id));
      });
      confirmation.append(prompt, abort, confirm);
      item.append(confirmation);
      return button;
    }

    async function load(context) {
      loading = true;
      announce('Loading page notes…');
      updateControls();
      try {
        const data = await brain.listPageNotes(context.url, context.brainId);
        if (page !== context) return;
        if (data?.page?.url !== context.url || !Array.isArray(data.notes)) {
          throw new Error('Page Notes returned an unexpected response');
        }
        const notes = data.notes.filter((note) => note?.url === context.url && typeof note.text === 'string');
        const destination = typeof data.destination === 'string' && data.destination || context.brainName;
        audience.textContent = `Shared with everyone, including agents, who has access to ${destination}.`;
        renderNotes(notes, context);
        form.hidden = false;
        announce(notes.length ? '' : 'No notes on this page yet.');
      } catch (error) {
        if (page !== context) return;
        if (['forbidden', 'unauthorized', 'unconfigured'].includes(error.code)) {
          form.hidden = true;
          list.replaceChildren();
        }
        announce('Couldn’t load page notes. Try again.', true);
      } finally {
        if (page === context) {
          loading = false;
          updateControls();
        }
      }
    }

    function select(tab, { connected, brainId, brainName, blocked }) {
      if (!connected || tab?.pendingUrl && tab.pendingUrl !== tab.url) {
        invalidate();
        return;
      }
      const url = !blocked && canonicalUrl(tab?.url);
      if (!url) {
        invalidate(tab ? 'Page Notes is unavailable on this page.' : 'No active page.');
        return;
      }
      if (page?.url === url && page.tabId === tab.id && page.brainId === brainId) return;
      invalidate();
      page = { url, tabId: tab.id, brainId, brainName };
      scope.textContent = url;
      scope.hidden = false;
      load(page);
    }

    input.addEventListener('input', () => {
      if (pendingCreate?.text !== input.value.trim()) pendingCreate = null;
      updateControls();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    cancel.addEventListener('click', () => setEditor());
    retry.addEventListener('click', () => { if (page && !loading && !saving) load(page); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const context = page;
      const text = input.value.trim();
      if (!context || !text || loading || saving) return;
      const noteId = editing?.id;
      if (!noteId && pendingCreate?.text !== text) {
        pendingCreate = { text, id: crypto.randomUUID() };
      }
      const options = { noteId, idempotencyKey: noteId ? undefined : pendingCreate.id };
      mutate(context, 'Saving note…', 'Couldn’t save the note. Your draft is still here.',
        () => brain.savePageNote(context.url, text, context.brainId, options));
    });

    async function mutate(context, progress, failure, action) {
      saving = true;
      announce(progress);
      updateControls();
      try {
        const tab = await currentTab();
        if (page !== context) return;
        if (tab?.id !== context.tabId || canonicalUrl(tab.url) !== context.url ||
            tab.pendingUrl && tab.pendingUrl !== tab.url) {
          invalidate();
          return;
        }
        await action();
        if (page !== context) return;
        setEditor();
        await load(context);
      } catch (error) {
        if (page !== context) return;
        announce(error.code === 'forbidden'
          ? 'Your current workspace access does not allow changing this note.' : failure, true);
      } finally {
        if (page === context) {
          saving = false;
          updateControls();
        }
      }
    }

    return { invalidate, select };
  }

  self.TRPageNotes = { canonicalUrl, mount };
})();
