/** Create a Client plugin using the host's React instance and the bundle's visual resources. */
export function createPlugin(React, ReactDOM, primitives, tokens, css, locales, defaultSidebarWidth, brandIcon, classes, appVersion = '', partnerPortrait = '') {
  const id = '@tpcowork/dsh-ui';
  const h = React.createElement;
  const Brand = ({ t }) => h('span', { className: 'tpcowork-brand' },
    h('span', { className: 'tpcowork-brand-name' }, t('brand')));
  const Mark = () => h('img', { className: 'tpcowork-brand-mark', src: brandIcon, alt: '', width: 24, height: 24, 'aria-hidden': true });
  // The reference product greets by the hour: morning from 5, afternoon from 12, evening from 18.
  const Greeting = ({ t }) => {
    const hour = new Date().getHours();
    const hello = hour >= 5 && hour < 12 ? 'greetingMorning' : hour >= 12 && hour < 18 ? 'greetingAfternoon' : 'greetingEvening';
    return h('div', { className: 'tpcowork-hero-greeting' },
      h('h1', { className: 'tpcowork-greeting' }, h('span', null, t(hello)), h('span', null, t('greetingTitle'))),
      h('p', { className: 'tpcowork-greeting-subtitle' }, t('greetingSubtitle')));
  };
  // Settings is a full-window page, so its close control reads as a way back, as in the reference product.
  const BackToWorkspace = ({ t }) => t('backToWorkspace');
  // The page shows the active section's name as its title. DSH keeps the selection inside the shell, so this header
  // action follows the navigation row marked current and hands its label to the stylesheet as a custom property.
  const SectionTitle = ({ browserLabel, mailPhoneLabel, usageLabel, appearanceLabel }) => {
    const ref = React.useRef(null);
    React.useEffect(() => {
      const panel = ref.current?.closest('[role="dialog"]');
      const nav = panel?.querySelector('nav');
      if (!panel || !nav) return undefined;
      const sync = () => {
        const labelOfBrowser = browserLabel?.();
        const labelOfMailPhone = mailPhoneLabel?.();
        const labelOfUsage = usageLabel?.();
        for (const button of nav.querySelectorAll('button')) {
          const icon = button.querySelector('svg');
          if (icon && labelOfBrowser && button.textContent.trim() === labelOfBrowser) icon.dataset.tpcoworkNavIcon = 'browser';
          if (icon && labelOfMailPhone && button.textContent.trim() === labelOfMailPhone) icon.dataset.tpcoworkNavIcon = 'mail-phone';
          if (icon && labelOfUsage && button.textContent.trim() === labelOfUsage) icon.dataset.tpcoworkNavIcon = 'usage';
          if (icon && appearanceLabel && button.textContent.trim() === appearanceLabel) icon.dataset.tpcoworkNavIcon = 'appearance';
        }
        const label = nav.querySelector('[aria-current="true"]')?.textContent?.trim() ?? '';
        panel.style.setProperty('--tpcowork-settings-title', JSON.stringify(label));
      };
      sync();
      const observer = new MutationObserver(sync);
      observer.observe(nav, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['aria-current'] });
      return () => { observer.disconnect(); panel.style.removeProperty('--tpcowork-settings-title'); };
    }, []);
    return h('span', { ref, hidden: true });
  };
  const immersiveTitlebar = createImmersiveTitlebar();
  const TaskDock = createTaskDock(React, ReactDOM.createPortal);
  const SettingsLauncher = createSettingsLauncher(React, primitives);
  const LoginGate = createLoginGate(React, primitives, brandIcon, immersiveTitlebar);
  const FirstRunGuide = createFirstRunGuide(React, primitives, appVersion, brandIcon, partnerPortrait, ReactDOM.createPortal, immersiveTitlebar);
  const SettingsSidebarChrome = createSettingsSidebarChrome(React, ReactDOM, primitives, SettingsLauncher, classes.settings);
  const generalPreferences = createGeneralPreferences();
  const ShortcutSettings = createShortcutSettings(React, primitives);
  const NavigationControls = createNavigationControls(React, ReactDOM.createPortal, primitives, classes);
  const SessionSearchControl = createSessionSearchControl(React, ReactDOM.createPortal, primitives);
  const ModelControls = createModelControls(React, ReactDOM.createPortal, primitives);
  const feedbackToast = createFloatingToast(React, ReactDOM.createPortal);
  const HelpMenu = createHelpMenu(React, ReactDOM.createPortal, primitives, brandIcon, classes.frame.frame, feedbackToast, appVersion);
  const UpdateCard = createUpdateCard(React, ReactDOM.createPortal, primitives, feedbackToast, classes);
  // With the archive filter hidden, a view saved as "show" or "only archived" would strand archived rows in the
  // sidebar. The filter lives in the workspace browser's view store, which its slot registration carries.
  const keepArchivedHidden = slots => {
    let release;
    const bind = () => {
      release?.();
      release = undefined;
      const view = slots.entries('sidebar.workspaces').map(entry => entry.store?.create?.()).find(store => store?.actions?.setArchivedFilter);
      if (!view) return;
      const reset = () => { if ((view.getSnapshot().archivedFilter ?? 'default') !== 'default') view.actions.setArchivedFilter('default'); };
      reset();
      release = view.subscribe(reset);
    };
    bind();
    const unsubscribe = slots.subscribe('sidebar.workspaces', bind);
    return () => { unsubscribe(); release?.(); };
  };
  return {
    inject: ['theme', 'slots', 'locale', 'layout', 'configForms'],
    apply(ctx) {
      ctx.effect(() => () => immersiveTitlebar.dispose(), 'tpcowork: immersive titlebar lifetime');
      ctx.effect(() => adaptSidebar(ctx.slots, 264, defaultSidebarWidth), 'tpcowork: sidebar width');
      ctx.effect(() => keepArchivedHidden(ctx.slots), 'tpcowork: archived sessions stay out of the sidebar');
      installComposerCommandMenuFilter(ctx);
      // Group desktop pet Agent sessions into a hidden virtual section so DSH never lists them under Ungrouped.
      ctx.inject(['sessions', 'uiWorkspace'], scope => {
        if (typeof scope.uiWorkspace?.registerSessionGroup !== 'function') return;
        const listeners = new Set();
        const readPetSessionIds = () => {
          const snap = scope.sessions.list.getSnapshot();
          const ids = Array.isArray(snap?.ids) ? snap.ids : Object.keys(snap?.byId ?? {});
          return ids.filter(sessionId => typeof sessionId === 'string' && sessionId.startsWith('dsh-pet-'));
        };
        let snapshot = { key: 'tpcowork:pet-sessions', label: '', sessionIds: readPetSessionIds() };
        const sync = () => {
          const nextIds = readPetSessionIds();
          if (nextIds.length === snapshot.sessionIds.length && nextIds.every((id, index) => id === snapshot.sessionIds[index])) return;
          snapshot = { ...snapshot, sessionIds: nextIds };
          for (const listener of listeners) listener();
        };
        scope.effect(() => {
          const off = scope.sessions.list.subscribe(sync);
          sync();
          return () => { off(); listeners.clear(); };
        }, 'tpcowork: track pet sessions');
        scope.effect(() => scope.uiWorkspace.registerSessionGroup({
          getSnapshot: () => snapshot,
          subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        }), 'tpcowork: hide pet sessions group');
      });
      ctx.effect(() => ctx.theme.overrideTokens(id, tokens), 'tpcowork: theme overrides');
      ctx.effect(() => ctx.locale.register('tpcowork', locales), 'tpcowork: localized labels');
      // Whole-window interface zoom: single source of truth shared by onboarding, account menu, Appearance, and ⌘+/⌘-/⌘0.
      const zoom = createWindowZoom(window.dshDesktop?.browserAutomation);
      ctx.effect(() => () => zoom.dispose(), 'tpcowork: interface zoom lifetime');
      ctx.effect(() => zoom.listen(), 'tpcowork: interface zoom keys');
      const zoomKeys = action => ctx.get('shortcuts')?.describeBinding(ZOOM_BINDINGS[action][0]).keys;
      if (window.dshDesktop?.browserAutomation) ctx.inject(['shortcuts'], scope => {
        const tp = scope.locale.bind('tpcowork');
        for (const [action, label] of [['in', 'zoomIn'], ['out', 'zoomOut'], ['reset', 'zoomReset']]) {
          scope.effect(() => scope.shortcuts.registerFixed({
            id: `tpcowork.zoom.${action}`, label: () => tp(label), group: 'menus',
            keys: scope.shortcuts.describeBinding(ZOOM_BINDINGS[action][0]).keys, bindings: ZOOM_BINDINGS[action],
          }), `tpcowork: interface zoom ${action} reference`);
        }
      });
      const preferences = createInterfacePreferences(ctx);
      ctx.effect(() => () => preferences.dispose(), 'tpcowork: interface preferences lifetime');
      installGeneralSettings(ctx, React, primitives, generalPreferences);
      // First-run partner pass onboarding: language, theme, and whole-window interface zoom on the back face.
      // Shows once per device and can be reopened from General settings without touching chat work-process preferences.
      const guide = createFirstRunGuideState();
      const guideLocaleListeners = new Set();
      let guideLocaleCache = null;
      let pendingGuideLocale;
      const notifyGuideLocale = () => { for (const listener of [...guideLocaleListeners]) listener(); };
      const getGuideLocale = () => {
        const snap = ctx.locale.getSnapshot();
        const preference = pendingGuideLocale ?? preferences.source.getSnapshot().localePreference;
        if (guideLocaleCache && guideLocaleCache.snap === snap && guideLocaleCache.preference === preference) {
          return guideLocaleCache.value;
        }
        const value = { ...snap, preference };
        guideLocaleCache = { snap, preference, value };
        return value;
      };
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'tpcowork-first-run-guide', locale: 'tpcowork', inject: () => ({
          hooks: { guide: guide.source }, finish: guide.finish,
          theme: { subscribe: listener => ctx.on('theme/change', listener), get: () => ctx.theme.getTheme(),
            choose: mode => ctx.theme.setTheme(mode) },
          zoom: { subscribe: zoom.source.subscribe, get: zoom.source.getSnapshot, choose: zoom.set },
          // Single source of truth with the account menu and General settings via the native `locale` config form.
          locale: {
            subscribe: listener => {
              guideLocaleListeners.add(listener);
              const offLocale = ctx.locale.subscribe(listener);
              const offPref = preferences.source.subscribe(() => {
                if (pendingGuideLocale !== undefined && preferences.source.getSnapshot().localePreference === pendingGuideLocale) {
                  pendingGuideLocale = undefined;
                }
                listener();
              });
              return () => { guideLocaleListeners.delete(listener); offLocale(); offPref(); };
            },
            get: getGuideLocale,
            choose: localeId => {
              pendingGuideLocale = localeId;
              notifyGuideLocale();
              const write = localeId === 'system'
                ? preferences.setInterfacePreference('locale:system')
                : Promise.resolve().then(() => { ctx.locale.setLocale(localeId); });
              void write.catch(() => {
                if (pendingGuideLocale === localeId) { pendingGuideLocale = undefined; notifyGuideLocale(); }
              });
            },
          },
        }),
      }, FirstRunGuide));
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'tpcowork-first-run-guide', order: generalLayout().rows['tpcowork-first-run-guide'], locale: 'tpcowork',
      }, ({ t }) => h('div', { className: 'tpcowork-setting-row' },
        h('div', null, h('div', { className: 'tpcowork-setting-title' }, t('guideReopenTitle')),
          h('div', { className: 'tpcowork-setting-description' }, t('guideReopenDescription'))),
        // The guide is a full-window page, so Settings closes first rather than covering it.
        h(primitives.Button, { variant: 'outline', onClick: () => { primitives.closeTopModal(document); guide.show(); } }, t('guideReopen')))));
      const currentSession = () => {
        try {
          const panel = ctx.get('layout')?.panelInfo?.getSnapshot?.()?.activePanelId;
          if (panel != null) return null;
          const byId = ctx.get('sessions')?.list?.getSnapshot?.()?.byId;
          if (!byId || typeof byId !== 'object') return null;
          const row = Object.values(byId).find(item => (item?.retainedBy?.mainView ?? 0) > 0 && !item?.id?.startsWith?.('dsh-pet-'));
          if (!row?.id) return null;
          const title = typeof row.displayTitle === 'string' ? row.displayTitle.trim() : '';
          return { id: row.id, ...(title ? { title } : {}) };
        } catch {
          return null;
        }
      };
      installRendererDiagnostics(ctx, window.dshDesktop?.browserAutomation, window);
      installDiagnosticsSettings(
        ctx,
        React,
        primitives,
        generalLayout().rows['tpcowork-diagnostics'],
        window.dshDesktop?.browserAutomation,
      );
      installAppearanceSettings(ctx, React, primitives, zoom, zoomKeys);
      ctx.effect(() => resetLegacyTextFontSize(ctx.configForms), 'tpcowork: reset legacy text font size');
      ctx.inject(['remote', 'remote.session'], scope => adaptModelSettings(scope, React, ReactDOM, primitives, classes.models));
      ctx.slots.inject('settings.close', () => ctx.slots.register({
        name: 'settings.close', priority: -10, locale: 'tpcowork',
      }, BackToWorkspace));
      ctx.slots.inject('settings.action', () => ctx.slots.register({
        name: 'settings.action', id: 'tpcowork-section-title', order: -100,
        inject: () => {
          const sectionLabel = id => () => {
            const label = ctx.slots.entries('settings.section').find(row => row.options.id === id)?.options.label;
            return typeof label === 'function' ? label() : label;
          };
          // The usage section is @tpcowork/dsh-usage's; its row gets the reference product's bar chart icon.
          return { appearanceLabel: ctx.locale.bind('tpcowork')('appearanceTitle'), browserLabel: sectionLabel('@tpcowork/dsh-browser'), mailPhoneLabel: sectionLabel('mail-phone'), usageLabel: sectionLabel('usage') };
        },
      }, SectionTitle));
      ctx.slots.inject('settings.action', () => ctx.slots.register({
        name: 'settings.action', id: 'open-document', priority: -10,
      }, () => null));
      ctx.effect(() => gateComposerStats(ctx, React), 'tpcowork: developer-only composer stats');
      ctx.effect(() => resetOnboardingDeveloperMode(ctx.configForms), 'tpcowork: onboarding developer mode reset');
      ctx.inject(['sessions', 'workspaces', 'uiWorkspace', 'shortcuts'], scope => {
        const navigation = createNavigation(scope);
        scope.effect(() => () => navigation.dispose(), 'tpcowork: navigation history');
        const t = scope.locale.bind('tpcowork');
        for (const [direction, name, code] of [[-1, 'Back', 'BracketLeft'], [1, 'Forward', 'BracketRight']]) {
          scope.effect(() => scope.shortcuts.register({
            id: `tpcowork.navigation.${name.toLowerCase()}`, label: () => t(`navigation${name}`),
            aliases: [name.toLowerCase()],
            defaults: {
              ...Object.fromEntries(['desktop:macos', 'desktop:windows', 'desktop:linux']
                .map(profile => [profile, { code, modifiers: ['primary'] }])),
              ...Object.fromEntries(['web:macos', 'web:windows']
                .map(profile => [profile, { code, modifiers: ['primary', 'alt'] }])),
            },
            regions: ['page', 'editable'], modals: ['settings'],
            resolve: ({ modal }) => {
              if (modal === 'settings' && direction === -1) return { status: 'handled', run: () => primitives.closeTopModal(document) };
              if (modal !== null) return { status: 'blocked', reason: 'modal' };
              return { status: 'handled', run: () => navigation.move(direction) };
            },
          }), `tpcowork: navigate ${name.toLowerCase()}`);
        }
        scope.slots.inject('shell.overlay', () => scope.slots.register({
          name: 'shell.overlay', id: 'tpcowork-navigation', locale: 'tpcowork',
          inject: () => ({ navigation, shortcuts: scope.shortcuts }),
        }, NavigationControls));
      });
      const account = createTpcoworkHubAccount(window.dshDesktop?.tpcoworkHub,
        mode => ctx.get('remote.toolboxTpcoworkHub')?.selectLoginAuthMode?.({ mode }));
      ctx.effect(() => () => account.dispose(), 'tpcowork: TpcoworkHub account lifetime');
      const hasRunningTask = () => {
        try {
          const statusMap = ctx.get('uiSession')?.sessionStatus?.getSnapshot?.();
          if (statusMap && typeof statusMap.entries === 'function') {
            for (const [sessionId, info] of statusMap.entries()) {
              if (typeof sessionId === 'string' && sessionId.startsWith('dsh-pet-')) continue;
              if (info?.running === true) return true;
            }
          }
        } catch { /* Best-effort active task detection. */ }
        return false;
      };
      const subscribeRunningTask = listener => {
        let activeOff = null;
        let disposedSub = false;
        const attach = uiSession => {
          activeOff?.();
          activeOff = null;
          if (disposedSub || typeof uiSession?.sessionStatus?.subscribe !== 'function') return;
          activeOff = uiSession.sessionStatus.subscribe(() => { listener(); });
        };
        const existing = typeof ctx.get === 'function' ? ctx.get('uiSession') : null;
        if (existing) attach(existing);
        const fork = typeof ctx.inject === 'function'
          ? ctx.inject(['uiSession'], scope => {
              attach(scope.uiSession);
              scope.effect(() => () => { activeOff?.(); activeOff = null; }, 'tpcowork: update running task watch');
            })
          : null;
        return () => {
          disposedSub = true;
          activeOff?.();
          activeOff = null;
          void fork?.dispose?.();
        };
      };
      const updateController = createUpdateController(ctx, account, window.dshDesktop, {
        appVersion,
        hasRunningTask,
        subscribeRunningTask,
      });
      ctx.effect(() => () => updateController.dispose(), 'tpcowork: client update lifetime');
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'tpcowork-update-card', locale: 'tpcowork',
        inject: () => ({ account: account.source, controller: updateController }),
      }, UpdateCard));
      // The shell owns the root and its child seats. Use its supported overlay with the existing account source.
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'tpcowork-login', locale: 'tpcowork', inject: () => ({
          account: account.source, startSignIn: account.startSignIn,
          cancelSignIn: account.cancelSignIn, refreshAccount: account.refreshAccount,
        }),
      }, LoginGate));
      const desktop = window.dshDesktop;
      if (desktop?.tpcoworkHub) {
        const feedbackRequest = method => async (request, signal) => {
          const rpc = ctx.get('remote.toolboxTpcoworkHub');
          if (typeof rpc?.[method] !== 'function') {
            const missing = new Error('Feedback service is not available');
            missing.code = 'tpcoworkhub/not-configured';
            try {
              void Promise.resolve(desktop?.browserAutomation?.request?.('diagnostics', {
                action: 'logRendererEvent',
                entry: {
                  level: 'error',
                  module: 'ui',
                  event: 'ui.feedback.service_unavailable',
                  msg: `Feedback RPC service method '${method}' is unavailable`,
                  data: { method },
                },
              })).catch(() => undefined);
            } catch { /* best-effort renderer diagnostic log */ }
            throw missing;
          }
          const result = await rpc[method](request, signal);
          if (!result?.ok) {
            const errCode = typeof result?.error?.code === 'string' ? result.error.code : 'tpcoworkhub/operation-failed';
            if (errCode === 'tpcoworkhub/session-expired') void account.refreshAccount();
            const errMsg = typeof result?.error?.message === 'string' && result.error.message
              ? result.error.message
              : `SkillHub feedback request '${method}' failed (${errCode})`;
            const failure = new Error(errMsg);
            failure.code = errCode;
            if (result?.error?.details !== undefined) failure.details = result.error.details;
            if (!signal?.aborted) {
              try {
                void Promise.resolve(desktop?.browserAutomation?.request?.('diagnostics', {
                  action: 'logRendererEvent',
                  entry: {
                    level: 'warn',
                    module: 'ui',
                    event: 'ui.feedback.rpc_failed',
                    msg: errMsg,
                    ...(typeof request?.sessionId === 'string' ? { sessionId: request.sessionId } : {}),
                    data: { method, code: errCode },
                    error: { name: 'RemoteError', message: errMsg },
                  },
                })).catch(() => undefined);
              } catch { /* best-effort renderer diagnostic log */ }
            }
            throw failure;
          }
          return result.value;
        };
        const submitFeedback = feedbackRequest('submitFeedback');
        const attachFeedbackIssue = feedbackRequest('attachFeedbackIssue');
        const listFeedbackIssues = feedbackRequest('listFeedbackIssues');
        for (const [name, workspace] of [['shell.overlay', true], ['settings.action', false]]) {
          ctx.slots.inject(name, () => ctx.slots.register({
            name, id: 'tpcowork-help', locale: 'tpcowork', order: 100,
            inject: () => ({
              submitFeedback, attachFeedbackIssue, listFeedbackIssues, account: account.source, desktop, workspace,
              ...(workspace ? { currentSession } : {}),
            }),
          }, HelpMenu));
        }
      }
      const usageAvailable = () => ctx.slots.entries('settings.section').some(entry => entry.options.id === 'usage');
      const subscribeUsage = listener => ctx.slots.subscribe('settings.section', listener);
      const openUsage = () => {
        if (!usageAvailable()) return false;
        const entry = ctx.slots.entries('sidebar.settings').find(entry => typeof entry.store?.create === 'function');
        if (!entry) return false;
        const shell = entry.store.create();
        if (entry.store.create() !== shell || typeof shell.actions?.openSection !== 'function') return false;
        shell.actions.openSection('usage');
        return true;
      };
      ctx.slots.inject('settings.launcher', () => ctx.slots.register({
        name: 'settings.launcher', priority: -10, locale: 'tpcowork', inject: () => ({
          hooks: { tpcoworkHub: account.source, interfacePreferences: preferences.source, windowZoom: zoom.source },
          setInterfacePreference: preferences.setInterfacePreference, refreshPreferences: preferences.refreshPreferences,
          startSignIn: account.startSignIn, cancelSignIn: account.cancelSignIn,
          signOut: account.signOut, refreshAccount: account.refreshAccount, openUsage, usageAvailable, subscribeUsage,
          runZoom: zoom.run, zoomKeys, onCheckUpdates: updateController.checkForUpdatesManual,
        }),
      }, SettingsLauncher));
      ctx.slots.inject('settings.action', () => ctx.slots.register({
        name: 'settings.action', id: 'tpcowork-settings-sidebar', order: -90, locale: 'tpcowork', inject: () => ({
          sections: () => ctx.slots.entries('settings.section').map(entry => ({ id: entry.options.id, order: entry.options.order ?? 0, label: typeof entry.options.label === 'function' ? entry.options.label() : entry.options.label })),
          hooks: { tpcoworkHub: account.source, interfacePreferences: preferences.source, windowZoom: zoom.source },
          setInterfacePreference: preferences.setInterfacePreference, refreshPreferences: preferences.refreshPreferences,
          startSignIn: account.startSignIn, cancelSignIn: account.cancelSignIn,
          signOut: account.signOut, refreshAccount: account.refreshAccount, openUsage, usageAvailable, subscribeUsage,
          runZoom: zoom.run, zoomKeys, onCheckUpdates: updateController.checkForUpdatesManual,
        }),
      }, SettingsSidebarChrome));
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'session-log-deepseek', priority: -10,
      }, () => null));
      // Shortcuts leave General for their own page, as in the reference product's "Keyboard shortcuts" section.
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'shortcuts', priority: -10,
      }, () => null));
      ctx.inject(['shortcuts'], scope => {
        const tp = scope.locale.bind('tpcowork');
        scope.slots.inject('settings.section', () => scope.slots.register({
          name: 'settings.section', id: 'shortcuts', order: 30, label: () => tp('shortcutTitle'), locale: 'tpcowork',
          inject: () => ({ shortcuts: scope.shortcuts }),
        }, ShortcutSettings));
      });
      // Archive notices keep Undo but drop DSH's "filter archived sessions" link, whose view no longer exists.
      for (const key of ['archived', 'stoppedAndArchived']) {
        ctx.slots.inject('workspace.toast', () => ctx.slots.register({
          name: 'workspace.toast', key, priority: -10, locale: 'workspace',
        }, ({ t, sessionId, seq, dismissToast, renderFactorySlot }) => renderFactorySlot('workspace.toast.content', {
          text: t(key === 'archived' ? 'toast.archived' : 'toast.stoppedAndArchived'), tone: 'success', holdMs: 6000, seq, onDone: dismissToast,
          actions: [{ label: t('toast.archivedUndo'), onClick: () => {
            dismissToast();
            void (ctx.get('uiWorkspace') ?? ctx.get('workspaces'))?.unarchiveSession(sessionId).catch(() => undefined);
          } }],
        })));
      }
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'developer-tools', priority: -10,
      }, () => null));
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item', id: 'current-version', priority: -10,
      }, () => null));
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'todo', order: 0, priority: -10, locale: 'tpcowork',
      }, TaskDock));
      const sessionSearchRegistry = createSessionSearchRegistry(primitives.modalSelector);
      ctx.effect(() => () => sessionSearchRegistry.dispose(), 'tpcowork: session search lifetime');
      ctx.effect(() => sessionSearchRegistry.listen(), 'tpcowork: session search keys');
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities', id: 'tpcowork-session-search', order: 10, locale: 'tpcowork',
        inject: () => ({ registry: sessionSearchRegistry, shortcuts: ctx.get('shortcuts') }),
      }, SessionSearchControl));
      ctx.inject(['shortcuts'], scope => {
        const tp = scope.locale.bind('tpcowork');
        scope.effect(() => scope.shortcuts.register({
          id: 'tpcowork.session.search', label: () => tp('sessionSearch'),
          aliases: ['find', 'find in session', 'search session', 'session search'],
          defaults: Object.fromEntries(['desktop:macos', 'desktop:windows', 'desktop:linux']
            .map(profile => [profile, { code: 'KeyF', modifiers: ['primary'] }])),
          regions: ['page', 'editable'], modals: [],
          resolve: ({ modal }) => {
            if (modal !== null) return { status: 'blocked', reason: 'modal' };
            const controller = sessionSearchRegistry.activeController();
            if (!controller) return { status: 'blocked', reason: 'unavailable' };
            return { status: 'handled', run: () => { controller.openFromShortcut(); } };
          },
        }), 'tpcowork: session search shortcut');
      });
      // Shadow the native model seat with the reference product's combined model and effort picker over the same
      // directory, and cycle the effort with its Control+T.
      ctx.inject(['shortcuts'], scope => {
        const tp = scope.locale.bind('tpcowork');
        scope.effect(() => scope.shortcuts.register({
          id: 'tpcowork.thought.cycle', label: () => tp('effortCycle'), aliases: ['effort', 'thinking'],
          // Browsers keep Control+T, so the web profiles take the plugin's Primary+Alt pattern instead.
          defaults: {
            ...Object.fromEntries(['desktop:macos', 'desktop:windows', 'desktop:linux']
              .map(profile => [profile, { code: 'KeyT', modifiers: ['control'] }])),
            ...Object.fromEntries(['web:macos', 'web:windows']
              .map(profile => [profile, { code: 'KeyT', modifiers: ['primary', 'alt'] }])),
          },
          regions: ['page', 'editable'], modals: [],
          resolve: ({ modal }) => {
            if (modal !== null) return { status: 'blocked', reason: 'modal' };
            return { status: 'handled', run: () => { ModelControls.cycleThought(); } };
          },
        }), 'tpcowork: cycle thinking level');
      });
      ctx.slots.inject('conversation.input.model', () => {
        const name = 'conversation.input.model';
        const tp = ctx.locale.bind('tpcowork');
        let current;
        let dispose;
        const sync = () => {
          const entry = ctx.slots.entries(name).find(entry => entry.locale === 'model' && (entry.options.priority ?? 0) === 0);
          if (entry === current) return;
          current = entry;
          dispose?.();
          dispose = undefined;
          if (entry === undefined) return;
          dispose = ctx.slots.register({
            name, priority: -10, locale: entry.locale, store: entry.store,
            inject: sessionId => ({ ...entry.inject(sessionId), tp, shortcuts: ctx.get('shortcuts')?.catalog }),
          }, ModelControls);
        };
        const unsubscribe = ctx.slots.subscribe(name, sync);
        try {
          sync();
        } catch (error) {
          unsubscribe();
          throw error;
        }
        return () => { unsubscribe(); dispose?.(); };
      });
      // Shadow the Schedule entries while preserving their components and business props.
      for (const [name, cell] of [['sidebar.panellist', 'id'], ['main', 'key']]) {
        ctx.slots.inject(name, () => {
          const t = ctx.locale.bind('tpcowork');
          let current;
          let dispose;
          const sync = () => {
            const entries = ctx.slots.entries(name);
            const automation = entries.some(entry => entry.locale === 'tpcowork.automation' && entry.options[cell] === 'schedules');
            const entry = automation ? undefined : entries.find(entry => entry.locale === 'schedule.manager'
              && entry.options[cell] === 'schedules' && (entry.options.priority ?? 0) === 0);
            if (entry === current) return;
            current = entry;
            dispose?.();
            dispose = undefined;
            if (entry === undefined) return;
            const Page = ({ t: upstream, ...props }) => {
              const translated = React.useCallback((key, params) =>
                key === 'title' ? t('automation') : upstream(key, params), [upstream]);
              return h(entry.component, { ...props, t: translated });
            };
            dispose = ctx.slots.register({
              name, ...entry.options, priority: -10,
              locale: entry.locale, inject: entry.inject, store: entry.store,
              ...(name === 'sidebar.panellist' ? { label: () => t('automation') } : {}),
            }, name === 'main' ? Page : entry.component);
          };
          const unsubscribe = ctx.slots.subscribe(name, sync);
          try {
            sync();
          } catch (error) {
            unsubscribe();
            throw error;
          }
          return () => { unsubscribe(); dispose?.(); };
        });
      }
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.plugin = id;
        style.textContent = css;
        document.head.appendChild(style);
        document.body.setAttribute('data-tpcowork-ui', '');
        return () => {
          style.remove();
          document.body.removeAttribute('data-tpcowork-ui');
        };
      }, 'tpcowork: presentation styles');
      const RunningStatus = createRunningStatus(React, primitives, ctx.locale);
      ctx.slots.inject('conversation.chat.running-status', () => ctx.slots.register({
        name: 'conversation.chat.running-status',
        priority: 50,
        locale: 'tpcowork',
        inject: sessionId => ({
          getEventSource: () => ctx.get('sessions')?.binding(sessionId)?.eventSource,
        }),
      }, RunningStatus));
      for (const [name, Component] of [
        ['sidebar.brand.name', Brand],
        ['sidebar.brand.mark', Mark],
        ['conversation.hero.brand.mark', Greeting],
      ]) {
        ctx.slots.inject(name, () => ctx.slots.register({
          name, id: 'tpcowork', priority: -10, locale: 'tpcowork',
        }, Component));
      }
    },
  };
}
