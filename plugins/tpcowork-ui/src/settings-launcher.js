/** Reference-style sidebar profile, appearance menu, and independent settings button. */
export function createSettingsLauncher(React, primitives) {
  const h = React.createElement;
  const { Menu, IconSettingsOutlineMedium, IconUserOutlineMedium, IconGlobeOutlineMedium,
    IconCheckOutlineRegular, IconChevronRightOutlineMedium } = primitives;
  const glyph = path => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }));
  // Lucide User, LogIn, LogOut and ChartColumn (ISC), matching ZCode's footer.
  const referenceIcon = (name, paths) => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'data-icon': name, 'aria-hidden': true }, ...paths.map(d => h('path', { key: d, d })));
  const userIcon = () => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'data-icon': 'user', 'aria-hidden': true }, h('path', { d: 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2' }), h('circle', { cx: 12, cy: 7, r: 4 }));
  const noUsageUpdates = () => () => {};
  // Lucide ZoomIn, ZoomOut and Maximize, as in the reference product's Interface zoom menu.
  const lens = 'M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0z';
  const zoomIcons = {
    in: () => referenceIcon('zoom-in', [lens, 'm21 21-4.35-4.35', 'M11 8v6', 'M8 11h6']),
    out: () => referenceIcon('zoom-out', [lens, 'm21 21-4.35-4.35', 'M8 11h6']),
    reset: () => referenceIcon('maximize', ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3']),
  };
  const noZoom = selector => selector({ available: false, level: 0, min: -3, max: 5 });
  const zoomPresets = [[-1, 'zoomPreset_small'], [0, 'zoomPreset_standard'], [1, 'zoomPreset_large']];
  const percentOf = level => `${Math.round((1.1 ** level) * 100)}%`;
  const summarizeZoom = (level, t) => {
    const pct = percentOf(level);
    const preset = zoomPresets.find(([value]) => value === level);
    return preset ? `${t(preset[1])} · ${pct}` : pct;
  };
  return function SettingsLauncher({ wide, settingsShortcut, openSettings, useTpcoworkHub, useInterfacePreferences,
    setInterfacePreference, refreshPreferences, startSignIn, cancelSignIn, signOut, refreshAccount, openUsage, usageAvailable = () => false, subscribeUsage,
    useWindowZoom = noZoom, runZoom, zoomKeys, onCheckUpdates, t }) {
    const [open, setOpen] = React.useState(false);
    const [usageError, setUsageError] = React.useState(false);
    const [preferenceError, setPreferenceError] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const trigger = React.useRef(null);
    const account = useTpcoworkHub(value => value);
    const hasUsage = React.useSyncExternalStore(subscribeUsage ?? noUsageUpdates, usageAvailable);
    const preferences = useInterfacePreferences(value => value);
    const zoom = useWindowZoom(value => value);
    const signedIn = account.status === 'signed_in';
    const loading = account.status === 'loading';
    const busy = account.phase !== 'idle';
    const name = signedIn ? account.user?.name || account.user?.username || 'TP Cowork Hub'
      : t(loading ? 'authLoading' : 'signIn');
    const avatar = () => h('span', { className: 'tpcowork-profile-avatar', 'aria-hidden': true, 'data-loading': loading },
      signedIn ? Array.from(name.trim())[0]?.toLocaleUpperCase() : loading ? referenceIcon('loader-circle', ['M21 12a9 9 0 1 1-6.219-8.56']) : userIcon());
    const message = usageError ? t('usageUnavailable') : preferenceError ? t('preferenceFailed')
      : account.error === 'timeout' ? t('authTimeout')
      : account.phase === 'committing' ? t('authCommitting')
      : account.status === 'expired' ? t('authExpired') : null;
    const selectedLabel = (label, selected, detail) => h('span', { className: 'tpcowork-profile-option', 'data-selected': selected },
      detail ? h('span', { className: 'tpcowork-profile-choice' }, label, h('span', { className: 'tpcowork-profile-percent' }, detail)) : label,
      selected ? h(IconCheckOutlineRegular, { size: 16, 'aria-hidden': true }) : null);
    const submenuLabel = (label, detail, detailProps) => h('span', { className: 'tpcowork-profile-option' }, label,
      h('span', { className: 'tpcowork-profile-detail', 'aria-hidden': detail ? undefined : true },
        detail ? h('span', detailProps ?? null, detail) : null,
        h(IconChevronRightOutlineMedium, { size: 14, 'aria-hidden': true })));
    const select = id => {
      trigger.current?.focus();
      setOpen(false);
      setPreferenceError(false); setUsageError(false);
      if (id.startsWith('zoom:set:')) void runZoom?.('set', Number(id.slice(9)));
      else if (id.startsWith('zoom:')) void runZoom?.(id.slice(5));
      else if (id === 'usage') { if (openUsage?.() === false) { setUsageError(true); setOpen(true); } }
      else if (id === 'check-updates') void onCheckUpdates?.();
      else if (id === 'signin') void startSignIn().then(state => { if (state.error) setOpen(true); });
      else if (id === 'cancel') void cancelSignIn();
      else if (id === 'signout') void signOut().then(state => { if (state.error) setOpen(true); });
      else {
        setSaving(true);
        void Promise.resolve().then(() => setInterfacePreference(id)).catch(() => {
          setPreferenceError(true); setOpen(true);
        }).finally(() => setSaving(false));
      }
    };
    return h('div', { className: 'tpcowork-settings-launcher', 'data-collapsed': !wide },
      h(Menu, {
        open, side: 'top', portal: true,
        className: 'tpcowork-settings-anchor', listClassName: 'tpcowork-settings-menu',
        anchor: h('button', {
          ref: trigger, type: 'button', className: 'tpcowork-settings-trigger', 'data-collapsed': !wide,
          'aria-label': `${t('accountMenu')} · ${name}`, title: wide ? undefined : name,
          'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => {
            if (!open) { void refreshAccount(); refreshPreferences(); setPreferenceError(false); setUsageError(false); }
            setOpen(value => !value);
          },
        }, avatar(), wide ? h('span', { className: 'tpcowork-profile-name' }, name) : null),
        items: [
          ...(signedIn ? [{ type: 'label', id: 'account', text: h('div', { className: 'tpcowork-profile-header' },
            avatar(), h('div', { className: 'tpcowork-profile-identity' },
              h('div', { className: 'tpcowork-profile-name' }, name),
              h('div', { className: 'tpcowork-profile-id', title: account.user?.id }, t('accountId', { id: account.user?.id ?? '' })))) },
          { type: 'separator', id: 'account-separator' }] : []),
          ...(message ? [{ type: 'label', id: 'account-status', text: h('span', { role: 'status' }, message) }] : []),
          { id: 'locale', label: submenuLabel(t('interfaceLanguage')), disabled: saving, icon: h(IconGlobeOutlineMedium, { size: 16 }),
            submenu: [{ id: 'locale:system', label: selectedLabel(t('systemDefault'), preferences.localePreference === 'system') },
              ...preferences.locales.map(locale => ({ id: `locale:${locale.id}`, label: selectedLabel(locale.label, preferences.localePreference === locale.id) }))] },
          { id: 'theme', label: submenuLabel(t('interfaceTheme')), disabled: saving,
            icon: glyph('M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.4-3.4 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-3 9 9 0 0 0-9-9ZM7.5 10h.01M10 6.5h.01M15 6.5h.01M18 10h.01'),
            submenu: ['system', 'dark', 'light'].map(theme => ({ id: `theme:${theme}`, label: selectedLabel(t(theme === 'system' ? 'systemDefault' : `theme_${theme}`), preferences.themePreference === theme) })) },
          ...(zoom.available ? [{ id: 'zoom', label: submenuLabel(t('interfaceZoom'), summarizeZoom(zoom.level, t), { 'data-testid': 'account-zoom-summary', 'data-zoom-level': String(zoom.level) }), icon: zoomIcons.in(),
            submenu: [
              ...zoomPresets.map(([level, key]) => ({
                id: `zoom:set:${level}`,
                label: selectedLabel(t(key), zoom.level === level, percentOf(level)),
              })),
              ...[['in', 'zoomIn', zoom.level >= zoom.max], ['out', 'zoomOut', zoom.level <= zoom.min], ['reset', 'zoomReset', zoom.level === 0]]
                .map(([action, label, disabled], index) => {
                  const keys = zoomKeys?.(action);
                  return {
                    id: `zoom:${action}`,
                    label: index === 0 ? h('span', { 'data-zoom-divider': '' }, t(label)) : t(label),
                    disabled,
                    icon: zoomIcons[action](),
                    ...(keys ? { shortcut: { keys } } : {}),
                  };
                }),
            ] }] : []),
          ...((hasUsage || (signedIn && typeof onCheckUpdates === 'function')) ? [{ type: 'separator', id: 'usage-separator' }] : []),
          ...(hasUsage ? [{ id: 'usage', label: t('usageStats'), icon: referenceIcon('chart-column', ['M3 3v16a2 2 0 0 0 2 2h16', 'M18 17V9', 'M13 17V5', 'M8 17v-3']) }] : []),
          ...(signedIn && typeof onCheckUpdates === 'function' ? [{ id: 'check-updates', label: t('checkForUpdates'), icon: referenceIcon('refresh-cw', ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5']) }] : []),
          { type: 'separator', id: 'signin-separator' },
          ...(account.phase === 'waiting'
            ? [{ id: 'cancel', label: t('cancelSignIn'), icon: h(IconUserOutlineMedium, { size: 16 }) }]
            : [{ id: signedIn ? 'signout' : 'signin', label: t(signedIn ? 'signOut' : 'signIn'),
              disabled: busy || loading || account.status === 'unconfigured', icon: signedIn ? referenceIcon('log-out', ['m16 17 5-5-5-5', 'M21 12H9', 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4']) : referenceIcon('log-in', ['m10 17 5-5-5-5', 'M15 12H3', 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4']) }]),
        ],
        onClose: () => setOpen(false), onSelect: select,
      }),
      h('button', { type: 'button', className: 'tpcowork-settings-button', 'aria-label': t('settings'),
        'aria-keyshortcuts': settingsShortcut?.aria, title: t('settings'), onClick: openSettings },
      h(IconSettingsOutlineMedium, { size: 20 })));
  };
}
