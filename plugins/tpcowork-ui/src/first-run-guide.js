/** Saved once the guide is finished or skipped; per device, like the other General preferences. */
export const FIRST_RUN_GUIDE_KEY = 'tpcowork.first-run-guide.v1';
/** Setup wizard order: welcome, one preference per page, then completion. */
export const FIRST_RUN_STEPS = Object.freeze(['welcome', 'language', 'theme', 'fontSize', 'process', 'success']);
/** Chat transcript work-process modes written to `ui-chat.transcriptView`. */
export const FIRST_RUN_PROCESSES = Object.freeze(['compact', 'standard', 'detailed']);
/** 界面字号 choices within the reference product's 12–20px range; 14px is the default. */
export const FIRST_RUN_FONT_SIZES = Object.freeze([13, 14, 16]);

/**
 * Normalize a wizard step id so stale/removed ids (such as legacy `purpose`) never leave the flow invalid.
 * @param step - Candidate step id.
 * @returns A valid entry from {@link FIRST_RUN_STEPS}.
 */
export function resolveFirstRunStep(step) {
  if (typeof step === 'string' && FIRST_RUN_STEPS.includes(step)) return step;
  if (step === 'purpose') return 'process';
  return FIRST_RUN_STEPS[0];
}

/**
 * Whether the guide is due and the calls that show or end it. Existing installs see it once too.
 * @param storage - `localStorage`, or a stand-in for tests.
 */
export function createFirstRunGuideState(storage = globalThis.localStorage) {
  const listeners = new Set();
  let open = false;
  try { open = Boolean(storage) && storage.getItem(FIRST_RUN_GUIDE_KEY) === null; } catch (_error) { open = false; }
  const publish = next => { open = next; for (const listener of [...listeners]) listener(); };
  return {
    source: { getSnapshot: () => open, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } },
    /** Reopen from General settings. */
    show: () => publish(true),
    /** @param reason - 'done' after 开始使用, 'skipped' after 跳过设置. */
    finish(reason) {
      try { storage?.setItem(FIRST_RUN_GUIDE_KEY, reason); } catch (_error) { /* The guide still closes for this run. */ }
      publish(false);
    },
  };
}

/**
 * First-run setup wizard rendered in `shell.overlay`: progress track and "n / N" header, editorial copy and primary
 * CTA on the left, visual choice cards on the right, restrained Back / Skip controls along the bottom, skip
 * confirmation dialog, and a completion summary page. Choices apply immediately through the same stores as Settings,
 * so the guide previews them live and skipping keeps them.
 */
export function createFirstRunGuide(React, primitives, appVersion = '', brandIcon = '') {
  const h = React.createElement;
  const { useEffect, useRef, useState, useSyncExternalStore } = React;
  // Lucide icons (ISC) for wizard navigation, overview items, and completion state.
  const icon = (name, paths, size = 16, strokeWidth = size > 24 ? 1.5 : 1.85) => h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, 'data-icon': name,
  }, ...paths.map(d => h('path', { key: d, d })));
  const arrowRight = () => icon('arrow-right', ['M5 12h14', 'm12 5 7 7-7 7'], 16, 2);
  const arrowLeft = () => icon('arrow-left', ['m12 19-7-7 7-7', 'M19 12H5'], 16, 2);
  const globeIcon = (size = 18) => icon('globe', [
    'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z',
    'M2 12h20',
    'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  ], size);
  const paletteIcon = (size = 18) => icon('sun-moon', [
    'M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4',
    'M12 2v2', 'M12 20v2', 'm4.9 4.9 1.4 1.4', 'm17.7 17.7 1.4 1.4',
    'M2 12h2', 'M20 12h2', 'm6.3 17.7-1.4 1.4', 'm19.1 4.9-1.4 1.4',
  ], size);
  const typeIcon = (size = 18) => icon('type', ['M4 7V4h16v3', 'M9 20h6', 'M12 4v16'], size);
  const layersIcon = (size = 18) => icon('layers', [
    'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z',
    'm22 12.5-8.97 4.08a2 2 0 0 1-1.66 0L2 12.5',
    'm22 17.5-8.97 4.08a2 2 0 0 1-1.66 0L2 17.5',
  ], size);
  const checkMark = () => icon('check', ['M20 6 9 17l-5-5'], 34, 2.2);

  const localeBadge = id => {
    const lower = String(id ?? '').toLowerCase();
    if (lower.startsWith('zh')) return '中';
    if (lower.startsWith('en')) return 'En';
    if (lower.startsWith('ja')) return 'あ';
    if (lower.startsWith('ko')) return '한';
    return String(id ?? '?').slice(0, 2).toUpperCase();
  };

  const ThemePreview = ({ mode }) => h('span', {
    className: 'tpcowork-guide-theme-preview', 'data-theme-mode': mode, 'aria-hidden': true,
  },
  h('span', { className: 'tpcowork-guide-theme-sidebar' }),
  h('span', { className: 'tpcowork-guide-theme-canvas' },
    h('span', { className: 'tpcowork-guide-theme-bar' }),
    h('span', { className: 'tpcowork-guide-theme-line' }),
    h('span', { className: 'tpcowork-guide-theme-line tpcowork-guide-theme-line-short' })));

  const ProcessPreview = ({ mode }) => {
    if (mode === 'compact') {
      return h('span', { className: 'tpcowork-guide-process-preview', 'data-process-mode': mode, 'aria-hidden': true },
        h('span', { className: 'tpcowork-guide-process-result' }));
    }
    if (mode === 'standard') {
      return h('span', { className: 'tpcowork-guide-process-preview', 'data-process-mode': mode, 'aria-hidden': true },
        h('span', { className: 'tpcowork-guide-process-step' }),
        h('span', { className: 'tpcowork-guide-process-result' }));
    }
    return h('span', { className: 'tpcowork-guide-process-preview', 'data-process-mode': mode, 'aria-hidden': true },
      h('span', { className: 'tpcowork-guide-process-step' }),
      h('span', { className: 'tpcowork-guide-process-step tpcowork-guide-process-step-mid' }),
      h('span', { className: 'tpcowork-guide-process-result' }));
  };

  const Choice = ({ name, value, title, body, visual, selected, onSelect }) => h('label', {
    className: 'tpcowork-guide-choice', 'data-selected': String(selected),
  },
  visual ? h('span', { className: 'tpcowork-guide-choice-visual', 'aria-hidden': true }, visual) : null,
  h('span', { className: 'tpcowork-guide-choice-copy' },
    h('span', { className: 'tpcowork-guide-choice-title' }, title),
    body ? h('span', { className: 'tpcowork-guide-choice-body' }, body) : null),
  h('input', { type: 'radio', name, value, checked: selected, onChange: () => onSelect(value) }));

  const Page = ({ step, eyebrow, title, subtitle, badge, children, action }) => h('div', {
    key: step, className: 'tpcowork-guide-page', 'data-guide-step': step, 'data-testid': `guide-step-${step}`,
  },
  h('header', { className: 'tpcowork-guide-copy' },
    eyebrow || badge ? h('div', { className: 'tpcowork-guide-eyebrow' },
      eyebrow ?? null,
      badge ? h('span', { className: 'tpcowork-guide-badge' }, badge) : null) : null,
    h('div', { className: 'tpcowork-guide-heading' },
      h('h1', { tabIndex: -1 }, title)),
    h('p', null, subtitle)),
  h('div', { className: 'tpcowork-guide-options' }, children),
  action ? h('div', { className: 'tpcowork-guide-actions' }, action) : null);

  return function FirstRunGuide({ t, useGuide, finish, theme, preferences, locale, work }) {
    const open = useGuide(value => value);
    const [rawStep, setStep] = useState(FIRST_RUN_STEPS[0]);
    const [confirmSkip, setConfirmSkip] = useState(false);
    const root = useRef(null);
    const appearance = useSyncExternalStore(theme.subscribe, theme.get);
    const followSystem = useSyncExternalStore(preferences.subscribe, () => preferences.get().followSystemLanguage);
    const language = useSyncExternalStore(locale.subscribe, locale.get);
    const working = useSyncExternalStore(work.subscribe, work.get);
    const step = resolveFirstRunStep(rawStep);
    useEffect(() => {
      if (open) {
        setStep(FIRST_RUN_STEPS[0]);
        setConfirmSkip(false);
      }
    }, [open]);
    useEffect(() => {
      if (!open || step === 'welcome') return;
      root.current?.querySelector('h1')?.focus({ preventScroll: true });
    }, [open, step]);
    if (!open) return null;
    const index = FIRST_RUN_STEPS.indexOf(step);
    const go = offset => setStep(FIRST_RUN_STEPS[Math.max(0, Math.min(FIRST_RUN_STEPS.length - 1, index + offset))]);
    const next = h(primitives.Button, {
      variant: 'primary', size: 'md', className: 'tpcowork-guide-primary', onClick: () => go(1),
    }, t('guideNext'), arrowRight());
    const fallbackVersion = t('aboutVersionValue');
    const version = (typeof appVersion === 'string' ? appVersion.trim() : '')
      || (typeof fallbackVersion === 'string' && fallbackVersion !== 'aboutVersionValue' ? fallbackVersion.trim() : '');
    const selectedLanguage = followSystem ? 'system' : language.active;
    const activeLanguageLabel = followSystem
      ? t('languageSystem')
      : language.locales.find(row => row.id === language.active)?.label ?? language.active;
    const activeThemeLabel = t(`appearanceTheme_${appearance.preference ?? 'system'}`);
    const activeFontSize = appearance.fontSizes?.text ?? 14;
    const activeFontLabel = FIRST_RUN_FONT_SIZES.includes(activeFontSize)
      ? `${t(`guideFont_${activeFontSize}`)} · ${activeFontSize}px`
      : `${activeFontSize}px`;
    const activeProcess = working?.process ?? 'detailed';
    const activeProcessLabel = FIRST_RUN_PROCESSES.includes(activeProcess)
      ? t(`guideProcess_${activeProcess}`)
      : activeProcess;

    let page;
    if (step === 'welcome') {
      const overviewItems = [
        { id: 'language', label: t('interfaceLanguage'), glyph: globeIcon(16) },
        { id: 'theme', label: t('interfaceTheme'), glyph: paletteIcon(16) },
        { id: 'fontSize', label: t('appearanceTextSize'), glyph: typeIcon(16) },
        { id: 'process', label: t('guideProcessShort'), glyph: layersIcon(16) },
      ];
      page = h(Page, {
        step,
        eyebrow: brandIcon
          ? h('span', { className: 'tpcowork-guide-logo' }, h('img', { src: brandIcon, alt: '', width: 44, height: 44, draggable: false }))
          : null,
        title: t('guideWelcomeTitle'),
        subtitle: t('guideWelcomeBody'),
        badge: version ? `${t('preview')} · v${version}` : t('preview'),
        action: h(primitives.Button, {
          variant: 'primary', size: 'md', className: 'tpcowork-guide-primary', onClick: () => go(1),
        }, t('guideStart'), arrowRight()),
      },
      h('div', { className: 'tpcowork-guide-card' },
        h('span', { className: 'tpcowork-guide-card-label' }, t('guideContents')),
        h('ul', { className: 'tpcowork-guide-overview', 'data-testid': 'guide-overview-items' },
          overviewItems.map((item, itemIndex) => h('li', { key: item.id, className: 'tpcowork-guide-overview-item' },
            h('span', { className: 'tpcowork-guide-overview-icon', 'aria-hidden': true }, item.glyph),
            h('span', { className: 'tpcowork-guide-overview-text' }, item.label),
            h('span', { className: 'tpcowork-guide-overview-num', 'aria-hidden': true }, `0${itemIndex + 1}`)))),
        h('p', { className: 'tpcowork-guide-card-note' }, t('guideWelcomeNote'))));
    } else if (step === 'language') {
      page = h(Page, {
        step,
        eyebrow: h('span', { className: 'tpcowork-guide-step-icon', 'aria-hidden': true }, globeIcon(18)),
        title: t('guideLanguageTitle'),
        subtitle: t('guideLanguageBody'),
        action: next,
      },
      h('div', { role: 'radiogroup', 'aria-label': t('guideLanguageTitle') },
        h(Choice, {
          name: 'tpcowork-guide-language', value: 'system', title: t('languageSystem'), body: t('guideLanguageSystemBody'),
          visual: h('span', { className: 'tpcowork-guide-glyph-badge' }, globeIcon(18)),
          selected: selectedLanguage === 'system', onSelect: locale.choose,
        }),
        ...language.locales.map(row => h(Choice, {
          key: row.id, name: 'tpcowork-guide-language', value: row.id, title: row.label,
          visual: h('span', { className: 'tpcowork-guide-glyph-badge tpcowork-guide-locale-badge', 'data-glyph': localeBadge(row.id) }),
          selected: selectedLanguage === row.id, onSelect: locale.choose,
        }))));
    } else if (step === 'theme') {
      page = h(Page, {
        step,
        eyebrow: h('span', { className: 'tpcowork-guide-step-icon', 'aria-hidden': true }, paletteIcon(18)),
        title: t('guideThemeTitle'),
        subtitle: t('guideThemeBody'),
        action: next,
      },
      h('div', { role: 'radiogroup', 'aria-label': t('guideThemeTitle') },
        ...['light', 'dark', 'system'].map(mode => h(Choice, {
          key: mode, name: 'tpcowork-guide-theme', value: mode,
          title: t(`appearanceTheme_${mode}`), body: t(`guideTheme_${mode}`),
          visual: h(ThemePreview, { mode }),
          selected: appearance.preference === mode, onSelect: theme.choose,
        }))));
    } else if (step === 'fontSize') {
      page = h(Page, {
        step,
        eyebrow: h('span', { className: 'tpcowork-guide-step-icon', 'aria-hidden': true }, typeIcon(18)),
        title: t('guideFontTitle'),
        subtitle: t('guideFontBody'),
        action: next,
      },
      h('div', { role: 'radiogroup', 'aria-label': t('guideFontTitle') },
        ...FIRST_RUN_FONT_SIZES.map(px => h(Choice, {
          key: px, name: 'tpcowork-guide-font', value: String(px),
          title: `${t(`guideFont_${px}`)} · ${px}px`, body: t(`guideFont_${px}_body`),
          visual: h('span', { className: 'tpcowork-guide-font-sample', 'data-glyph': 'Aa', style: { fontSize: `${px}px` } }),
          selected: appearance.fontSizes.text === px,
          onSelect: value => theme.chooseFontSize(Number(value)),
        }))));
    } else if (step === 'process') {
      page = h(Page, {
        step,
        eyebrow: h('span', { className: 'tpcowork-guide-step-icon', 'aria-hidden': true }, layersIcon(18)),
        title: t('guideProcessTitle'),
        subtitle: t('guideProcessBody'),
        action: next,
      },
      h('div', { role: 'radiogroup', 'aria-label': t('guideProcessTitle') },
        ...FIRST_RUN_PROCESSES.map(mode => h(Choice, {
          key: mode, name: 'tpcowork-guide-process', value: mode,
          title: t(`guideProcess_${mode}`), body: t(`guideProcess_${mode}_body`),
          visual: h(ProcessPreview, { mode }),
          selected: activeProcess === mode, onSelect: work.chooseProcess,
        }))));
    } else {
      const summaryRows = [
        [t('interfaceLanguage'), activeLanguageLabel],
        [t('interfaceTheme'), activeThemeLabel],
        [t('appearanceTextSize'), activeFontLabel],
        [t('guideProcessShort'), activeProcessLabel],
      ];
      page = h(Page, {
        step,
        title: t('guideDoneTitle'),
        subtitle: t('guideDoneBody'),
        action: h(primitives.Button, {
          variant: 'primary', size: 'md', className: 'tpcowork-guide-primary', onClick: () => finish('done'),
        }, t('guideStartUsing'), arrowRight()),
      },
      h('div', { className: 'tpcowork-guide-success-card', 'data-testid': 'guide-summary-card' },
        h('div', { className: 'tpcowork-guide-success', 'aria-hidden': true },
          h('span', { className: 'tpcowork-guide-success-ring' }, checkMark())),
        h('dl', { className: 'tpcowork-guide-summary' },
          summaryRows.map(([label, value]) => h('div', { key: label, className: 'tpcowork-guide-summary-row' },
            h('dt', null, label),
            h('dd', null, value))))));
    }
    return h('div', {
      ref: root, className: 'tpcowork-guide', role: 'dialog', 'aria-modal': true, 'aria-label': t('guideTitle'),
      lang: language.active, 'data-testid': 'first-run-guide',
    },
    h('header', { className: 'tpcowork-guide-progress' },
      h('div', { className: 'tpcowork-guide-brand', 'aria-hidden': true },
        brandIcon ? h('img', { src: brandIcon, alt: '', width: 20, height: 20, draggable: false }) : null,
        h('span', null, t('brand'))),
      h('ol', { 'aria-label': t('guideProgress') }, FIRST_RUN_STEPS.map((item, at) => h('li', {
        key: item,
        'aria-current': item === step ? 'step' : undefined,
        'data-state': at < index ? 'done' : at === index ? 'current' : 'upcoming',
      }, h('span', { className: 'tpcowork-guide-sr' }, at + 1)))),
      h('span', { className: 'tpcowork-guide-step-counter' }, `${index + 1} / ${FIRST_RUN_STEPS.length}`)),
    h('main', { className: 'tpcowork-guide-main' }, page),
    h('nav', { className: 'tpcowork-guide-navigation', 'aria-label': t('guideNavigation') },
      step === 'welcome'
        ? h('span')
        : h('button', { type: 'button', className: 'tpcowork-guide-nav-back', onClick: () => go(-1) }, arrowLeft(), t('guideBack')),
      step === 'success'
        ? h('span')
        : h('button', { type: 'button', className: 'tpcowork-guide-nav-skip', onClick: () => setConfirmSkip(true) }, t('guideSkip'))),
    h(primitives.Modal, {
      open: confirmSkip, title: t('guideSkipTitle'), closeLabel: t('guideContinue'), onClose: () => setConfirmSkip(false),
      // As the reference confirmation: its two footer buttons are the only ways out (Escape still continues).
      showCloseButton: false, className: 'tpcowork-guide-dialog',
      footer: h(React.Fragment, null,
        h(primitives.Button, { variant: 'outline', autoFocus: true, onClick: () => setConfirmSkip(false) }, t('guideContinue')),
        h(primitives.Button, { variant: 'primary', onClick: () => { setConfirmSkip(false); finish('skipped'); } }, t('guideSkip'))),
    }, h('p', { className: 'tpcowork-guide-dialog-body' }, t('guideSkipBody'))));
  };
}
