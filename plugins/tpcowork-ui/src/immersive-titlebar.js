/**
 * Reference-counted coordinator for Windows/Linux immersive full-screen overlays
 * (`LoginGate` and `FirstRunGuide`). Manages `html[data-windows-titlebar-immersive]`
 * and the titlebar overlay color variables (`--dsh-windows-titlebar-overlay-bg` and
 * `--dsh-windows-titlebar-overlay-fg`) so overlapping or consecutive immersive pages
 * (for example LoginGate -> FirstRunGuide) transition without titlebar flicker and
 * cleanly restore the default 40px workbench titlebar when the last overlay closes.
 */
export const IMMERSIVE_TITLEBAR_ATTR = 'data-windows-titlebar-immersive';
export const IMMERSIVE_OVERLAY_BG_VAR = '--dsh-windows-titlebar-overlay-bg';
export const IMMERSIVE_OVERLAY_FG_VAR = '--dsh-windows-titlebar-overlay-fg';
export const IMMERSIVE_OVERLAY_BG = 'rgba(0, 0, 0, 0)';
export const IMMERSIVE_OVERLAY_FG = Object.freeze({
  light: '#1c2028',
  dark: '#e6eefc',
});

const IMMERSIVE_SOURCE_PRIORITY = Object.freeze({
  login: 20,
  guide: 10,
});

const overlayAriaHiddenOwners = new WeakMap();

/**
 * Shared reference-counted `aria-hidden="true"` ownership for overlapping application
 * overlays (such as LoginGate and FirstRunGuide sharing `#root`). Restores the
 * original attribute value only after the last holder releases.
 * @param element - Background element covered by an overlay.
 * @returns An idempotent release function.
 */
export function acquireOverlayAriaHidden(element) {
  if (!element) return () => {};
  const state = overlayAriaHiddenOwners.get(element) ?? {
    count: 0,
    previous: element.getAttribute('aria-hidden'),
  };
  state.count += 1;
  overlayAriaHiddenOwners.set(element, state);
  element.setAttribute('aria-hidden', 'true');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.count -= 1;
    if (state.count === 0) {
      if (state.previous === null) element.removeAttribute('aria-hidden');
      else element.setAttribute('aria-hidden', state.previous);
      overlayAriaHiddenOwners.delete(element);
    }
  };
}

/**
 * Resolve whether the active immersive surface is rendering in dark mode.
 * Prefers an explicit boolean from the owning component, then DSH's resolved
 * `body[data-ds-dark-theme]` marker, then `html[data-ds-theme-source]`, and
 * finally the window's `prefers-color-scheme: dark` media query.
 */
export function resolveImmersiveDark(doc, explicitDark) {
  if (typeof explicitDark === 'boolean') return explicitDark;
  if (!doc) return false;
  if (doc.body?.hasAttribute('data-ds-dark-theme')) return true;
  const source = doc.documentElement?.getAttribute('data-ds-theme-source');
  if (source === 'dark') return true;
  if (source === 'light') return false;
  return Boolean(doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
}

/**
 * Create a shared immersive titlebar coordinator for a UI plugin instance.
 */
export function createImmersiveTitlebar() {
  const buckets = new WeakMap();
  const activeDocs = new Set();

  const pickTopEntry = entries => {
    let best = entries[0];
    for (let index = 1; index < entries.length; index += 1) {
      const candidate = entries[index];
      if (candidate.priority >= best.priority) best = candidate;
    }
    return best;
  };

  const detachObservers = bucket => {
    bucket.cleanupObservers?.();
    bucket.cleanupObservers = null;
  };

  const sync = (doc, bucket) => {
    const root = doc?.documentElement;
    if (!root) return;
    if (bucket.entries.length > 0) {
      const top = pickTopEntry(bucket.entries);
      const isDark = resolveImmersiveDark(doc, top.dark);
      const fg = isDark ? IMMERSIVE_OVERLAY_FG.dark : IMMERSIVE_OVERLAY_FG.light;
      if (!root.hasAttribute(IMMERSIVE_TITLEBAR_ATTR)) {
        root.setAttribute(IMMERSIVE_TITLEBAR_ATTR, '');
      }
      if (root.style.getPropertyValue(IMMERSIVE_OVERLAY_BG_VAR) !== IMMERSIVE_OVERLAY_BG) {
        root.style.setProperty(IMMERSIVE_OVERLAY_BG_VAR, IMMERSIVE_OVERLAY_BG);
      }
      if (root.style.getPropertyValue(IMMERSIVE_OVERLAY_FG_VAR) !== fg) {
        root.style.setProperty(IMMERSIVE_OVERLAY_FG_VAR, fg);
      }
      bucket.applied = true;
      return;
    }
    detachObservers(bucket);
    if (bucket.applied) {
      root.removeAttribute(IMMERSIVE_TITLEBAR_ATTR);
      root.style.removeProperty(IMMERSIVE_OVERLAY_BG_VAR);
      root.style.removeProperty(IMMERSIVE_OVERLAY_FG_VAR);
      bucket.applied = false;
    }
    buckets.delete(doc);
    activeDocs.delete(doc);
  };

  const ensureObservers = (doc, bucket) => {
    if (bucket.cleanupObservers || !doc) return;
    const cleanups = [];
    const win = doc.defaultView;
    const ObserverCtor = win?.MutationObserver ?? globalThis.MutationObserver;
    if (typeof ObserverCtor === 'function') {
      const observer = new ObserverCtor(() => sync(doc, bucket));
      if (doc.body) {
        observer.observe(doc.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
      }
      if (doc.documentElement) {
        observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-ds-theme-source'] });
      }
      cleanups.push(() => observer.disconnect());
    }
    if (typeof win?.matchMedia === 'function') {
      const media = win.matchMedia('(prefers-color-scheme: dark)');
      if (typeof media?.addEventListener === 'function') {
        const onSchemeChange = () => sync(doc, bucket);
        media.addEventListener('change', onSchemeChange);
        cleanups.push(() => media.removeEventListener('change', onSchemeChange));
      }
    }
    bucket.cleanupObservers = () => {
      for (const dispose of cleanups) dispose();
    };
  };

  return {
    acquire(doc, options = {}) {
      if (!doc?.documentElement) {
        return { update() {}, release() {} };
      }
      let bucket = buckets.get(doc);
      if (!bucket) {
        bucket = { entries: [], cleanupObservers: null, applied: false };
        buckets.set(doc, bucket);
      }
      const source = typeof options.source === 'string' ? options.source : 'guide';
      const entry = {
        source,
        priority: IMMERSIVE_SOURCE_PRIORITY[source] ?? 0,
        dark: typeof options.dark === 'boolean' ? options.dark : undefined,
        released: false,
      };
      bucket.entries.push(entry);
      activeDocs.add(doc);
      ensureObservers(doc, bucket);
      sync(doc, bucket);
      return {
        update(next = {}) {
          if (entry.released) return;
          if ('dark' in next) {
            entry.dark = typeof next.dark === 'boolean' ? next.dark : undefined;
          }
          sync(doc, bucket);
        },
        release() {
          if (entry.released) return;
          entry.released = true;
          const index = bucket.entries.indexOf(entry);
          if (index !== -1) bucket.entries.splice(index, 1);
          sync(doc, bucket);
        },
      };
    },
    activeCount(doc) {
      return buckets.get(doc)?.entries.length ?? 0;
    },
    acquireAriaHidden: acquireOverlayAriaHidden,
    dispose() {
      for (const doc of [...activeDocs]) {
        const bucket = buckets.get(doc);
        if (!bucket) continue;
        for (const entry of bucket.entries) entry.released = true;
        bucket.entries.length = 0;
        sync(doc, bucket);
      }
      activeDocs.clear();
    },
  };
}
