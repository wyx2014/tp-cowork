/** Keep the workbench inaccessible until the shared native SkillHub account has been verified. */
export function createLoginGate(React, primitives, brandIcon) {
  const h = React.createElement;
  const { acquireOverlayInert, Button, Modal, Tooltip } = primitives;
  const logo = h('div', { className: 'tpcowork-login-logo' },
    h('img', { src: brandIcon, alt: '', width: 64, height: 64, draggable: false }));
  const spinner = h('span', { className: 'tpcowork-login-spinner', 'aria-hidden': true });
  // Lucide KeyRound & QrCode (ISC), matching the client's linear outline iconography.
  const keyRoundIcon = h('svg', {
    width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'data-icon': 'key-round', 'aria-hidden': true,
  },
    h('path', { d: 'M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z' }),
    h('circle', { cx: 16.5, cy: 7.5, r: 0.5, fill: 'currentColor' }));
  const qrCodeIcon = h('svg', {
    width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'data-icon': 'qr-code', 'aria-hidden': true,
  },
    h('rect', { width: 5, height: 5, x: 3, y: 3, rx: 1 }),
    h('rect', { width: 5, height: 5, x: 16, y: 3, rx: 1 }),
    h('rect', { width: 5, height: 5, x: 3, y: 16, rx: 1 }),
    h('path', { d: 'M21 16h-3a2 2 0 0 0-2 2v3' }),
    h('path', { d: 'M21 21v.01' }),
    h('path', { d: 'M12 7v3a2 2 0 0 1-2 2H7' }),
    h('path', { d: 'M3 12h.01' }),
    h('path', { d: 'M12 3h.01' }),
    h('path', { d: 'M12 16v.01' }),
    h('path', { d: 'M16 12h1' }),
    h('path', { d: 'M21 12v.01' }),
    h('path', { d: 'M12 21v-1' }));
  return function LoginGate({ account, startSignIn, cancelSignIn, refreshAccount, t }) {
    const state = React.useSyncExternalStore(account.subscribe, account.getSnapshot);
    const [authMode, setAuthMode] = React.useState('protocol');
    const page = React.useRef(null);
    const authenticated = state.status === 'signed_in' && state.phase === 'idle';
    React.useEffect(() => { if (authenticated) setAuthMode('protocol'); }, [authenticated]);
    React.useLayoutEffect(() => {
      if (authenticated) return;
      const overlay = page.current?.closest('[data-dsh-modal-part="overlay"]');
      if (!overlay) return;
      const document = overlay.ownerDocument;
      const root = document.documentElement;
      const captionMenu = '[data-windows-menu]';
      const blocked = new Map();
      const hideWorkbench = () => {
        for (const element of document.body.children) {
          if (element === overlay || element.matches('script, style, link') || blocked.has(element)) continue;
          // Windows and Linux mount their desktop menus separately from the workbench.
          if (root.hasAttribute('data-windows-titlebar') && element.matches(captionMenu)) continue;
          blocked.set(element, { values: ['hidden', 'aria-hidden'].map(name => element.getAttribute(name)),
            releaseInert: acquireOverlayInert(element) });
          element.setAttribute('hidden', '');
          element.setAttribute('aria-hidden', 'true');
        }
      };
      hideWorkbench();
      const observer = new MutationObserver(hideWorkbench);
      observer.observe(document.body, { childList: true });
      // Use native Tab order between the login card and the visible caption menu.
      // All other body surfaces stay inert while this dialog is open.
      const allowCaptionTab = event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey
          || !root.hasAttribute('data-windows-titlebar') || root.hasAttribute('data-fullscreen')) return;
        const active = document.activeElement;
        const menu = document.body.querySelector(`:scope > ${captionMenu}`);
        if (menu && (overlay.contains(active) || active === menu)) event.stopPropagation();
      };
      document.body.addEventListener('keydown', allowCaptionTab);
      return () => {
        observer.disconnect();
        document.body.removeEventListener('keydown', allowCaptionTab);
        for (const [element, { values, releaseInert }] of blocked) {
          releaseInert();
          ['hidden', 'aria-hidden'].forEach((name, index) => {
            if (values[index] === null) element.removeAttribute(name);
            else element.setAttribute(name, values[index]);
          });
        }
      };
    }, [authenticated]);
    const waiting = state.phase === 'waiting' || state.phase === 'committing';
    const checking = state.status === 'loading';
    if (authenticated) return null;
    const locked = checking || waiting || state.status === 'unconfigured';
    const unavailable = state.status === 'unavailable' || state.status === 'unconfigured';
    const passwordMode = authMode === 'loopback';
    let message;
    if (!waiting && !checking) {
      if (state.error === 'timeout') message = 'authTimeout';
      else if (state.status === 'expired') message = 'authExpired';
      else if (unavailable || state.error) message = 'loginUnavailable';
    }
    let actionLabel = passwordMode ? 'loginPasswordAction' : 'loginAction';
    if (checking) actionLabel = 'authLoading';
    else if (waiting) actionLabel = state.phase === 'committing' ? 'authCommitting' : 'loginWaiting';
    const switchLabel = t(passwordMode ? 'loginSwitchToQr' : 'loginSwitchToPassword');
    const modeToggle = h('button', {
      type: 'button',
      className: 'tpcowork-login-mode-toggle',
      'data-testid': 'login-mode-toggle',
      'data-login-mode': authMode,
      'aria-label': switchLabel,
      disabled: locked,
      onClick: () => setAuthMode(current => current === 'protocol' ? 'loopback' : 'protocol'),
    }, passwordMode ? qrCodeIcon : keyRoundIcon);
    // Keep the tooltip inside the modal overlay (portal: false) so hideWorkbench's body observer never hides it.
    const modeControl = Tooltip
      ? h(Tooltip, { label: switchLabel, side: 'top', align: 'end', gap: 14, delayMs: 120, disabled: locked }, modeToggle)
      : modeToggle;
    return h(Modal, { open: true, headless: true, onClose: () => {}, title: t('loginTitle'), className: 'tpcowork-login-modal' },
      h('main', { ref: page, className: 'tpcowork-login-page', 'aria-labelledby': 'tpcowork-login-title', 'aria-describedby': 'tpcowork-login-description' },
      h('div', { className: 'tpcowork-login-drag', 'aria-hidden': true }),
      h('section', { className: 'tpcowork-login-card', 'data-login-mode': authMode },
        modeControl,
        h('header', { className: 'tpcowork-login-heading' }, logo,
          h('div', { className: 'tpcowork-login-copy' },
            h('h1', { id: 'tpcowork-login-title' }, t('loginTitle')),
            h('p', { id: 'tpcowork-login-description' }, t(passwordMode ? 'loginPasswordDescription' : 'loginDescription')))),
        h('div', { className: 'tpcowork-login-actions' },
          message ? h('p', { className: 'tpcowork-login-notice', role: 'alert' }, t(message)) : null,
          h(Button, { variant: 'primary', className: 'tpcowork-login-primary',
            disabled: locked, 'data-modal-autofocus': true,
            onClick: () => { void startSignIn(authMode); } }, checking || waiting ? spinner : null, t(actionLabel)),
          waiting ? h(Button, { variant: 'outline', onClick: () => { void cancelSignIn(); } }, t('cancelSignIn')) : null,
          unavailable ? h(Button, { variant: 'outline', onClick: () => { void refreshAccount(); } }, t('loginRetry')) : null))));
  };
}
