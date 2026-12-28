// Only this first-party renderer runs in the frame. The package is DATA until
// passed to the dedicated worker and is never embedded in srcdoc.
(() => {
  const root = document.querySelector('main');
  const images = new Map();
  // Only the trusted frame sees these edits. No field values go to the
  // parent for change tracking, or to the package before a real button click.
  const edits = new Map();
  const originals = new WeakMap();
  let dirty = false, overflow = false, revision = 0, clicked = -1, pendingSave;
  let canWrite = false, nonTextEdit = false, gesture;
  const encoder = new TextEncoder();
  const bytes = text => encoder.encode(text).byteLength;
  // frame.ts injects the host's fixed domain-sdk limits before this script.
  const { fieldBytes: fieldLimit, formBytes: formLimit, messageBytes: messageLimit,
    burstBytes, bytesPerSecond, burstMessages, messagesPerSecond } = limits;
  let worker, port, sourceUrl, timeout, heartbeat, resize, missed = 0, stopped = false;
  let tokens = burstMessages, remaining = burstBytes, last = performance.now(), lastClick = 0;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    clearInterval(heartbeat);
    resize?.disconnect();
    worker?.terminate();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    for (const url of images.values()) URL.revokeObjectURL(url);
    images.clear();
    edits.clear();
    root.replaceChildren();
    port?.close();
  }
  function fail() {
    port?.postMessage({ type: 'failed' });
    stop();
  }
  function requireValue(value) {
    if (!value) throw new Error('Invalid view');
  }
  function bounded(text, limit) {
    requireValue(typeof text === 'string' && text.length <= limit);
    return text;
  }
  function withinEnvelope(message) {
    const text = JSON.stringify(message);
    return text.length <= messageLimit && bytes(text) <= messageLimit;
  }
  function mark(value) {
    if (dirty !== value) port.postMessage({ type: 'dirty', value });
    dirty = value;
  }
  function watchField(id, field) {
    // textarea.defaultValue becomes a DOM text node inside the label.
    // Keep the baseline private and preserve the accessible field name.
    originals.set(field, edits.get(id)?.original ?? field.value);
    field.addEventListener('input', event => {
      if (!event.isTrusted || stopped) return;
      revision++;
      const original = originals.get(field);
      if (field.value === original) edits.delete(id);
      else if (edits.has(id) || edits.size < limits.fields) edits.set(id, { original, value: field.value });
      else overflow = true; // Many pages of fields require explicit confirmation.
      mark(nonTextEdit || overflow || edits.size > 0);
    });
  }
  function trackSave(message) {
    if (pendingSave || !dirty || clicked !== revision || message.request.op !== 'save') return false;
    const text = message.request.text;
    // A literal editor may append citations after the unmodified user text.
    // Transformed outputs (e.g. a calculated table) require a separate choice
    // in the host review. A package cannot declare the user's draft saved.
    const exact = !nonTextEdit && !overflow && typeof text === 'string' && edits.size === 1 && [...edits.values()].every(({ value }) =>
      text === value || (value && text.startsWith(value + '\n')));
    pendingSave = { id: message.id, revision, exact };
    return !exact;
  }
  function settleSave(reply) {
    if (pendingSave?.id !== reply.id) return;
    if (reply.value?.id && !reply.error && pendingSave.revision === revision && (pendingSave.exact || reply.savedDraft)) {
      for (const field of root.querySelectorAll('input, textarea')) originals.set(field, field.value);
      edits.clear();
      overflow = nonTextEdit = false;
      mark(false);
    }
    pendingSave = undefined;
  }
  function expireGesture() {
    lastClick = 0;
    clicked = -1;
    gesture = undefined;
  }
  function sendAction(id, fields, warning) {
    expireGesture();
    const values = Object.create(null);
    let total = 0, allowed = true;
    for (const [name, field] of fields) {
      const size = bytes(field.value);
      total += size;
      if (size > fieldLimit || total > formLimit) { allowed = false; break; }
      values[name] = field.value;
    }
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const message = { type: 'action', value: { id, fields: values }, gesture: token };
    if (!allowed || !withinEnvelope(message)) {
      warning.textContent = document.documentElement.lang.startsWith('zh')
        ? '输入过长。单项限 512 KiB，合计限 1 MiB，请缩短内容或减少特殊字符后重试。'
        : 'Input too long. Each field allows 512 KiB, up to 1 MiB in total. Shorten the text or reduce special characters.';
      warning.hidden = false;
      return;
    }
    warning.hidden = true;
    lastClick = performance.now();
    gesture = token;
    if ([...edits].every(([key, edit]) => values[key] === edit.value)) clicked = revision;
    worker.postMessage(message);
  }
  function render(blocks) {
    requireValue(Array.isArray(blocks) && blocks.length <= limits.blocks);
    const fields = new Map(), ids = new Set();
    const view = new DocumentFragment();
    const warning = document.createElement('p');
    warning.setAttribute('role', 'alert');
    warning.hidden = true;
    let buttons, cellsRemaining = limits.cells, fieldBytes = 0;
    for (const block of blocks) {
      const { type, id } = block;
      if (type !== 'button') buttons = null;
      if (['button', 'textarea', 'input', 'select'].includes(type)) {
        requireValue(/^[a-z][a-z0-9_-]*$/i.test(bounded(id, limits.idLength)) && !ids.has(id));
        ids.add(id);
      }
      if (type === 'button') {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = bounded(block.label, limits.labelLength);
        button.disabled = block.disabled === true;
        if (block.primary === true) button.className = 'primary';
        button.addEventListener('click', event => {
          if (!event.isTrusted || button.disabled || stopped || document.hidden) return;
          sendAction(id, fields, warning);
        });
        if (!buttons) {
          buttons = document.createElement('div');
          buttons.className = 'buttons';
          view.append(buttons);
        }
        buttons.append(button);
      } else if (type === 'textarea' || type === 'input' || type === 'select') {
        requireValue(fields.size < limits.fields);
        const label = document.createElement('label');
        label.textContent = bounded(block.label, limits.labelLength);
        const field = document.createElement(type);
        if (type === 'select') {
          requireValue(Array.isArray(block.options) && block.options.length <= limits.selectOptions);
          for (const option of block.options) {
            field.append(new Option(bounded(option.label, limits.optionLength), bounded(option.value, limits.optionLength)));
          }
        } else {
          field.autocomplete = 'off';
          field.spellcheck = false;
          field.maxLength = fieldLimit;
          if (type === 'textarea') field.rows = Number.isInteger(block.rows)
            ? Math.min(limits.textareaMaxRows, Math.max(limits.textareaMinRows, block.rows))
            : limits.textareaDefaultRows;
          if (block.placeholder) field.placeholder = bounded(block.placeholder, limits.placeholderLength);
        }
        field.disabled = block.disabled === true;
        const size = bytes(bounded(block.value, fieldLimit));
        fieldBytes += size;
        requireValue(size <= fieldLimit && fieldBytes <= formLimit);
        field.value = block.value;
        if (type !== 'select') watchField(id, field);
        label.append(field);
        view.append(label);
        fields.set(id, field);
      } else if (type === 'figure') {
        // Only display a blob URL produced by a successful, scoped SVG read.
        // A worker cannot nominate an arbitrary URL or send markup to the DOM.
        const url = images.get(block.version_id);
        requireValue(url);
        const image = document.createElement('img');
        image.src = url;
        image.alt = bounded(block.label, limits.figureLabelLength);
        view.append(image);
      } else if (type === 'table') {
        const box = document.createElement('div'), table = document.createElement('table');
        box.setAttribute('role', 'region');
        box.tabIndex = 0;
        requireValue(Array.isArray(block.headers) && block.headers.length <= limits.tableColumns);
        requireValue(Array.isArray(block.rows) && block.rows.length <= limits.tableRows);
        function addRow(cells, tag) {
          requireValue(Array.isArray(cells) && cells.length === block.headers.length);
          cellsRemaining -= cells.length;
          requireValue(cellsRemaining >= 0);
          const row = table.insertRow();
          for (const value of cells) {
            const cell = document.createElement(tag);
            cell.textContent = bounded(value, limits.cellLength);
            row.append(cell);
          }
        }
        addRow(block.headers, 'th');
        for (const row of block.rows) addRow(row, 'td');
        box.append(table);
        view.append(box);
      } else {
        requireValue(['title', 'text', 'code', 'status'].includes(type));
        const node = document.createElement(type === 'title' ? 'h2' : type === 'code' ? 'pre' : 'p');
        if (type === 'status') node.setAttribute('role', 'status');
        node.textContent = bounded(block.text, fieldLimit);
        requireValue(bytes(block.text) <= fieldLimit);
        view.append(node);
      }
    }
    root.replaceChildren(view, warning);
  }
  function accept({ data, ports }) {
    if (stopped) return;
    try {
      const now = performance.now();
      tokens = Math.min(burstMessages, tokens + messagesPerSecond * (now - last) / 1000);
      remaining = Math.min(burstBytes, remaining + bytesPerSecond * (now - last) / 1000);
      last = now;
      requireValue(!ports.length && tokens >= 1);
      tokens--;
      // No arbitrary structured-clone objects, ports or transferred values.
      const size = bytes(bounded(data, messageLimit));
      requireValue(size <= messageLimit && size <= remaining);
      remaining -= size;
      const message = JSON.parse(data);
      if (message.type === 'pong') {
        missed = 0;
      } else if (message.type === 'render') {
        render(message.blocks);
        clearTimeout(timeout);
      } else if (message.type === 'call') {
        requireValue(Number.isSafeInteger(message.id) && message.id > 0);
        if (!['task', 'read'].includes(message.request?.op) &&
            (document.hidden || !lastClick || now - lastClick > 120000)) {
          worker.postMessage({ type: 'reply', id: message.id, error: 'gesture_required' });
        } else if (message.request.op === 'draft_changed') {
          // One-way and local to this trusted frame. Never grant access to a
          // file, start a host request or accept a package-supplied clean flag.
          if (!canWrite || !gesture || gesture !== message.request.gesture || Object.keys(message.request).length !== 2) {
            worker.postMessage({ type: 'reply', id: message.id, error: canWrite ? 'gesture_required' : 'read_only' });
          } else {
            expireGesture();
            revision++;
            nonTextEdit = true;
            mark(true);
            worker.postMessage({ type: 'reply', id: message.id });
          }
        } else {
          if (!['pick', 'read', 'task'].includes(message.request.op)) gesture = undefined;
          const confirmDraft = trackSave(message);
          port.postMessage({ type: 'call', id: message.id, request: message.request, confirmDraft });
        }
      } else fail();
    } catch { fail(); }
  }
  function receive({ data }) {
    if (stopped) return;
    if (data.type === 'stop') { stop(); return; }
    if (!withinEnvelope(data)) { fail(); return; }
    if (data.type === 'reply') {
      settleSave(data);
      delete data.savedDraft;
    }
    if (data.type === 'context') {
      canWrite = data.value.canWrite === true;
      const html = document.documentElement;
      html.lang = data.value.locale;
      html.style.colorScheme = data.value.theme;
      for (const [name, token] of Object.entries(data.tokens)) html.style.setProperty('--' + name, token);
    } else if (data.type === 'reply' && data.value?.version?.kind === 'svg') {
      const id = data.value.version.id;
      if (!images.has(id)) {
        if (images.size >= limits.cachedFigures) {
          const first = images.keys().next().value;
          URL.revokeObjectURL(images.get(first));
          images.delete(first);
        }
        images.set(id, URL.createObjectURL(new Blob([data.value.text], { type: 'image/svg+xml' })));
      }
    }
    worker.postMessage(data);
  }
  function start(event) {
    if (event.source !== parent || event.data?.type !== 'ferae:mount:1' || event.ports.length !== 1) return;
    window.removeEventListener('message', start);
    port = event.ports[0];
    try {
      sourceUrl = URL.createObjectURL(new Blob([event.data.script], { type: 'text/javascript' }));
      worker = new Worker(sourceUrl);
      worker.onmessage = accept;
      worker.onerror = fail;
      worker.onmessageerror = fail;
      port.onmessage = receive;
      port.onmessageerror = fail;
      resize = new ResizeObserver(() => {
        port.postMessage({ type: 'size', height: document.body.offsetHeight });
      });
      resize.observe(document.body);
      timeout = setTimeout(fail, 10000);
      // A blocked worker must not leave a permanently unresponsive editor.
      heartbeat = setInterval(() => {
        if (document.hidden) { missed = 0; return; }
        if (++missed > 4) { fail(); return; }
        worker.postMessage({ type: 'ping' });
      }, 2500);
      port.postMessage({ type: 'ready' });
    } catch { fail(); }
  }
  document.addEventListener('visibilitychange', expireGesture);
  window.addEventListener('message', start);
  window.addEventListener('pagehide', stop, { once: true });
})();
