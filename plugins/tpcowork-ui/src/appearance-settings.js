/**
 * Reset any legacy `ui-theme.fontSize` override from earlier builds so whole-window `windowZoom`
 * is the sole interface sizing control and chat content never stacks a hidden, uneditable offset.
 * Code (`codeFontSize`) and terminal (`terminalFontSize`) sizes remain untouched.
 */
export function resetLegacyTextFontSize(forms) {
  const themeForm = forms?.get?.('ui-theme');
  if (!themeForm) return () => {};
  let running = false;
  const check = () => {
    const snap = themeForm.getSnapshot?.();
    if (running || snap?.status !== 'ready' || snap?.writable !== true) return;
    const current = snap.value?.fontSize;
    const userOverride = snap.user?.fontSize;
    if ((current === undefined || current === 14) && userOverride === undefined) return;
    running = true;
    const clear = snap.base?.fontSize !== undefined && snap.base.fontSize !== 14
      ? themeForm.set('fontSize', 14)
      : themeForm.unset('fontSize');
    void Promise.resolve(clear).catch(() => false).finally(() => { running = false; });
  };
  const unsubscribe = themeForm.subscribe?.(check) ?? (() => {});
  check();
  return unsubscribe;
}

/** Move theme, whole-window interface zoom, and code/terminal font preferences to their own appearance page. */
export function installAppearanceSettings(ctx, React, primitives, zoom = null, zoomKeys = null) {
  const h = React.createElement;
  const t = ctx.locale.bind('tpcowork');
  const subscribe = listener => ctx.on('theme/change', listener);
  const snapshot = () => ctx.theme.getTheme();
  const unavailableZoom = Object.freeze({ available: false, level: 0, min: -3, max: 5 });
  const zoomSubscribe = zoom?.source?.subscribe ?? (() => () => {});
  const zoomSnapshot = zoom?.source?.getSnapshot ?? (() => unavailableZoom);
  const zoomPresets = [[-1, 'zoomPreset_small'], [0, 'zoomPreset_standard'], [1, 'zoomPreset_large']];
  const percentOf = level => `${Math.round((1.1 ** level) * 100)}%`;
  const summarizeZoom = level => {
    const pct = percentOf(level);
    const preset = zoomPresets.find(([value]) => value === level);
    return preset ? `${t(preset[1])} · ${pct}` : pct;
  };
  const lensIcon = () => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0z' }),
    h('path', { d: 'm21 21-4.35-4.35' }),
    h('path', { d: 'M11 8v6' }),
    h('path', { d: 'M8 11h6' }));
  function Appearance() {
    const theme = React.useSyncExternalStore(subscribe, snapshot);
    const zoomState = React.useSyncExternalStore(zoomSubscribe, zoomSnapshot);
    const [themeMenuOpen, setThemeMenuOpen] = React.useState(false);
    const [zoomMenuOpen, setZoomMenuOpen] = React.useState(false);
    const themeIcons = { light: primitives.IconLightOutlineMedium, dark: primitives.IconDarkOutlineMedium, system: primitives.IconFollowsystemOutlineMedium };
    const themeIcon = mode => h(themeIcons[mode], { size: 16, 'aria-hidden': true });
    const themeControl = h('div', { className: 'tpcowork-appearance-theme' }, h(primitives.Menu, {
      open: themeMenuOpen, onClose: () => setThemeMenuOpen(false), align: 'end', portal: true, minWidthFromAnchor: true,
      selectedId: theme.preference,
      items: ['light', 'dark', 'system'].map(mode => ({ id: mode, label: t(`appearanceTheme_${mode}`), icon: themeIcon(mode) })),
      onSelect: mode => { ctx.theme.setTheme(mode); setThemeMenuOpen(false); },
      anchor: h('button', { type: 'button', className: 'tpcowork-appearance-theme-selector', 'aria-label': t('appearanceTheme'), 'aria-haspopup': 'menu', 'aria-expanded': themeMenuOpen, onClick: () => setThemeMenuOpen(value => !value) },
        themeIcon(theme.preference), h('span', null, t(`appearanceTheme_${theme.preference}`)), h(primitives.IconChevronDownOutlineRegular, { size: 16, 'aria-hidden': true })),
    }));
    const activeZoomPreset = zoomPresets.find(([value]) => value === zoomState.level);
    const zoomControl = zoomState.available ? h('div', { className: 'tpcowork-appearance-theme' }, h(primitives.Menu, {
      open: zoomMenuOpen, onClose: () => setZoomMenuOpen(false), align: 'end', portal: true, minWidthFromAnchor: true,
      selectedId: activeZoomPreset ? `set:${activeZoomPreset[0]}` : undefined,
      items: [
        ...zoomPresets.map(([level, key]) => ({
          id: `set:${level}`,
          label: `${t(key)} · ${percentOf(level)}`,
        })),
        { type: 'separator', id: 'zoom-actions-sep' },
        ...[['in', 'zoomIn', zoomState.level >= zoomState.max], ['out', 'zoomOut', zoomState.level <= zoomState.min], ['reset', 'zoomReset', zoomState.level === 0]]
          .map(([action, label, disabled]) => {
            const keys = zoomKeys?.(action);
            return { id: action, label: t(label), disabled, ...(keys ? { shortcut: { keys } } : {}) };
          }),
      ],
      onSelect: id => {
        if (id.startsWith('set:')) void zoom?.run?.('set', Number(id.slice(4)));
        else void zoom?.run?.(id);
        setZoomMenuOpen(false);
      },
      anchor: h('button', {
        type: 'button',
        className: 'tpcowork-appearance-theme-selector',
        'aria-label': t('appearanceZoom'),
        'data-testid': 'appearance-zoom-selector',
        'data-zoom-level': String(zoomState.level),
        'aria-haspopup': 'menu',
        'aria-expanded': zoomMenuOpen,
        onClick: () => setZoomMenuOpen(value => !value),
      },
      lensIcon(),
      h('span', null, summarizeZoom(zoomState.level)),
      h(primitives.IconChevronDownOutlineRegular, { size: 16, 'aria-hidden': true })),
    })) : null;
    const row = (title, description, control) => h('div', { key: title, className: 'tpcowork-appearance-row' },
      h('div', { className: 'tpcowork-appearance-copy' }, h('strong', null, title), h('p', null, description)), control);
    const size = (role, min, max, label) => h('label', { className: 'tpcowork-appearance-size' },
      h('input', { key: `${role}:${theme.fontSizes[role]}`, type: 'number', min, max, step: 1,
        'aria-label': label, defaultValue: theme.fontSizes[role], onBlur: event => {
          const value = Number(event.target.value);
          if (event.target.value !== '' && Number.isInteger(value) && value >= min && value <= max) ctx.theme.setFontSize(role, value);
          else event.target.value = String(ctx.theme.getTheme().fontSizes[role]);
        }, onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur(); } }), h('span', { 'aria-hidden': true }, 'px'));
    const family = (role, label) => h('input', { key: `${role}:${theme.fontFamilies[role]}`, type: 'text', className: 'tpcowork-appearance-font',
      'aria-label': label, placeholder: t('appearanceDefaultFont'), defaultValue: theme.fontFamilies[role],
      onBlur: event => ctx.theme.setFontFamily(role, event.target.value), onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur(); } });
    const group = (title, description, children) => h('section', { className: 'tpcowork-appearance-group' },
      h('h2', null, title), h('p', { className: 'tpcowork-appearance-description' }, description), h('div', { className: 'tpcowork-appearance-card' }, children));
    return h('div', { className: 'tpcowork-appearance' },
      group(t('appearanceInterface'), t('appearanceInterfaceDescription'), [
        row(t('appearanceTheme'), t('appearanceThemeDescription'), themeControl),
        ...(zoomControl ? [row(t('appearanceZoom'), t('appearanceZoomDescription'), zoomControl)] : []),
        row(t('appearanceTextFont'), t('appearanceTextFontDescription'), family('text', t('appearanceTextFont'))),
      ]),
      group(t('appearanceCode'), t('appearanceCodeDescription'), [
        row(t('appearanceCodeSize'), t('appearanceCodeSizeDescription'), size('code', 10, 16, t('appearanceCodeSize'))),
        row(t('appearanceCodeFont'), t('appearanceCodeFontDescription'), family('code', t('appearanceCodeFont'))),
      ]),
      group(t('appearanceTerminal'), t('appearanceTerminalDescription'), [
        row(t('appearanceTerminalSize'), t('appearanceTerminalSizeDescription'), size('terminal', 10, 20, t('appearanceTerminalSize'))),
        row(t('appearanceTerminalFont'), t('appearanceTerminalFontDescription'), family('terminal', t('appearanceTerminalFont'))),
      ]));
  }
  for (const id of ['appearance', 'font-size']) ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id, priority: -10,
  }, () => null));
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'appearance', order: 5, label: () => t('appearanceTitle'),
  }, Appearance));
}
