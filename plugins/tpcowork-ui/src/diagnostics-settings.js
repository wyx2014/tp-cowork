/**
 * General settings row for diagnostics export: prefers the deepseek-harness preload API
 * (`window.dshDesktop.diagnostics.exportToFile`) and falls back to the legacy browserAutomation
 * diagnostics bridge on older desktop shells. Outside the desktop shell there is no bridge and no row.
 */
export function installDiagnosticsSettings(
  ctx,
  React,
  primitives,
  order,
  bridge = globalThis.window?.dshDesktop?.browserAutomation,
  diagnosticsApi = globalThis.window?.dshDesktop?.diagnostics,
  currentSession = undefined,
) {
  const hasPreloadExport = typeof diagnosticsApi?.exportToFile === 'function';
  const hasLegacyBridge = typeof bridge?.request === 'function';
  if (!hasPreloadExport && !hasLegacyBridge) return;
  const h = React.createElement;
  function DiagnosticsRow({ t }) {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const run = async () => {
      setBusy(true);
      setError('');
      try {
        const activeSession = typeof currentSession === 'function' ? currentSession() : null;
        if (hasPreloadExport) {
          const result = await diagnosticsApi.exportToFile({
            windowHours: 24,
            ...(activeSession?.id ? { sessionId: activeSession.id, includeSession: true } : { includeSession: false }),
          });
          if (result?.error) {
            try {
              diagnosticsApi.logRendererEvent?.({
                level: 'warn',
                module: 'ui',
                event: 'ui.diagnostics.settings_export_failed',
                msg: `Settings diagnostics export failed: ${result.error}`,
                ...(activeSession?.id ? { sessionId: activeSession.id } : {}),
                data: { source: 'preload' },
              });
            } catch { /* best-effort renderer diagnostic log */ }
            setError(t('diagnosticsExportFailed'));
          }
          return;
        }
        const locale = /^zh/i.test(ctx.locale.getSnapshot().active ?? '') ? 'zh' : 'en';
        // The main process reports its own failures in a native error dialog; only an unreachable bridge lands here.
        await bridge.request('diagnostics', { action: 'export', locale });
      } catch (err) {
        try {
          diagnosticsApi?.logRendererEvent?.({
            level: 'warn',
            module: 'ui',
            event: 'ui.diagnostics.settings_export_failed',
            msg: `Settings diagnostics export threw: ${err?.message ?? String(err)}`,
            error: { name: err?.name || 'Error', message: err?.message || String(err), ...(err?.stack ? { stack: err.stack } : {}) },
          });
        } catch { /* best-effort renderer diagnostic log */ }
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
