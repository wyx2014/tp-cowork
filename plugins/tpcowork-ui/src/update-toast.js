/**
 * Non-blocking top-right update notification card driven by the Desktop preload bridge.
 * Dismissals are kept in memory for the current renderer session and keyed by phase/version.
 */
const RETRYABLE_FAILURES = new Set([
  'download',
  'download-network',
  'install',
  'install-network',
  'stop-failed',
  'tasks-changed',
  'tasks-unavailable',
]);

function normalizePercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(100, Math.floor(value)));
}

function dismissKey(state) {
  const version = typeof state.version === 'string' ? state.version.trim() : '';
  if (state.phase === 'error') {
    return `error:${state.failure ?? 'unknown'}:${version}`;
  }
  return `${state.phase}:${version}`;
}

export function createDesktopUpdateToast(React, primitives, { resolveBridge, dismissed = new Set() } = {}) {
  const h = React.createElement;
  const pickBridge = () => {
    if (typeof resolveBridge === 'function') return resolveBridge();
    const carrier = globalThis.dshDesktop;
    return carrier?.protocolVersion === 1 ? carrier.updates : undefined;
  };
  const isVisibleState = state => {
    if (!state || typeof state.phase !== 'string') return false;
    if (state.phase === 'error') return RETRYABLE_FAILURES.has(state.failure);
    if (!['available', 'downloading', 'verifying', 'ready', 'installing'].includes(state.phase)) return false;
    return typeof state.version === 'string' && state.version.trim() !== '';
  };

  return function DesktopUpdateToast({ t }) {
    const [state, setState] = React.useState(undefined);
    const [, bump] = React.useState(0);
    const [opening, setOpening] = React.useState(false);

    React.useEffect(() => {
      const bridge = pickBridge();
      if (!bridge) return undefined;
      let active = true;
      const apply = next => {
        if (!active) return;
        setState(next);
        setOpening(false);
      };
      if (typeof bridge.status === 'function') {
        void Promise.resolve(bridge.status()).then(apply, () => { });
      }
      const unsubscribe = typeof bridge.subscribe === 'function' ? bridge.subscribe(apply) : undefined;
      return () => {
        active = false;
        unsubscribe?.();
      };
    }, []);

    if (!isVisibleState(state)) return null;
    if (typeof document !== 'undefined' && document.querySelector('[data-tpcowork-login-gate]')) return null;

    const key = dismissKey(state);
    if (dismissed.has(key)) return null;

    const version = typeof state.version === 'string' ? state.version.trim() : '';
    const phase = state.phase;
    const percent = phase === 'downloading' ? normalizePercent(state.percent) : undefined;
    const hasProgress = phase === 'downloading' || phase === 'verifying' || phase === 'installing';
    const indeterminate = (phase === 'downloading' && percent === undefined) || phase === 'verifying' || phase === 'installing';
    const barPercent = phase === 'verifying' || phase === 'installing' ? 100 : (percent ?? 35);

    const dismiss = () => {
      dismissed.add(key);
      bump(n => n + 1);
    };

    const confirm = () => {
      const bridge = pickBridge();
      if (!bridge || opening) return;
      setOpening(true);
      dismissed.add(key);
      bump(n => n + 1);
      void Promise.resolve(bridge.open?.()).catch(() => { }).finally(() => { setOpening(false); });
    };

    let title = '';
    let body = '';
    let primaryAction = null;
    let secondaryAction = null;

    if (phase === 'available') {
      title = t('updateToastAvailableTitle', { version });
      body = t('updateToastAvailableBody', { version });
      secondaryAction = h(primitives.Button, { variant: 'outline', size: 'sm', onClick: dismiss }, t('updateToastLater'));
      primaryAction = h(primitives.Button, { variant: 'primary', size: 'sm', disabled: opening, onClick: confirm }, t('updateToastUpdateNow'));
    } else if (phase === 'downloading') {
      title = t('updateToastDownloadingTitle', { version });
      body = percent === undefined
        ? t('updateToastDownloadingPreparing', { version })
        : t('updateToastDownloadingBody', { version, percent: String(percent) });
      secondaryAction = h(primitives.Button, { variant: 'outline', size: 'sm', onClick: dismiss }, t('updateToastHide'));
    } else if (phase === 'verifying') {
      title = t('updateToastVerifyingTitle', { version });
      body = t('updateToastVerifyingBody', { version });
    } else if (phase === 'ready') {
      title = t('updateToastReadyTitle', { version });
      body = t('updateToastReadyBody', { version });
      secondaryAction = h(primitives.Button, { variant: 'outline', size: 'sm', onClick: dismiss }, t('updateToastLater'));
      primaryAction = h(primitives.Button, { variant: 'primary', size: 'sm', disabled: opening, onClick: confirm }, t('updateToastRestart'));
    } else if (phase === 'installing') {
      title = t('updateToastInstallingTitle', { version });
      body = t('updateToastInstallingBody', { version });
    } else if (phase === 'error') {
      title = version ? t('updateToastErrorTitleVersion', { version }) : t('updateToastErrorTitle');
      body = t('updateToastErrorBody');
      secondaryAction = h(primitives.Button, { variant: 'outline', size: 'sm', onClick: dismiss }, t('updateToastLater'));
      primaryAction = h(primitives.Button, { variant: 'primary', size: 'sm', disabled: opening, onClick: confirm }, t('updateToastRetry'));
    }

    const closeLabel = t('updateToastClose');

    return h('aside', {
      className: 'tpcowork-update-toast',
      role: 'status',
      'aria-live': 'polite',
      'data-tpcowork-update-toast': phase,
      ...(version ? { 'data-version': version } : {}),
    },
      h('div', { className: 'tpcowork-update-toast-header' },
        h('div', { className: 'tpcowork-update-toast-title' }, title),
        h('button', {
          type: 'button',
          className: 'tpcowork-update-toast-close',
          'aria-label': closeLabel,
          onClick: dismiss,
        }, '×')),
      h('p', { className: 'tpcowork-update-toast-body' }, body),
      hasProgress && h('div', { className: 'tpcowork-update-toast-progress-row' },
        h('div', {
          className: `tpcowork-update-toast-progress${indeterminate ? ' is-indeterminate' : ''}`,
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          ...(percent !== undefined ? { 'aria-valuenow': percent } : {}),
        },
          h('div', {
            className: 'tpcowork-update-toast-progress-bar',
            style: { width: `${barPercent}%` },
          })),
        percent !== undefined && h('span', { className: 'tpcowork-update-toast-percent' }, `${percent}%`)),
      (secondaryAction || primaryAction) && h('div', { className: 'tpcowork-update-toast-actions' },
        secondaryAction,
        primaryAction));
  };
}
