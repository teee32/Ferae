// SDK prelude for the isolated worker. Treat every message from here as untrusted.
// Public contract: @ferae/client/platform. No tokens or server URLs.
(() => {
  let sequence = 0;
  const pending = new Map();
  // Keep the public Action shape unchanged. A delayed action must not borrow
  // a later click to mark this mount. The renderer validates every request.
  const gestures = new WeakMap();
  const actions = new Set(), contexts = new Set();
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const send = value => self.postMessage(JSON.stringify(value));
  function listen(set, fn) {
    set.add(fn);
    return () => set.delete(fn);
  }
  async function call(request) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { send({ type: 'call', id, request }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  self.addEventListener('message', ({ data }) => {
    if (data.type === 'ping') {
      send({ type: 'pong' });
    } else if (data.type === 'context') {
      if (resolveReady) { resolveReady(data.value); resolveReady = null; }
      else contexts.forEach(fn => fn(data.value));
    } else if (data.type === 'action') {
      gestures.set(data.value, data.gesture);
      actions.forEach(fn => fn(data.value));
    } else if (data.type === 'reply') {
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.error) entry.reject(Object.assign(new Error(data.error), { code: data.error }));
      else entry.resolve(data.value);
    }
  });
  self.Ferae = Object.freeze({
    ready, onAction: fn => listen(actions, fn), onContext: fn => listen(contexts, fn),
    render: blocks => send({ type: 'render', blocks }),
    markDraftChanged(action) {
      const gesture = gestures.get(action);
      gestures.delete(action);
      if (!gesture) return Promise.reject(Object.assign(new Error('gesture_required'), { code: 'gesture_required' }));
      return call({ op: 'draft_changed', gesture });
    },
    pick: (kinds = []) => call({ op: 'pick', kinds }),
    read: version_id => call({ op: 'read', version_id }),
    save: input => call({ base_id: null, input_version_ids: [], ...input, op: 'save' }),
    run: input => call({ base_id: null, input_version_ids: [], ...input, op: 'run' }),
    task: run_id => call({ op: 'task', run_id }),
    cancel: run_id => call({ op: 'cancel', run_id }),
    async *subscribe(run_id, signal) {
      let last;
      while (!signal?.aborted) {
        const run = await call({ op: 'task', run_id });
        if (signal?.aborted) return;
        if (run.event_cursor !== last) yield run;
        if (['failed', 'cancelled', 'succeeded'].includes(run.status)) return;
        last = run.event_cursor;
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    },
  });
  // Previously reviewed workers and SDK bundles use the previous global.
  // Share state, requests and one-use gestures across both entry points.
  self.Vibe = self.Ferae;
})();
