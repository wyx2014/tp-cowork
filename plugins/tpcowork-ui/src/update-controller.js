/** Renderer-side client update store bridging Host update RPC/stream with desktop native installation. */
const WAKE_CHECK_MIN_INTERVAL_MS = 15 * 60_000;
const FOCUS_NUDGE_COOLDOWN_MS = 30_000;
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const FALLBACK_POLL_MS = 300;
const TOAST_DURATION_MS = 3_500;

function emptyHostState(currentVersion = '') {
  return {
    phase: 'idle',
    currentVersion,
    platform: 'unknown',
    arch: '',
    release: null,
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    error: null,
    dismissedVersion: null,
    checkedAt: null,
    upToDateNotice: false,
  };
}

function leafFileName(filePath) {
  if (typeof filePath !== 'string') return '';
  const normalized = filePath.replace(/\\/gu, '/');
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function unwrapRemoteResult(result) {
  if (result && typeof result === 'object' && 'ok' in result) {
    if (!result.ok) {
      const error = new Error(typeof result.error?.message === 'string' ? result.error.message : 'Update RPC failed');
      error.code = typeof result.error?.code === 'string' ? result.error.code : 'tpcoworkhub/operation-failed';
      throw error;
    }
    return result.value;
  }
  return result;
}

export function createUpdateController(ctx, account, desktop, options = {}) {
  const defaultVersion = typeof options.appVersion === 'string' ? options.appVersion : '';
  const hasRunningTask = typeof options.hasRunningTask === 'function' ? options.hasRunningTask : () => false;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const targetWindow = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const targetDocument = options.doc ?? (typeof document !== 'undefined' ? document : undefined);

  let hostState = emptyHostState(defaultVersion);
  let lastReleaseVersion = null;
  let toastSeq = 0;
  let toastTimer = null;
  let pollTimer = null;
  let lastWakeNudgeAt = 0;
  let disposed = false;
  let activeRpc = null;
  let streamCleanup = null;

  let ui = {
    minimized: false,
    releaseNotesOpen: false,
    confirmRestartOpen: false,
    installing: false,
    revealed: null,
    installError: null,
    errorDismissed: false,
    upToDateToast: null,
    checkingManual: false,
  };

  let snapshot = { host: hostState, ui };
  const listeners = new Set();

  const emit = () => {
    snapshot = { host: hostState, ui };
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener isolation. */ }
    }
  };

  const clearToastTimer = () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const showUpToDateToast = version => {
    clearToastTimer();
    const seq = ++toastSeq;
    ui = { ...ui, upToDateToast: { seq, version: version || hostState.currentVersion || defaultVersion } };
    emit();
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (disposed) return;
      if (ui.upToDateToast?.seq === seq) {
        ui = { ...ui, upToDateToast: null };
        emit();
      }
    }, TOAST_DURATION_MS);
  };

  const stopFallbackPoll = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const syncFallbackPoll = () => {
    const needsPoll = !streamCleanup && activeRpc && (hostState.phase === 'downloading' || hostState.phase === 'verifying');
    if (needsPoll && pollTimer === null) {
      pollTimer = setInterval(() => {
        if (disposed || !activeRpc) { stopFallbackPoll(); return; }
        void readHostState();
      }, FALLBACK_POLL_MS);
    } else if (!needsPoll && pollTimer !== null) {
      stopFallbackPoll();
    }
  };

  const applyHostState = next => {
    if (disposed || !next || typeof next !== 'object') return;
    hostState = next;
    const nextVersion = next.release?.version ?? null;
    const nextUi = { ...ui };

    if (next.phase === 'idle') {
      lastReleaseVersion = null;
      nextUi.minimized = false;
      nextUi.releaseNotesOpen = false;
      nextUi.confirmRestartOpen = false;
      nextUi.installing = false;
      nextUi.revealed = null;
      nextUi.installError = null;
      nextUi.errorDismissed = false;
    } else {
      if (nextVersion && nextVersion !== lastReleaseVersion) {
        lastReleaseVersion = nextVersion;
        nextUi.revealed = null;
        nextUi.installError = null;
        nextUi.installing = false;
        nextUi.confirmRestartOpen = false;
        nextUi.errorDismissed = false;
        nextUi.minimized = next.dismissedVersion === nextVersion;
      }
      if (next.phase === 'downloading' || next.phase === 'verifying' || next.phase === 'ready') {
        nextUi.installError = null;
        nextUi.errorDismissed = false;
      }
      if (next.phase === 'available' && next.dismissedVersion === nextVersion && nextVersion) {
        nextUi.minimized = true;
      }
    }
    ui = nextUi;
    emit();
    syncFallbackPoll();
  };

  const readHostState = async () => {
    const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
    if (!rpc || typeof rpc.updateState !== 'function') return hostState;
    try {
      const value = unwrapRemoteResult(await rpc.updateState());
      applyHostState(value);
      return value;
    } catch {
      return hostState;
    }
  };

  const startWatchStream = (remote, rpc) => {
    if (typeof remote?.$stream !== 'function' || typeof rpc?.watchUpdateState !== 'function') {
      return null;
    }
    let stopped = false;
    let retryTimer = null;
    let retryDelay = RECONNECT_FIRST_MS;
    let activeStream = null;
    let pumping = null;

    const connect = () => {
      if (stopped || disposed) return;
      try {
        const stream = remote.$stream({
          name: 'tpcowork client update',
          open: signal => rpc.watchUpdateState(signal),
          ended: () => new Error('tpcowork client update stream ended'),
        });
        activeStream = stream;
        pumping = (async () => {
          try {
            for await (const frame of stream) {
              if (stopped || disposed || activeStream !== stream) return;
              frame.accept?.();
              retryDelay = RECONNECT_FIRST_MS;
              applyHostState(frame.value);
            }
          } catch { /* Stream reconnect handles transient interruptions. */ }
          if (!stopped && !disposed && activeStream === stream) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              connect();
            }, retryDelay);
            retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
          }
        })();
      } catch {
        if (!stopped && !disposed) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            connect();
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
        }
      }
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      const current = activeStream;
      activeStream = null;
      void current?.dispose?.();
      void pumping;
    };
  };

  const disposeAccountSub = account?.source?.subscribe?.(() => {
    const status = account.source.getSnapshot().status;
    if (status !== 'signed_in') {
      clearToastTimer();
      lastReleaseVersion = null;
      hostState = emptyHostState(hostState.currentVersion || defaultVersion);
      ui = {
        minimized: false,
        releaseNotesOpen: false,
        confirmRestartOpen: false,
        installing: false,
        revealed: null,
        installError: null,
        errorDismissed: false,
        upToDateToast: null,
        checkingManual: false,
      };
      emit();
      stopFallbackPoll();
    } else {
      void readHostState();
    }
  });

  const nudgeCheckOnWake = () => {
    if (disposed) return;
    if (account?.source?.getSnapshot?.().status !== 'signed_in') return;
    if (hostState.phase === 'downloading' || hostState.phase === 'verifying' || hostState.phase === 'ready' || hostState.phase === 'installing') return;
    const current = now();
    if (current - lastWakeNudgeAt < FOCUS_NUDGE_COOLDOWN_MS) return;
    if (hostState.checkedAt !== null && current - hostState.checkedAt < WAKE_CHECK_MIN_INTERVAL_MS) return;
    const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
    if (!rpc || typeof rpc.checkForUpdates !== 'function') return;
    lastWakeNudgeAt = current;
    void Promise.resolve(rpc.checkForUpdates({ manual: false, minIntervalMs: WAKE_CHECK_MIN_INTERVAL_MS }))
      .then(result => { applyHostState(unwrapRemoteResult(result)); })
      .catch(() => undefined);
  };

  const onVisibilityChange = () => {
    if (targetDocument?.visibilityState === 'visible') nudgeCheckOnWake();
  };
  targetWindow?.addEventListener?.('focus', nudgeCheckOnWake);
  targetWindow?.addEventListener?.('online', nudgeCheckOnWake);
  targetDocument?.addEventListener?.('visibilitychange', onVisibilityChange);

  const attachRemote = (remote, rpc) => {
    activeRpc = rpc;
    streamCleanup?.();
    streamCleanup = startWatchStream(remote, rpc);
    void readHostState();
    syncFallbackPoll();
  };

  const detachRemote = () => {
    streamCleanup?.();
    streamCleanup = null;
    activeRpc = null;
    stopFallbackPoll();
  };

  let disposeInject = null;
  if (typeof ctx?.inject === 'function') {
    const fork = ctx.inject(['remote', 'remote.toolboxTpcoworkHub'], scope => {
      attachRemote(scope.remote, scope.get('remote.toolboxTpcoworkHub'));
      scope.effect(() => () => detachRemote(), 'tpcowork: client update stream');
    });
    disposeInject = () => { void fork?.dispose?.(); };
  } else if (options.rpc) {
    attachRemote(options.remote, options.rpc);
  }

  const performInstall = async () => {
    const version = hostState.release?.version;
    if (!version || ui.installing) return { ok: false, error: 'not-ready' };
    ui = { ...ui, confirmRestartOpen: false, installing: true, installError: null, errorDismissed: false };
    emit();
    try {
      const installFn = desktop?.tpcoworkHub?.installUpdate;
      if (typeof installFn !== 'function') {
        ui = { ...ui, installing: false, installError: 'unsupported' };
        emit();
        return { ok: false, error: 'unsupported' };
      }
      const result = await installFn(version);
      if (disposed) return result;
      if (result?.ok && result.mode === 'launched') {
        ui = { ...ui, installing: true, installError: null };
        emit();
        return result;
      }
      if (result?.ok && result.mode === 'revealed') {
        const installerPath = typeof result.installerPath === 'string' ? result.installerPath : '';
        ui = {
          ...ui,
          installing: false,
          installError: null,
          minimized: false,
          revealed: {
            installerPath,
            fileName: leafFileName(installerPath) || hostState.release?.fileName || '',
          },
        };
        emit();
        return result;
      }
      ui = { ...ui, installing: false, installError: result?.error || 'install-failed' };
      emit();
      return result ?? { ok: false, error: 'install-failed' };
    } catch {
      if (!disposed) {
        ui = { ...ui, installing: false, installError: 'install-failed' };
        emit();
      }
      return { ok: false, error: 'install-failed' };
    }
  };

  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    async checkForUpdatesManual() {
      if (disposed) return;
      const hasVisibleRelease = Boolean(hostState.release)
        && ['available', 'downloading', 'verifying', 'ready', 'installing', 'error'].includes(hostState.phase);
      if (hasVisibleRelease || ui.revealed) {
        ui = { ...ui, minimized: false, errorDismissed: false };
        emit();
        return;
      }
      const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
      if (!rpc || typeof rpc.checkForUpdates !== 'function') {
        ui = { ...ui, installError: 'unsupported', errorDismissed: false, minimized: false };
        emit();
        return;
      }
      ui = { ...ui, checkingManual: true, errorDismissed: false, installError: null };
      emit();
      try {
        const value = unwrapRemoteResult(await rpc.checkForUpdates({ manual: true }));
        if (disposed) return;
        ui = { ...ui, checkingManual: false };
        applyHostState(value);
        if (value?.upToDateNotice) {
          showUpToDateToast(value.currentVersion);
        } else if (value?.release || value?.phase === 'error') {
          ui = { ...ui, minimized: false, errorDismissed: false };
          emit();
        }
      } catch (error) {
        if (disposed) return;
        const code = typeof error?.code === 'string' ? error.code.replace(/^tpcoworkhub\//u, '') : 'network';
        ui = { ...ui, checkingManual: false, installError: code, minimized: false, errorDismissed: false };
        emit();
      }
    },
    async startDownload() {
      const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
      if (!rpc || typeof rpc.startUpdateDownload !== 'function') return;
      ui = { ...ui, installError: null, revealed: null, errorDismissed: false };
      emit();
      try {
        const value = unwrapRemoteResult(await rpc.startUpdateDownload());
        applyHostState(value);
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code.replace(/^tpcoworkhub\//u, '') : 'network';
        ui = { ...ui, installError: code, errorDismissed: false };
        emit();
      }
    },
    async cancelDownload() {
      const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
      if (!rpc || typeof rpc.cancelUpdateDownload !== 'function') return;
      try {
        const value = unwrapRemoteResult(await rpc.cancelUpdateDownload({ discard: false }));
        applyHostState(value);
      } catch { /* Ignore transient cancel failures. */ }
    },
    async dismissForLater() {
      const version = hostState.release?.version;
      ui = { ...ui, minimized: true, confirmRestartOpen: false };
      emit();
      if (hostState.phase === 'available' && version) {
        const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
        if (typeof rpc?.dismissUpdate === 'function') {
          try {
            const value = unwrapRemoteResult(await rpc.dismissUpdate({ version }));
            applyHostState(value);
          } catch { /* Local minimized state already applied. */ }
        }
      }
    },
    minimize() {
      if (ui.installing) return;
      ui = { ...ui, minimized: true, confirmRestartOpen: false };
      emit();
    },
    expand() {
      ui = { ...ui, minimized: false, errorDismissed: false };
      emit();
    },
    openReleaseNotes() {
      if (!hostState.release) return;
      ui = { ...ui, releaseNotesOpen: true };
      emit();
    },
    closeReleaseNotes() {
      ui = { ...ui, releaseNotesOpen: false };
      emit();
    },
    requestInstall() {
      if (!hostState.release || ui.installing) return;
      if (hasRunningTask()) {
        ui = { ...ui, confirmRestartOpen: true };
        emit();
        return;
      }
      void performInstall();
    },
    confirmInstall() {
      void performInstall();
    },
    cancelConfirmInstall() {
      ui = { ...ui, confirmRestartOpen: false };
      emit();
    },
    retryInstallOrDownload() {
      if (ui.installError && hostState.phase === 'ready' && hostState.release) {
        void performInstall();
        return;
      }
      if (hostState.release) {
        void this.startDownload();
        return;
      }
      void this.checkForUpdatesManual();
    },
    closeError() {
      if (hostState.release) {
        ui = { ...ui, minimized: true, installError: null };
      } else {
        ui = { ...ui, errorDismissed: true, installError: null };
      }
      emit();
    },
    dismissUpToDateToast() {
      clearToastTimer();
      ui = { ...ui, upToDateToast: null };
      emit();
    },
    dispose() {
      disposed = true;
      clearToastTimer();
      stopFallbackPoll();
      detachRemote();
      disposeInject?.();
      disposeAccountSub?.();
      targetWindow?.removeEventListener?.('focus', nudgeCheckOnWake);
      targetWindow?.removeEventListener?.('online', nudgeCheckOnWake);
      targetDocument?.removeEventListener?.('visibilitychange', onVisibilityChange);
      listeners.clear();
    },
  };
}
