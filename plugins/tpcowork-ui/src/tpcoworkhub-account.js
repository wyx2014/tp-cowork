/** Bind the native website authentication bridge to the renderer's account hook. */
export function createTpcoworkHubAccount(bridge, selectChannel, diagnosticsApi = globalThis.window?.dshDesktop?.diagnostics) {
  let snapshot = { status: 'loading', phase: 'idle' };
  let active = true;
  let generation = 0;
  let started = false;
  const listeners = new Set();
  const reportBridgeFailure = (event, msg, data, error) => {
    try {
      diagnosticsApi?.logRendererEvent?.({
        level: 'warn',
        module: 'ui',
        event,
        msg,
        ...(data ? { data } : {}),
        ...(error ? { error: { name: error?.name || 'Error', message: error?.message || String(error), ...(error?.stack ? { stack: error.stack } : {}) } } : {}),
      });
    } catch { /* best-effort renderer diagnostic log */ }
  };
  const publish = value => {
    if (!active) return;
    snapshot = value;
    for (const listener of listeners) listener();
  };
  const failed = () => ({ status: 'unavailable', phase: 'idle', error: 'failed' });
  const run = async method => {
    const revision = ++generation;
    let value;
    try { value = bridge ? await bridge[method]() : failed(); }
    catch (error) {
      reportBridgeFailure('ui.auth.bridge_failed', `TpcoworkHub account bridge '${method}' failed`, { method }, error);
      value = failed();
    }
    if (revision === generation) publish(value);
    return value;
  };
  const unsubscribe = bridge?.subscribe(value => { generation++; publish(value); });
  void run('state');
  return {
    source: { getSnapshot: () => snapshot, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); } },
    refreshAccount: () => run('state'),
    async startSignIn(channel = 'internal') {
      started = true;
      try {
        if (selectChannel) {
          const selected = await selectChannel(channel);
          if ((selected === undefined && channel !== 'internal') || (selected && selected.ok === false)) {
            reportBridgeFailure('ui.auth.channel_select_failed', `Failed to select login channel '${channel}'`, {
              channel,
              code: selected?.error?.code,
            });
            const value = failed();
            generation++;
            publish(value);
            return value;
          }
        }
        return await run('start');
      } catch (error) {
        reportBridgeFailure('ui.auth.sign_in_failed', `Sign-in initiation failed for channel '${channel}'`, { channel }, error);
        const value = failed();
        generation++;
        publish(value);
        return value;
      } finally { started = false; }
    },
    cancelSignIn: () => run('cancel'),
    signOut: () => run('signOut'),
    async dispose() {
      active = false;
      unsubscribe?.();
      listeners.clear();
      if (started) await bridge?.cancel();
    },
  };
}
