/** Orca-style bottom-right minimizable client update card, corner pill, release notes dialog, and centered force-update lock modal. */
function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatPublishedAt(value, locale) {
  if (value === null || value === undefined || value === '') return '';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleDateString(locale || undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function resolveUpdateErrorKey(code) {
  if (code === 'checksum-mismatch') return 'updateErrorChecksum';
  if (code === 'timeout') return 'updateErrorTimeout';
  if (code === 'network') return 'updateErrorNetwork';
  if (code === 'server-error') return 'updateErrorServer';
  if (code === 'unsupported' || code === 'invalid-extension') return 'updateErrorUnsupported';
  if (code === 'install-failed' || code === 'launch-failed' || code === 'prepare-failed' || code === 'reveal-failed') {
    return 'updateErrorInstall';
  }
  return 'updateErrorGeneric';
}

export function createUpdateCard(React, createPortal, primitives, { FloatingToastStack }) {
  const h = React.createElement;
  const { acquireOverlayInert, Modal, Button } = primitives;

  const minimizeIcon = () => h('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true,
  }, h('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 }));

  const spinnerIcon = () => h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 2.2, strokeLinecap: 'round', className: 'tpcowork-update-spinner', 'aria-hidden': true,
  }, h('path', { d: 'M21 12a9 9 0 1 1-6.219-8.56' }));

  const downloadIcon = () => h('svg', {
    width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
  h('polyline', { points: '7 10 12 15 17 10' }),
  h('line', { x1: 12, y1: 15, x2: 12, y2: 3 }));

  const checkCircleIcon = () => h('svg', {
    width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('path', { d: 'M22 11.08V12a10 10 0 1 1-5.93-9.14' }),
  h('polyline', { points: '22 4 12 14.01 9 11.01' }));

  const alertIcon = () => h('svg', {
    width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
  },
  h('circle', { cx: 12, cy: 12, r: 10 }),
  h('line', { x1: 12, y1: 8, x2: 12, y2: 12 }),
  h('line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }));

  const chevronIcon = expanded => h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
    className: 'tpcowork-force-update-chevron',
    'data-expanded': expanded ? 'true' : 'false',
    'aria-hidden': true,
  }, h('polyline', { points: '6 9 12 15 18 9' }));

  function ForceUpdateLockModal({ host, ui, controller, t }) {
    const surfaceRef = React.useRef(null);

    // Lock every background workbench surface with shared ref-counted inert while keeping native titlebar controls accessible.
    React.useLayoutEffect(() => {
      const overlay = surfaceRef.current?.closest('[data-dsh-modal-part="overlay"]');
      if (!overlay || typeof acquireOverlayInert !== 'function') return undefined;
      const doc = overlay.ownerDocument;
      const root = doc.documentElement;
      const captionMenu = '[data-windows-menu]';
      const blocked = new Map();
      const lockBackground = () => {
        for (const element of doc.body.children) {
          if (element === overlay || element.matches('script, style, link') || blocked.has(element)) continue;
          if (root.hasAttribute('data-windows-titlebar') && element.matches(captionMenu)) continue;
          blocked.set(element, {
            ariaHidden: element.getAttribute('aria-hidden'),
            releaseInert: acquireOverlayInert(element),
          });
          element.setAttribute('aria-hidden', 'true');
        }
      };
      lockBackground();
      const observer = new MutationObserver(lockBackground);
      observer.observe(doc.body, { childList: true });
      const allowCaptionTab = event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey
          || !root.hasAttribute('data-windows-titlebar') || root.hasAttribute('data-fullscreen')) return;
        const active = doc.activeElement;
        const menu = doc.body.querySelector(`:scope > ${captionMenu}`);
        if (menu && (overlay.contains(active) || active === menu)) event.stopPropagation();
      };
      doc.body.addEventListener('keydown', allowCaptionTab);
      return () => {
        observer.disconnect();
        doc.body.removeEventListener('keydown', allowCaptionTab);
        for (const [element, { ariaHidden, releaseInert }] of blocked) {
          releaseInert();
          if (ariaHidden === null) element.removeAttribute('aria-hidden');
          else element.setAttribute('aria-hidden', ariaHidden);
        }
      };
    }, []);

    const release = host.release;
    if (!release) return null;

    const version = release.version;
    const currentVersion = host.currentVersion || '0.0.0';
    const versionsBehind = typeof host.versionsBehind === 'number' && host.versionsBehind > 0 ? host.versionsBehind : 0;
    const isLinux = host.platform === 'linux';
    const isMac = host.platform === 'macos';
    const isWindows = host.platform === 'windows';
    const isLinuxFallback = isLinux && host.phase === 'ready' && (Boolean(ui.revealed) || Boolean(ui.installError));

    let forcePhase = host.phase;
    if (ui.installing) forcePhase = 'installing';
    else if (isLinuxFallback) forcePhase = 'linux-fallback';
    else if (ui.revealed) forcePhase = 'revealed';
    else if (ui.installError) forcePhase = 'error';

    const titleKey = forcePhase === 'available'
      ? 'forceUpdateTitleAvailable'
      : forcePhase === 'downloading' || forcePhase === 'verifying'
        ? 'forceUpdateTitleDownloading'
        : forcePhase === 'ready' || forcePhase === 'installing' || forcePhase === 'linux-fallback' || forcePhase === 'revealed'
          ? 'forceUpdateTitleReady'
          : 'forceUpdateTitleError';

    const iconTone = forcePhase === 'error'
      ? 'error'
      : forcePhase === 'ready' || forcePhase === 'installing' || forcePhase === 'linux-fallback' || forcePhase === 'revealed'
        ? 'ready'
        : 'progress';

    const statusIcon = iconTone === 'error'
      ? alertIcon()
      : iconTone === 'ready'
        ? checkCircleIcon()
        : downloadIcon();

    const summaryText = versionsBehind > 0
      ? t('forceUpdateBehindSummary', {
          currentVersion,
          version,
          versionsBehind: String(versionsBehind),
        })
      : t('forceUpdateBehindSummaryGeneric', { currentVersion, version });

    const errorCode = ui.installError || host.error || '';
    const errorMessage = t(resolveUpdateErrorKey(errorCode));
    const releaseSize = formatFileSize(release.fileSize);
    const releaseDate = formatPublishedAt(release.publishedAt, t('feedbackLocale'));
    const notesMeta = [releaseSize, releaseDate].filter(Boolean).join(' · ');

    const renderStatePanel = () => {
      if (forcePhase === 'available' || forcePhase === 'downloading' || forcePhase === 'verifying') {
        const isVerifying = forcePhase === 'verifying';
        const isPreparing = forcePhase === 'available';
        const fillWidth = isVerifying ? 100 : isPreparing ? 0 : Math.max(0, Math.min(100, host.percent));
        const progressLabel = isVerifying
          ? t('forceUpdateVerifying')
          : isPreparing
            ? t('forceUpdatePreparing')
            : t('forceUpdateDownloadingPercent', { percent: String(host.percent) });
        const transferredText = !isVerifying && !isPreparing && host.totalBytes > 0
          ? `${formatFileSize(host.downloadedBytes) || '0 B'} / ${formatFileSize(host.totalBytes)}`
          : '';

        return h('div', { className: 'tpcowork-force-update-panel' },
          h('div', {
            className: 'tpcowork-force-update-progress-track',
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': fillWidth,
            'aria-label': progressLabel,
          }, h('div', {
            className: 'tpcowork-force-update-progress-fill',
            'data-verifying': isVerifying || isPreparing ? 'true' : undefined,
            style: { width: isPreparing ? '18%' : `${fillWidth}%` },
          })),
          h('div', { className: 'tpcowork-force-update-progress-meta' },
            h('span', { className: 'tpcowork-force-update-progress-label', 'data-testid': 'force-update-progress-text' }, progressLabel),
            transferredText
              ? h('span', { className: 'tpcowork-force-update-progress-bytes' }, transferredText)
              : null));
      }

      if (forcePhase === 'installing') {
        return h('div', { className: 'tpcowork-force-update-panel tpcowork-force-update-panel-ready' },
          h('div', { className: 'tpcowork-force-update-status-row' },
            spinnerIcon(),
            h('span', null, t(isLinux ? 'forceUpdateLinuxLaunching' : 'updateInstalling'))));
      }

      if (forcePhase === 'ready') {
        const readyMessage = isWindows && typeof ui.autoRestartSeconds === 'number'
          ? t('forceUpdateReadyCountdown', { seconds: String(ui.autoRestartSeconds) })
          : isLinux
            ? t('forceUpdateLinuxLaunching')
            : t('forceUpdateReadyGeneric');
        return h('div', { className: 'tpcowork-force-update-panel tpcowork-force-update-panel-ready' },
          h('div', { className: 'tpcowork-force-update-status-row', 'data-testid': 'force-update-countdown' },
            h('span', { className: 'tpcowork-update-dot', 'data-phase': 'ready', 'aria-hidden': true }),
            h('span', null, readyMessage)));
      }

      if (forcePhase === 'linux-fallback' || forcePhase === 'revealed') {
        const fileName = ui.revealed?.fileName || release.fileName || '';
        const debFile = fileName.endsWith('.deb') ? fileName : '';
        const guideKey = isLinux
          ? (ui.installError ? 'forceUpdateLinuxFallbackBody' : 'forceUpdateLinuxRevealedBody')
          : 'updateRevealedGenericBody';
        return h('div', { className: 'tpcowork-force-update-panel' },
          h('p', { className: 'tpcowork-force-update-guide', 'data-testid': 'force-update-linux-guide' }, t(guideKey)),
          fileName
            ? h('div', { className: 'tpcowork-force-update-file-row' },
                h('span', { className: 'tpcowork-force-update-file-label' }, t('forceUpdatePackageFileLabel')),
                h('code', { className: 'tpcowork-force-update-file-name', 'data-testid': 'force-update-file-name' }, fileName))
            : null,
          debFile
            ? h('div', { className: 'tpcowork-update-command', 'data-testid': 'force-update-command' }, `sudo dpkg -i "${debFile}"`)
            : null);
      }

      const showResumeHint = host.phase === 'error'
        && host.downloadedBytes > 0
        && host.totalBytes > 0
        && errorCode !== 'checksum-mismatch';
      return h('div', { className: 'tpcowork-force-update-panel tpcowork-force-update-panel-error', role: 'alert', 'data-testid': 'force-update-error' },
        h('p', { className: 'tpcowork-force-update-error-message' }, errorMessage),
        showResumeHint
          ? h('p', { className: 'tpcowork-force-update-resume-hint' }, t('forceUpdateResumeHint', { percent: String(host.percent) }))
          : null);
    };

    const renderFooter = () => {
      if (forcePhase === 'available' || forcePhase === 'downloading' || forcePhase === 'verifying') {
        return null;
      }

      if (forcePhase === 'installing') {
        return h('div', { className: 'tpcowork-force-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-force-update-btn tpcowork-force-update-btn-primary',
            'data-testid': 'force-update-installing',
            disabled: true,
          }, spinnerIcon(), t('updateInstalling')));
      }

      if (forcePhase === 'ready') {
        return h('div', { className: 'tpcowork-force-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-force-update-btn tpcowork-force-update-btn-primary',
            'data-testid': isLinux ? 'force-update-reinstall' : 'force-update-restart',
            'data-modal-autofocus': true,
            onClick: () => controller.triggerForceInstall(),
          }, t(isLinux ? 'forceUpdateReinstall' : isMac ? 'updateOpenInstaller' : 'updateRestartNow')));
      }

      if (forcePhase === 'linux-fallback' || forcePhase === 'revealed') {
        return h('div', { className: 'tpcowork-force-update-actions tpcowork-force-update-actions-dual' },
          h('button', {
            type: 'button',
            className: 'tpcowork-force-update-btn tpcowork-force-update-btn-primary',
            'data-testid': 'force-update-reinstall',
            'data-modal-autofocus': true,
            onClick: () => controller.triggerForceInstall(),
          }, t('forceUpdateReinstall')),
          h('button', {
            type: 'button',
            className: 'tpcowork-force-update-btn tpcowork-force-update-btn-secondary',
            'data-testid': 'force-update-open-folder',
            onClick: () => controller.revealForceInstaller(),
          }, t('forceUpdateOpenFolder')));
      }

      return h('div', { className: 'tpcowork-force-update-actions' },
        h('button', {
          type: 'button',
          className: 'tpcowork-force-update-btn tpcowork-force-update-btn-primary',
          'data-testid': 'force-update-retry',
          'data-modal-autofocus': true,
          onClick: () => controller.retryInstallOrDownload(),
        }, t(ui.installError && host.phase === 'ready' ? 'updateRetryInstall' : 'updateRetryDownload')));
    };

    const notesSection = h('div', { className: 'tpcowork-force-update-notes' },
      h('button', {
        type: 'button',
        className: 'tpcowork-force-update-notes-toggle',
        'data-testid': 'force-update-notes-toggle',
        'aria-expanded': String(Boolean(ui.forceNotesExpanded)),
        onClick: () => controller.toggleForceNotes(),
      },
      h('span', { className: 'tpcowork-force-update-notes-label' },
        t(ui.forceNotesExpanded ? 'forceUpdateHideNotes' : 'forceUpdateViewNotes')),
      h('span', { className: 'tpcowork-force-update-notes-meta' },
        notesMeta ? h('span', null, notesMeta) : null,
        chevronIcon(Boolean(ui.forceNotesExpanded)))),
      ui.forceNotesExpanded
        ? h('div', { className: 'tpcowork-force-update-notes-body', 'data-testid': 'force-update-notes-body' },
            release.releaseNotes && release.releaseNotes.trim()
              ? release.releaseNotes.trim()
              : t('updateReleaseNotesEmpty'))
        : null);

    return h(Modal, {
      open: true,
      headless: true,
      onClose: () => {},
      title: t(titleKey),
      className: 'tpcowork-force-update-modal',
    },
    h('section', {
      ref: surfaceRef,
      className: 'tpcowork-force-update-card',
      'data-testid': 'force-update-modal',
      'data-phase': forcePhase,
      'aria-labelledby': 'tpcowork-force-update-title',
      'aria-describedby': 'tpcowork-force-update-summary',
    },
    h('header', { className: 'tpcowork-force-update-header' },
      h('div', { className: 'tpcowork-force-update-icon', 'data-tone': iconTone, 'aria-hidden': true }, statusIcon),
      h('div', { className: 'tpcowork-force-update-heading' },
        h('h2', { id: 'tpcowork-force-update-title', className: 'tpcowork-force-update-title' }, t(titleKey)),
        h('div', { className: 'tpcowork-force-update-versions' },
          h('span', { className: 'tpcowork-update-version-badge' }, `v${currentVersion} → v${version}`),
          versionsBehind > 0
            ? h('span', { className: 'tpcowork-force-update-behind-badge' }, t('forceUpdateBehindBadge', { versionsBehind: String(versionsBehind) }))
            : null))),
    h('p', {
      id: 'tpcowork-force-update-summary',
      className: 'tpcowork-force-update-summary',
      'data-testid': 'force-update-summary',
    }, summaryText),
    renderStatePanel(),
    notesSection,
    renderFooter()));
  }

  return function UpdateCard({ account, controller, t }) {
    const accountState = React.useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
    const { host, ui } = React.useSyncExternalStore(controller.source.subscribe, controller.source.getSnapshot, controller.source.getSnapshot);

    const authenticated = accountState.status === 'signed_in' && (accountState.phase === undefined || accountState.phase === 'idle');
    if (!authenticated) return null;

    const release = host.release;
    const isForceActive = Boolean(host.forceUpdate && release && host.phase !== 'idle' && host.phase !== 'checking');
    if (isForceActive) {
      // Wait for an active AI conversation turn to finish before engaging the blocking force-update modal.
      if (ui.forceLockDeferred) return null;
      return h(ForceUpdateLockModal, { host, ui, controller, t });
    }

    const version = release?.version ?? '';
    const isMac = host.platform === 'macos';
    const isLinux = host.platform === 'linux';

    let effectivePhase = host.phase;
    if (ui.installing) effectivePhase = 'installing';
    else if (ui.revealed) effectivePhase = 'revealed';
    else if (ui.installError) effectivePhase = 'error';

    const hasSurface = effectivePhase !== 'idle'
      && effectivePhase !== 'checking'
      && !(effectivePhase === 'error' && ui.errorDismissed);

    const toastEntries = ui.upToDateToast
      ? [{
          key: `up-to-date-${ui.upToDateToast.seq}`,
          toast: {
            seq: ui.upToDateToast.seq,
            state: 'success',
            message: ui.upToDateToast.version
              ? t('updateUpToDateVersion', { version: ui.upToDateToast.version })
              : t('updateUpToDate'),
          },
          closeLabel: t('feedbackDismiss'),
          onClose: () => controller.dismissUpToDateToast(),
        }]
      : [];

    const titleKey = effectivePhase === 'available'
      ? 'updateTitleAvailable'
      : effectivePhase === 'downloading' || effectivePhase === 'verifying'
        ? 'updateTitleDownloading'
        : effectivePhase === 'ready' || effectivePhase === 'installing'
          ? 'updateTitleReady'
          : effectivePhase === 'revealed'
            ? 'updateTitleRevealed'
            : 'updateTitleError';

    const errorCode = ui.installError || host.error || '';
    const errorMessage = t(resolveUpdateErrorKey(errorCode));

    const pillLabel = effectivePhase === 'available'
      ? t('updatePillAvailable')
      : effectivePhase === 'downloading'
        ? t('updatePillDownloading', { percent: String(host.percent) })
        : effectivePhase === 'verifying'
          ? t('updatePillVerifying')
          : effectivePhase === 'ready' || effectivePhase === 'revealed'
            ? t('updatePillReady')
            : t('updatePillError');

    const releaseNotesLink = release
      ? h('button', {
          type: 'button',
          className: 'tpcowork-update-notes-link',
          'data-testid': 'update-release-notes',
          onClick: () => controller.openReleaseNotes(),
        }, t('updateReleaseNotes'))
      : null;

    const renderBody = () => {
      if (effectivePhase === 'revealed') {
        const fileName = ui.revealed?.fileName || release?.fileName || '';
        const debFile = fileName.endsWith('.deb') ? fileName : '';
        return h('div', { className: 'tpcowork-update-body' },
          h('p', { className: 'tpcowork-update-description' },
            t(isLinux ? 'updateRevealedLinuxBody' : 'updateRevealedGenericBody'),
            releaseNotesLink ? h(React.Fragment, null, ' ', releaseNotesLink) : null),
          fileName
            ? h('div', { className: 'tpcowork-update-command', 'data-testid': 'update-revealed-file' },
                debFile ? `sudo dpkg -i "${debFile}"` : fileName)
            : null);
      }

      if (effectivePhase === 'error') {
        return h('div', { className: 'tpcowork-update-body' },
          h('p', { className: 'tpcowork-update-description tpcowork-update-error-text', role: 'alert' },
            errorMessage,
            releaseNotesLink ? h(React.Fragment, null, ' ', releaseNotesLink) : null));
      }

      const bodyKey = effectivePhase === 'available'
        ? 'updateBodyAvailable'
        : effectivePhase === 'downloading' || effectivePhase === 'verifying'
          ? 'updateBodyDownloading'
          : 'updateBodyReady';

      const isDownloading = effectivePhase === 'downloading';
      const isVerifying = effectivePhase === 'verifying';
      const fillWidth = isVerifying ? 100 : Math.max(0, Math.min(100, host.percent));

      return h('div', { className: 'tpcowork-update-body' },
        h('p', { className: 'tpcowork-update-description' },
          t(bodyKey, { version }),
          releaseNotesLink ? h(React.Fragment, null, ' ', releaseNotesLink) : null),
        (isDownloading || isVerifying)
          ? h('div', { className: 'tpcowork-update-progress-area' },
              h('div', {
                className: 'tpcowork-update-progress-track',
                role: 'progressbar',
                'aria-valuemin': 0,
                'aria-valuemax': 100,
                'aria-valuenow': fillWidth,
                'aria-label': isVerifying ? t('updateVerifying') : t('updateDownloadingPercent', { percent: String(host.percent) }),
              }, h('div', {
                className: 'tpcowork-update-progress-fill',
                'data-verifying': isVerifying ? 'true' : undefined,
                style: { width: `${fillWidth}%` },
              })),
              h('div', { className: 'tpcowork-update-progress-meta' },
                h('span', { className: 'tpcowork-update-progress-label', 'data-testid': 'update-progress-text' },
                  isVerifying
                    ? t('updateVerifying')
                    : t('updateDownloadingPercent', { percent: String(host.percent) })),
                isDownloading
                  ? h('button', {
                      type: 'button',
                      className: 'tpcowork-update-text-action',
                      'data-testid': 'update-cancel',
                      onClick: () => { void controller.cancelDownload(); },
                    }, t('updateCancel'))
                  : null))
          : null);
    };

    const renderActions = () => {
      if (effectivePhase === 'downloading' || effectivePhase === 'verifying') return null;

      if (effectivePhase === 'available') {
        return h('div', { className: 'tpcowork-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-primary',
            'data-testid': 'update-now',
            onClick: () => { void controller.startDownload(); },
          }, t('updateNow')),
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-secondary',
            'data-testid': 'update-later',
            onClick: () => { void controller.dismissForLater(); },
          }, t('updateLater')));
      }

      if (effectivePhase === 'ready') {
        return h('div', { className: 'tpcowork-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-primary',
            'data-testid': 'update-restart',
            onClick: () => controller.requestInstall(),
          }, t(isMac ? 'updateOpenInstaller' : 'updateRestartNow')),
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-secondary',
            'data-testid': 'update-later',
            onClick: () => { void controller.dismissForLater(); },
          }, t('updateRestartLater')));
      }

      if (effectivePhase === 'installing') {
        return h('div', { className: 'tpcowork-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-primary',
            'data-testid': 'update-installing',
            disabled: true,
          }, spinnerIcon(), t('updateInstalling')));
      }

      if (effectivePhase === 'revealed') {
        return h('div', { className: 'tpcowork-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-primary',
            'data-testid': 'update-revealed-close',
            onClick: () => controller.minimize(),
          }, t('updateGotIt')),
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-secondary',
            'data-testid': 'update-reveal-again',
            onClick: () => controller.requestInstall(),
          }, t('updateRevealAgain')));
      }

      if (effectivePhase === 'error') {
        return h('div', { className: 'tpcowork-update-actions' },
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-primary',
            'data-testid': 'update-retry',
            onClick: () => controller.retryInstallOrDownload(),
          }, t(release ? (ui.installError && host.phase === 'ready' ? 'updateRetryInstall' : 'updateRetryDownload') : 'updateRetryCheck')),
          h('button', {
            type: 'button',
            className: 'tpcowork-update-btn tpcowork-update-btn-secondary',
            'data-testid': 'update-close',
            onClick: () => controller.closeError(),
          }, t('updateClose')));
      }

      return null;
    };

    const surface = hasSurface
      ? h('div', { className: 'tpcowork-update-anchor', 'data-testid': 'update-anchor' },
          ui.minimized
            ? h('button', {
                type: 'button',
                className: 'tpcowork-update-pill',
                'data-testid': 'update-pill',
                'data-phase': effectivePhase,
                'aria-label': `${t(titleKey)} · ${pillLabel}`,
                onClick: () => controller.expand(),
              },
              h('span', { className: 'tpcowork-update-dot', 'data-phase': effectivePhase, 'aria-hidden': true }),
              h('span', { className: 'tpcowork-update-pill-label' }, pillLabel))
            : h('section', {
                className: 'tpcowork-update-card',
                'data-testid': 'update-card',
                'data-phase': effectivePhase,
                role: 'region',
                'aria-label': t(titleKey),
              },
              h('header', { className: 'tpcowork-update-header' },
                h('div', { className: 'tpcowork-update-heading' },
                  h('span', { className: 'tpcowork-update-dot', 'data-phase': effectivePhase, 'aria-hidden': true }),
                  h('h3', { className: 'tpcowork-update-title' }, t(titleKey))),
                effectivePhase !== 'installing'
                  ? h('button', {
                      type: 'button',
                      className: 'tpcowork-update-minimize',
                      'data-testid': 'update-minimize',
                      'aria-label': t('updateMinimize'),
                      title: t('updateMinimize'),
                      onClick: () => controller.minimize(),
                    }, minimizeIcon())
                  : null),
              renderBody(),
              renderActions()))
      : null;

    const releaseSize = release ? formatFileSize(release.fileSize) : '';
    const releaseDate = release ? formatPublishedAt(release.publishedAt, t('feedbackLocale')) : '';

    const releaseNotesModal = ui.releaseNotesOpen && release
      ? h(Modal, {
          open: true,
          title: t('updateReleaseNotesTitle'),
          closeLabel: t('updateClose'),
          className: 'tpcowork-update-notes-modal',
          onClose: () => controller.closeReleaseNotes(),
          footer: h('div', { className: 'tpcowork-update-modal-footer' },
            effectivePhase === 'available'
              ? h(Button, {
                  type: 'button',
                  variant: 'primary',
                  onClick: () => {
                    controller.closeReleaseNotes();
                    void controller.startDownload();
                  },
                }, t('updateNow'))
              : null,
            h(Button, {
              type: 'button',
              variant: 'outline',
              'data-testid': 'update-notes-close',
              onClick: () => controller.closeReleaseNotes(),
            }, t('updateClose'))),
        },
        h('div', { className: 'tpcowork-update-notes-content', 'data-testid': 'update-release-notes-modal' },
          h('div', { className: 'tpcowork-update-notes-meta' },
            h('span', { className: 'tpcowork-update-version-badge' }, `TP Cowork v${release.version}`),
            release.isGray ? h('span', { className: 'tpcowork-update-gray-badge' }, t('updateGrayBadge')) : null,
            releaseSize ? h('span', { className: 'tpcowork-update-meta-item' }, releaseSize) : null,
            releaseDate ? h('span', { className: 'tpcowork-update-meta-item' }, releaseDate) : null),
          h('div', { className: 'tpcowork-update-notes-body' },
            release.releaseNotes && release.releaseNotes.trim()
              ? release.releaseNotes.trim()
              : t('updateReleaseNotesEmpty'))))
      : null;

    const confirmRestartModal = ui.confirmRestartOpen && release
      ? h(Modal, {
          open: true,
          title: t('updateConfirmRestartTitle'),
          description: t('updateConfirmRestartBody', { version: release.version }),
          closeLabel: t('updateCancel'),
          className: 'tpcowork-update-confirm-modal',
          onClose: () => controller.cancelConfirmInstall(),
          footer: h('div', { className: 'tpcowork-update-modal-footer', 'data-testid': 'update-confirm-restart-modal' },
            h(Button, {
              type: 'button',
              variant: 'outline',
              onClick: () => controller.cancelConfirmInstall(),
            }, t('updateConfirmRestartWait')),
            h(Button, {
              type: 'button',
              variant: 'primary',
              'data-testid': 'update-confirm-restart',
              onClick: () => controller.confirmInstall(),
            }, t('updateConfirmRestartProceed'))),
        })
      : null;

    const toasts = toastEntries.length > 0 ? h(FloatingToastStack, { entries: toastEntries }) : null;

    if (!surface && !releaseNotesModal && !confirmRestartModal && !toasts) return null;

    return h(React.Fragment, null,
      surface && typeof document !== 'undefined' ? createPortal(surface, document.body) : surface,
      releaseNotesModal,
      confirmRestartModal,
      toasts);
  };
}
