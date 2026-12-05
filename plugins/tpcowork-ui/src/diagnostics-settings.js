/**
 * General settings diagnostics export row and renderer global error capture over the existing
 * `window.dshDesktop.browserAutomation.request('diagnostics', ...)` bridge (Plan A, self-contained).
 */
export function installRendererDiagnostics(
  ctx,
  bridge = globalThis.window?.dshDesktop?.browserAutomation,
  targetWindow = globalThis.window,
) {
  if (typeof bridge?.request !== 'function' || typeof targetWindow?.addEventListener !== 'function') return;
  const serializeError = err => {
    if (!err) return undefined;
    if (err instanceof Error) {
      return {
        name: err.name || 'Error',
        message: err.message || err.name || 'Error',
        ...(err.stack ? { stack: String(err.stack).slice(0, 4000) } : {}),
      };
    }
    if (typeof err === 'object') {
      const name = typeof err.name === 'string' && err.name ? err.name : 'Error';
      const message = typeof err.message === 'string' && err.message ? err.message : String(err);
      return { name, message, ...(typeof err.stack === 'string' && err.stack ? { stack: err.stack.slice(0, 4000) } : {}) };
    }
    return { name: 'Error', message: String(err) };
  };
  const send = entry => {
    try {
      void Promise.resolve(bridge.request('diagnostics', { action: 'logRendererEvent', entry })).catch(() => undefined);
    } catch { /* Renderer diagnostics logging is best-effort and must never throw. */ }
  };
  const onError = event => {
    const err = event?.error;
    const msg = typeof event?.message === 'string' && event.message.trim()
      ? event.message
      : (err instanceof Error && err.message ? err.message : 'Uncaught renderer error');
    const data = {
      ...(typeof event?.filename === 'string' && event.filename ? { filename: event.filename.slice(0, 500) } : {}),
      ...(typeof event?.lineno === 'number' && Number.isFinite(event.lineno) ? { lineno: event.lineno } : {}),
      ...(typeof event?.colno === 'number' && Number.isFinite(event.colno) ? { colno: event.colno } : {}),
    };
    send({
      level: 'error',
      module: 'ui',
      event: 'renderer.error',
      msg,
      ...(Object.keys(data).length > 0 ? { data } : {}),
      ...(err !== undefined ? { error: serializeError(err) } : {}),
    });
  };
  const onUnhandledRejection = event => {
    const reason = event?.reason;
    const msg = reason instanceof Error
      ? (reason.message || reason.name || 'Unhandled promise rejection')
      : (typeof reason === 'string' && reason.trim() ? reason : 'Unhandled promise rejection');
    send({
      level: 'error',
      module: 'ui',
      event: 'renderer.unhandled_rejection',
      msg,
      ...(reason !== undefined ? { error: serializeError(reason) } : {}),
    });
  };
  ctx.effect(() => {
    targetWindow.addEventListener('error', onError);
    targetWindow.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      targetWindow.removeEventListener('error', onError);
      targetWindow.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, 'tpcowork: renderer diagnostics error listeners');
}

export function installDiagnosticsSettings(
  ctx,
  React,
  primitives,
  order,
  bridge = globalThis.window?.dshDesktop?.browserAutomation,
) {
  if (typeof bridge?.request !== 'function') return;
  const h = React.createElement;
  const logRendererEvent = entry => {
    try {
      void Promise.resolve(bridge.request('diagnostics', { action: 'logRendererEvent', entry })).catch(() => undefined);
    } catch { /* best-effort renderer diagnostic log */ }
  };
  function DiagnosticsRow({ t }) {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const run = async () => {
      setBusy(true);
      setError('');
      try {
        const locale = /^zh/i.test(ctx.locale.getSnapshot().active ?? '') ? 'zh' : 'en';
        // Local export always omits session transcripts (enforced by tpcowork-diagnostics desktop handler).
        const result = await bridge.request('diagnostics', { action: 'export', locale });
        if (result?.status === 'failed') {
          logRendererEvent({
            level: 'warn',
            module: 'ui',
            event: 'ui.diagnostics.settings_export_failed',
            msg: `Settings diagnostics export failed: ${result.message ?? 'unknown'}`,
            data: { source: 'settings' },
          });
          setError(t('diagnosticsExportFailed'));
        }
      } catch (err) {
        logRendererEvent({
          level: 'warn',
          module: 'ui',
          event: 'ui.diagnostics.settings_export_failed',
          msg: `Settings diagnostics export threw: ${err?.message ?? String(err)}`,
          error: { name: err?.name || 'Error', message: err?.message || String(err), ...(err?.stack ? { stack: err.stack } : {}) },
        });
        setError(t('diagnosticsUnavailable'));
      } finally {
        setBusy(false);
      }
    };
    return h('div', { className: 'tpcowork-setting-row' },
      h('div', null, h('div', { className: 'tpcowork-setting-title' }, t('diagnosticsTitle')),
        h('div', { className: 'tpcowork-setting-description' }, error || t('diagnosticsDescription'))),
      h(primitives.Button, { variant: 'outline', disabled: busy, onClick: () => { void run(); } }, busy ? t('diagnosticsExporting') : t('diagnosticsExport')));
  }
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'tpcowork-diagnostics', order, locale: 'tpcowork',
  }, DiagnosticsRow));
}
