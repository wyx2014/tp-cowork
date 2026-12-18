/** Renderer-side client update store bridging Host update RPC/stream with desktop native installation. */
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const FALLBACK_POLL_MS = 300;
const TOAST_DURATION_MS = 3_500;
const FORCE_AUTO_RESTART_SECONDS = 3;
const FORCE_AUTO_RESTART_TICK_MS = 1_000;
const DEFERRED_TASK_POLL_MS = 500;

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
    forceUpdate: false,
    versionsBehind: 0,
    pendingForceOnNextOpen: false,
    forceWarningAcknowledged: false,
  };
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
  const subscribeRunningTask = typeof options.subscribeRunningTask === 'function' ? options.subscribeRunningTask : null;
  const autoRestartInitialSeconds = typeof options.autoRestartSeconds === 'number' && options.autoRestartSeconds > 0
    ? Math.floor(options.autoRestartSeconds)
    : FORCE_AUTO_RESTART_SECONDS;
  const autoRestartTickMs = typeof options.autoRestartTickMs === 'number' && options.autoRestartTickMs > 0
    ? options.autoRestartTickMs
    : FORCE_AUTO_RESTART_TICK_MS;
  const targetDocument = options.doc ?? (typeof document !== 'undefined' ? document : undefined);

  let hostState = emptyHostState(defaultVersion);
  let lastReleaseVersion = null;
  let toastSeq = 0;
  let toastTimer = null;
  let pollTimer = null;
  let autoRestartTimer = null;
  let autoRestartVersion = null;
  let autoInstallAttemptedVersion = null;
  let deferredTaskPollTimer = null;
  let forceLockEngaged = false;
  let acknowledgedWarningVersion = null;
  let acknowledgingWarningVersion = null;
  let warningCardRendered = false;
  let disposed = false;
  let activeRpc = null;
  let streamCleanup = null;

  let ui = {
    minimized: false,
    releaseNotesOpen: false,
    forceNotesExpanded: false,
    confirmRestartOpen: false,
    installing: false,
    revealed: null,
    installError: null,
    errorDismissed: false,
    upToDateToast: null,
    checkingManual: false,
    forceLockDeferred: false,
    autoRestartSeconds: null,
  };

  let snapshot = { host: hostState, ui };
  const listeners = new Set();

  const emit = () => {
    snapshot = { host: hostState, ui };
    for (const listener of listeners) {
      try { listener(); } catch { /* Listener isolation. */ }
    }
  };

  const isAuthenticated = () => {
    const snap = account?.source?.getSnapshot?.();
    return snap?.status === 'signed_in' && (snap?.phase === undefined || snap?.phase === 'idle');
  };

  const isForceLockVisible = () => Boolean(
    !disposed
    && isAuthenticated()
    && hostState.forceUpdate
    && hostState.release
    && hostState.phase !== 'idle'
    && hostState.phase !== 'checking'
    && !ui.forceLockDeferred,
  );

  const clearToastTimer = () => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const clearAutoRestartTimer = () => {
    if (autoRestartTimer !== null) {
      clearInterval(autoRestartTimer);
      autoRestartTimer = null;
    }
    autoRestartVersion = null;
  };

  const stopDeferredTaskPoll = () => {
    if (deferredTaskPollTimer !== null) {
      clearInterval(deferredTaskPollTimer);
      deferredTaskPollTimer = null;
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

  const performInstall = async () => {
    const version = hostState.release?.version;
    if (!version || ui.installing) return { ok: false, error: 'not-ready' };
    clearAutoRestartTimer();
    ui = {
      ...ui,
      confirmRestartOpen: false,
      installing: true,
      installError: null,
      errorDismissed: false,
      autoRestartSeconds: null,
    };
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
        ui = { ...ui, installing: true, installError: null, revealed: null };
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
          revealed: { installerPath },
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

  const syncForceReadyAutomation = () => {
    const version = hostState.release?.version ?? null;
    const readyForAutomation = isForceLockVisible()
      && hostState.phase === 'ready'
      && Boolean(version)
      && !ui.installing
      && !ui.revealed
      && !ui.installError;

    if (!readyForAutomation) {
      if (autoRestartTimer !== null || ui.autoRestartSeconds !== null) {
        clearAutoRestartTimer();
        if (ui.autoRestartSeconds !== null) {
          ui = { ...ui, autoRestartSeconds: null };
          emit();
        }
      }
      return;
    }

    if (hostState.platform === 'windows') {
      if (autoInstallAttemptedVersion === version) return;
      if (autoRestartTimer !== null && autoRestartVersion === version) return;
      clearAutoRestartTimer();
      autoRestartVersion = version;
      let remaining = autoRestartInitialSeconds;
      ui = { ...ui, autoRestartSeconds: remaining };
      emit();
      autoRestartTimer = setInterval(() => {
        if (disposed
          || !isForceLockVisible()
          || hostState.phase !== 'ready'
          || hostState.release?.version !== version
          || ui.installing
          || ui.revealed
          || ui.installError) {
          clearAutoRestartTimer();
          if (!disposed && ui.autoRestartSeconds !== null) {
            ui = { ...ui, autoRestartSeconds: null };
            emit();
          }
          return;
        }
        remaining -= 1;
        if (remaining > 0) {
          ui = { ...ui, autoRestartSeconds: remaining };
          emit();
          return;
        }
        clearAutoRestartTimer();
        autoInstallAttemptedVersion = version;
        ui = { ...ui, autoRestartSeconds: null };
        emit();
        void performInstall();
      }, autoRestartTickMs);
      return;
    }

    if (hostState.platform === 'linux') {
      clearAutoRestartTimer();
      if (autoInstallAttemptedVersion === version) return;
      autoInstallAttemptedVersion = version;
      void performInstall();
    }
  };

  const checkDeferredTaskCompletion = () => {
    if (disposed || !hostState.forceUpdate || !ui.forceLockDeferred || !isAuthenticated()) {
      stopDeferredTaskPoll();
      return;
    }
    if (!hasRunningTask()) {
      forceLockEngaged = true;
      stopDeferredTaskPoll();
      ui = {
        ...ui,
        forceLockDeferred: false,
        minimized: false,
        errorDismissed: false,
        confirmRestartOpen: false,
        releaseNotesOpen: false,
      };
      emit();
      syncForceReadyAutomation();
    }
  };

  const ensureDeferredTaskWatch = () => {
    if (ui.forceLockDeferred && !subscribeRunningTask && deferredTaskPollTimer === null) {
      deferredTaskPollTimer = setInterval(checkDeferredTaskCompletion, DEFERRED_TASK_POLL_MS);
    } else if (!ui.forceLockDeferred && deferredTaskPollTimer !== null) {
      stopDeferredTaskPoll();
    }
  };

  const disposeRunningTaskSub = subscribeRunningTask?.(() => {
    checkDeferredTaskCompletion();
  });

  const applyHostState = rawNext => {
    if (disposed || !rawNext || typeof rawNext !== 'object') return;
    const prevPhase = hostState.phase;
    const prevVersion = hostState.release?.version ?? null;
    const prevPendingForce = Boolean(hostState.pendingForceOnNextOpen);
    const prevCurrentVersion = hostState.currentVersion || defaultVersion;
    const prevAcknowledged = hostState.forceWarningAcknowledged;
    const next = {
      ...rawNext,
      forceUpdate: Boolean(rawNext.forceUpdate),
      versionsBehind: typeof rawNext.versionsBehind === 'number' && Number.isFinite(rawNext.versionsBehind) && rawNext.versionsBehind > 0
        ? Math.floor(rawNext.versionsBehind)
        : 0,
      pendingForceOnNextOpen: Boolean(rawNext.pendingForceOnNextOpen),
      forceWarningAcknowledged: rawNext.forceWarningAcknowledged === undefined
        ? undefined
        : Boolean(rawNext.forceWarningAcknowledged),
    };
    hostState = next;
    const nextCurrentVersion = next.currentVersion || defaultVersion;
    if (!next.pendingForceOnNextOpen
      || next.forceUpdate
      || nextCurrentVersion !== prevCurrentVersion
      || (prevAcknowledged === true && next.forceWarningAcknowledged === false)) {
      acknowledgedWarningVersion = null;
      acknowledgingWarningVersion = null;
    }
    const nextVersion = next.release?.version ?? null;
    const nextUi = { ...ui };
    const enteredPendingForce = next.pendingForceOnNextOpen && !prevPendingForce && !next.forceUpdate;

    if (next.phase === 'idle') {
      lastReleaseVersion = null;
      forceLockEngaged = false;
      autoInstallAttemptedVersion = null;
      clearAutoRestartTimer();
      stopDeferredTaskPoll();
      nextUi.minimized = false;
      nextUi.releaseNotesOpen = false;
      nextUi.forceNotesExpanded = false;
      nextUi.confirmRestartOpen = false;
      nextUi.installing = false;
      nextUi.revealed = null;
      nextUi.installError = null;
      nextUi.errorDismissed = false;
      nextUi.forceLockDeferred = false;
      nextUi.autoRestartSeconds = null;
    } else {
      if (nextVersion && nextVersion !== lastReleaseVersion) {
        lastReleaseVersion = nextVersion;
        autoInstallAttemptedVersion = null;
        clearAutoRestartTimer();
        nextUi.autoRestartSeconds = null;
        nextUi.forceNotesExpanded = false;
        nextUi.revealed = null;
        nextUi.installError = null;
        nextUi.installing = false;
        nextUi.confirmRestartOpen = false;
        nextUi.errorDismissed = false;
        nextUi.minimized = !next.forceUpdate && !enteredPendingForce && next.dismissedVersion === nextVersion;
      }
      if (next.phase === 'downloading' || next.phase === 'verifying') {
        autoInstallAttemptedVersion = null;
        nextUi.installError = null;
        nextUi.errorDismissed = false;
        nextUi.revealed = null;
      } else if (next.phase === 'ready') {
        nextUi.errorDismissed = false;
        if (prevPhase !== 'ready' || nextVersion !== prevVersion) {
          nextUi.installError = null;
        }
      }

      if (!next.forceUpdate) {
        forceLockEngaged = false;
        autoInstallAttemptedVersion = null;
        clearAutoRestartTimer();
        stopDeferredTaskPoll();
        nextUi.forceLockDeferred = false;
        nextUi.autoRestartSeconds = null;
        if (enteredPendingForce) {
          nextUi.minimized = false;
          nextUi.errorDismissed = false;
        } else if (next.phase === 'available' && next.dismissedVersion === nextVersion && nextVersion) {
          nextUi.minimized = true;
        }
      } else if (isAuthenticated()) {
        if (!forceLockEngaged) {
          if (hasRunningTask()) {
            nextUi.forceLockDeferred = true;
          } else {
            forceLockEngaged = true;
            nextUi.forceLockDeferred = false;
            nextUi.minimized = false;
            nextUi.errorDismissed = false;
            nextUi.confirmRestartOpen = false;
            nextUi.releaseNotesOpen = false;
          }
        } else {
          nextUi.forceLockDeferred = false;
          nextUi.minimized = false;
          nextUi.errorDismissed = false;
          nextUi.confirmRestartOpen = false;
          nextUi.releaseNotesOpen = false;
        }
      }
    }
    ui = nextUi;
    emit();
    syncFallbackPoll();
    ensureDeferredTaskWatch();
    syncForceReadyAutomation();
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
    if (!isAuthenticated()) {
      clearToastTimer();
      clearAutoRestartTimer();
      stopDeferredTaskPoll();
      lastReleaseVersion = null;
      forceLockEngaged = false;
      autoInstallAttemptedVersion = null;
      acknowledgedWarningVersion = null;
      acknowledgingWarningVersion = null;
      warningCardRendered = false;
      hostState = emptyHostState(hostState.currentVersion || defaultVersion);
      ui = {
        minimized: false,
        releaseNotesOpen: false,
        forceNotesExpanded: false,
        confirmRestartOpen: false,
        installing: false,
        revealed: null,
        installError: null,
        errorDismissed: false,
        upToDateToast: null,
        checkingManual: false,
        forceLockDeferred: false,
        autoRestartSeconds: null,
      };
      emit();
      stopFallbackPoll();
    } else {
      void readHostState();
    }
  });

  const acknowledgeForceWarning = async () => {
    if (disposed || !isAuthenticated()) return;
    if (hostState.forceUpdate || !hostState.pendingForceOnNextOpen || hostState.phase !== 'available' || !hostState.release || ui.minimized) {
      return;
    }
    if (targetDocument && targetDocument.visibilityState !== 'visible') return;
    const versionKey = hostState.currentVersion || defaultVersion || '__current__';
    if (acknowledgedWarningVersion === versionKey || acknowledgingWarningVersion === versionKey) return;
    if (hostState.forceWarningAcknowledged === true) {
      acknowledgedWarningVersion = versionKey;
      return;
    }
    const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
    if (!rpc || typeof rpc.acknowledgeForceUpdateWarning !== 'function') return;
    acknowledgingWarningVersion = versionKey;
    try {
      const request = hostState.currentVersion ? { currentVersion: hostState.currentVersion } : {};
      const value = unwrapRemoteResult(await rpc.acknowledgeForceUpdateWarning(request));
      if (disposed) return;
      acknowledgedWarningVersion = versionKey;
      if (value && typeof value === 'object') {
        applyHostState(value);
      }
    } catch {
      // Allow retry on subsequent visible render if Host acknowledgement failed transiently.
    } finally {
      if (acknowledgingWarningVersion === versionKey) {
        acknowledgingWarningVersion = null;
      }
    }
  };

  const onVisibilityChange = () => {
    if (targetDocument?.visibilityState === 'visible' && warningCardRendered) {
      void acknowledgeForceWarning();
    }
  };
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

  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    async checkForUpdatesManual() {
      if (disposed || hostState.forceUpdate) return;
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
      if (hostState.forceUpdate) return;
      const rpc = activeRpc ?? ctx?.get?.('remote.toolboxTpcoworkHub');
      if (!rpc || typeof rpc.cancelUpdateDownload !== 'function') return;
      try {
        const value = unwrapRemoteResult(await rpc.cancelUpdateDownload({ discard: false }));
        applyHostState(value);
      } catch { /* Ignore transient cancel failures. */ }
    },
    async dismissForLater() {
      if (hostState.forceUpdate) return;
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
      if (ui.installing || hostState.forceUpdate) return;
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
    toggleForceNotes() {
      if (!hostState.release) return;
      ui = { ...ui, forceNotesExpanded: !ui.forceNotesExpanded };
      emit();
    },
    requestInstall() {
      if (!hostState.release || ui.installing) return;
      if (!hostState.forceUpdate && hasRunningTask()) {
        ui = { ...ui, confirmRestartOpen: true };
        emit();
        return;
      }
      if (hostState.forceUpdate) {
        autoInstallAttemptedVersion = hostState.release.version;
      }
      void performInstall();
    },
    triggerForceInstall() {
      if (!hostState.release || ui.installing) return;
      autoInstallAttemptedVersion = hostState.release.version;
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
        if (hostState.forceUpdate) autoInstallAttemptedVersion = hostState.release.version;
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
      if (hostState.forceUpdate) return;
      if (hostState.release) {
        ui = { ...ui, minimized: true, installError: null };
      } else {
        ui = { ...ui, errorDismissed: true, installError: null };
      }
      emit();
    },
    acknowledgeForceWarning,
    setWarningCardVisible(visible) {
      warningCardRendered = Boolean(visible);
    },
    dismissUpToDateToast() {
      clearToastTimer();
      ui = { ...ui, upToDateToast: null };
      emit();
    },
    dispose() {
      disposed = true;
      warningCardRendered = false;
      clearToastTimer();
      clearAutoRestartTimer();
      stopDeferredTaskPoll();
      stopFallbackPoll();
      detachRemote();
      disposeInject?.();
      disposeAccountSub?.();
      disposeRunningTaskSub?.();
      targetDocument?.removeEventListener?.('visibilitychange', onVisibilityChange);
      listeners.clear();
    },
  };
}
