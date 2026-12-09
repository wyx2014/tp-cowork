/** Bind the native website authentication bridge to the renderer's account hook. */
export function createTpcoworkHubAccount(bridge, selectChannel, options = {}) {
  const win = options.win !== undefined ? options.win : globalThis.window;
  const doc = options.doc !== undefined ? options.doc : globalThis.document;
  const focusCooldownMs = typeof options.focusCooldownMs === 'number' && options.focusCooldownMs >= 0
    ? options.focusCooldownMs
    : 20_000;
  let snapshot = { status: 'loading', phase: 'idle' };
  let active = true;
  let generation = 0;
  let started = false;
  let inFlightAuth = false;
  let lastCheckAt = 0;
  const listeners = new Set();
  const publish = value => {
    if (!active) return;
    snapshot = value;
    for (const listener of listeners) listener();
  };
  const failed = () => ({ status: 'unavailable', phase: 'idle', error: 'failed' });
  const run = async method => {
    if (method === 'state') lastCheckAt = Date.now();
    const revision = ++generation;
    let value;
    try { value = bridge ? await bridge[method]() : failed(); }
    catch (_error) { value = failed(); }
    if (revision === generation) publish(value);
    return value;
  };
  const canAutoRefresh = () => active && Boolean(bridge) && !started && !inFlightAuth && snapshot.phase === 'idle';
  const onOnline = () => {
    if (!canAutoRefresh()) return;
    void run('state');
  };
  const onFocusOrVisible = () => {
    if (!canAutoRefresh()) return;
    if (Date.now() - lastCheckAt < focusCooldownMs) return;
    void run('state');
  };
  const onVisibilityChange = () => {
    if (doc?.visibilityState !== 'visible') return;
    onFocusOrVisible();
  };
  const unsubscribe = bridge?.subscribe(value => { generation++; publish(value); });
  if (bridge) {
    win?.addEventListener?.('online', onOnline);
    win?.addEventListener?.('focus', onFocusOrVisible);
    doc?.addEventListener?.('visibilitychange', onVisibilityChange);
  }
  void run('state');
  return {
    source: { getSnapshot: () => snapshot, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } },
    refreshAccount: () => run('state'),
    async startSignIn(channel = 'internal') {
      started = true;
      inFlightAuth = true;
      try {
        if (selectChannel) {
          const selected = await selectChannel(channel);
          if ((selected === undefined && channel !== 'internal') || (selected && selected.ok === false)) {
            const value = failed();
            generation++;
            publish(value);
            return value;
          }
        }
        return await run('start');
      } catch (_error) {
        const value = failed();
        generation++;
        publish(value);
        return value;
      } finally { started = false; inFlightAuth = false; }
    },
    async cancelSignIn() {
      inFlightAuth = true;
      try { return await run('cancel'); }
      finally { inFlightAuth = false; }
    },
    async signOut() {
      inFlightAuth = true;
      try { return await run('signOut'); }
      finally { inFlightAuth = false; }
    },
    async dispose() {
      active = false;
      unsubscribe?.();
      if (bridge) {
        win?.removeEventListener?.('online', onOnline);
        win?.removeEventListener?.('focus', onFocusOrVisible);
        doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      }
      listeners.clear();
      if (started) await bridge?.cancel();
    },
  };
}
