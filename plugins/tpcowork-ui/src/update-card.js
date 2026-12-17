/** Orca-style bottom-right minimizable client update card, corner pill, and release notes dialog. */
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
  const { Modal, Button } = primitives;

  const minimizeIcon = () => h('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true,
  }, h('line', { x1: 3.5, y1: 8, x2: 12.5, y2: 8 }));

  const spinnerIcon = () => h('svg', {
    width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 2.2, strokeLinecap: 'round', className: 'tpcowork-update-spinner', 'aria-hidden': true,
  }, h('path', { d: 'M21 12a9 9 0 1 1-6.219-8.56' }));

  return function UpdateCard({ account, controller, t }) {
    const accountState = React.useSyncExternalStore(account.subscribe, account.getSnapshot, account.getSnapshot);
    const { host, ui } = React.useSyncExternalStore(controller.source.subscribe, controller.source.getSnapshot, controller.source.getSnapshot);

    if (accountState.status !== 'signed_in') return null;

    const release = host.release;
    const version = release?.version ?? '';
    const isMac = host.platform === 'macos';
    const isLinux = host.platform === 'linux';

    let effectivePhase = host.phase;
    if (ui.revealed) effectivePhase = 'revealed';
    else if (ui.installing) effectivePhase = 'installing';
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
