/** In-session keyword search: non-destructive CSS Custom Highlight API, header trigger, and floating bar. */

export const SESSION_SEARCH_HIGHLIGHT = 'tpcowork-session-search';
export const SESSION_SEARCH_ACTIVE_HIGHLIGHT = 'tpcowork-session-search-active';

const SESSION_SEARCH_MAX_MATCHES = 10_000;
const SESSION_SEARCH_DEBOUNCE_MS = 120;
const SESSION_SEARCH_DEFAULT_MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [role="menu"]';
const SESSION_SEARCH_EXCLUDED_SELECTOR = [
  'script', 'style', 'noscript', 'svg', 'template', 'input', 'textarea', 'select',
  '[hidden]', '[aria-hidden="true"]', '[data-composer-seat]', '[data-tpcowork-session-search]',
  '.tpcowork-task-panel', '[role="tooltip"]', '[role="menu"]', '[data-code-block-banner]', '[data-clock]',
].join(',');
const SESSION_SEARCH_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'BUTTON', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR',
  'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD',
  'TR', 'UL',
]);

/** Escape every RegExp metacharacter so user input is always matched literally. */
export function escapeRegExpLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Detect macOS from the Electron platform marker or navigator.platform. */
export function isMacPlatform(doc = typeof document === 'undefined' ? null : document, nav = typeof navigator === 'undefined' ? null : navigator) {
  const desktop = doc?.documentElement?.dataset?.platform;
  const device = desktop ?? nav?.platform ?? '';
  return /darwin|mac|iphone|ipad/iu.test(device);
}

/**
 * Match Ctrl+F everywhere and Cmd+F (Meta+F) on macOS without interfering with IME composition or extra modifiers.
 * @param event - keyboard event from capture listener.
 * @param mac - whether the current device runs macOS.
 * @returns true when the key gesture should open or refocus session search.
 */
export function isSessionSearchShortcut(event, mac) {
  if (!event || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey) return false;
  const isKeyF = event.code === 'KeyF' || (event.code === '' || event.code === undefined ? typeof event.key === 'string' && event.key.toLowerCase() === 'f' : false);
  if (!isKeyF) return false;
  if (mac) return (event.ctrlKey && !event.metaKey) || (event.metaKey && !event.ctrlKey);
  return event.ctrlKey && !event.metaKey;
}

/** Determine whether an element is visible transcript content eligible for text scanning. */
export function isSearchableElement(element) {
  if (!element || element.nodeType !== 1) return false;
  if (typeof element.matches === 'function' && element.matches(SESSION_SEARCH_EXCLUDED_SELECTOR)) return false;
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if ((style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') && style.overflow === 'hidden') return false;
  }
  return true;
}

/**
 * Collect contiguous inline text runs inside visible transcript blocks.
 * Inline formatting (bold, code spans, syntax-highlighted tokens) merges into one run, while block boundaries
 * prevent spurious matches across separate paragraphs, list items, or message bubbles.
 */
export function collectSearchRuns(root) {
  const runs = [];
  if (!root) return runs;
  let currentText = '';
  let currentSegments = [];
  const flush = () => {
    if (currentSegments.length === 0) return;
    runs.push({ text: currentText, segments: currentSegments });
    currentText = '';
    currentSegments = [];
  };
  const isBlockBoundary = element => SESSION_SEARCH_BLOCK_TAGS.has(element.tagName)
    || element.hasAttribute('data-chat-flow-key')
    || element.hasAttribute('data-chat-group-key');
  const walk = node => {
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const value = child.nodeValue ?? '';
        if (value.length === 0) continue;
        const start = currentText.length;
        currentText += value;
        currentSegments.push({ node: child, start, end: currentText.length });
      } else if (child.nodeType === 1) {
        if (!isSearchableElement(child)) continue;
        const block = isBlockBoundary(child);
        if (block) flush();
        walk(child);
        if (block) flush();
      }
    }
  };
  walk(root);
  flush();
  return runs;
}

/**
 * Find all case-insensitive literal occurrences of query inside visible transcript text under root.
 * Each result carries a live DOM Range without mutating the underlying React-owned DOM tree.
 */
export function findSessionSearchMatches(root, query, maxMatches = SESSION_SEARCH_MAX_MATCHES) {
  if (!root || typeof query !== 'string' || query.length === 0) return [];
  const doc = root.ownerDocument;
  if (!doc || typeof doc.createRange !== 'function') return [];
  const pattern = new RegExp(escapeRegExpLiteral(query), 'giu');
  const runs = collectSearchRuns(root);
  const matches = [];
  for (const run of runs) {
    if (matches.length >= maxMatches) break;
    pattern.lastIndex = 0;
    let segmentIndex = 0;
    let found;
    while ((found = pattern.exec(run.text)) !== null) {
      if (found[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const matchStart = found.index;
      const matchEnd = matchStart + found[0].length;
      while (segmentIndex < run.segments.length - 1 && run.segments[segmentIndex].end <= matchStart) {
        segmentIndex += 1;
      }
      const startSeg = run.segments[segmentIndex];
      let endIndex = segmentIndex;
      while (endIndex < run.segments.length - 1 && run.segments[endIndex].end < matchEnd) {
        endIndex += 1;
      }
      const endSeg = run.segments[endIndex];
      const startOffset = Math.max(0, matchStart - startSeg.start);
      const endOffset = Math.max(0, matchEnd - endSeg.start);
      try {
        const range = doc.createRange();
        range.setStart(startSeg.node, startOffset);
        range.setEnd(endSeg.node, endOffset);
        matches.push({ range, startNode: startSeg.node, startOffset, endNode: endSeg.node, endOffset });
      } catch {
        // Ignore stale text nodes if the DOM mutated mid-pass.
      }
      if (matches.length >= maxMatches) break;
    }
  }
  return matches;
}

/** Paint non-active and active match ranges through the CSS Custom Highlight API without DOM mutation. */
export function applySessionSearchHighlights(matches, activeIndex, registry = globalThis.CSS?.highlights, HighlightCtor = globalThis.Highlight) {
  if (!registry || typeof registry.delete !== 'function') return false;
  registry.delete(SESSION_SEARCH_HIGHLIGHT);
  registry.delete(SESSION_SEARCH_ACTIVE_HIGHLIGHT);
  if (typeof HighlightCtor !== 'function' || !Array.isArray(matches) || matches.length === 0) return true;
  const passive = new HighlightCtor();
  passive.priority = 1;
  let activeRange = null;
  for (let index = 0; index < matches.length; index += 1) {
    const range = matches[index]?.range;
    if (!range) continue;
    if (index === activeIndex) activeRange = range;
    else passive.add(range);
  }
  if (passive.size > 0) registry.set(SESSION_SEARCH_HIGHLIGHT, passive);
  if (activeRange !== null) {
    const active = new HighlightCtor(activeRange);
    active.priority = 2;
    registry.set(SESSION_SEARCH_ACTIVE_HIGHLIGHT, active);
  }
  return true;
}

/** Remove all session search highlights from the CSS Custom Highlight registry. */
export function clearSessionSearchHighlights(registry = globalThis.CSS?.highlights) {
  if (!registry || typeof registry.delete !== 'function') return;
  registry.delete(SESSION_SEARCH_HIGHLIGHT);
  registry.delete(SESSION_SEARCH_ACTIVE_HIGHLIGHT);
}

/** Scroll the conversation scrollport (and any scrollable code container) so the active match sits unobstructed. */
export function scrollMatchIntoView(match, scroller, searchBarEl, composerEl) {
  if (!match?.range) return;
  const view = scroller?.ownerDocument?.defaultView ?? match.startNode?.ownerDocument?.defaultView;
  const reducedMotion = Boolean(view?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
  const behavior = reducedMotion ? 'auto' : 'smooth';
  const rect = match.range.getBoundingClientRect?.()
    ?? match.range.getClientRects?.()[0]
    ?? match.startNode?.parentElement?.getBoundingClientRect?.();
  if (!scroller || !rect || (rect.width === 0 && rect.height === 0)) {
    const fallback = match.startNode?.parentElement;
    if (fallback && typeof fallback.scrollIntoView === 'function') {
      fallback.scrollIntoView({ block: 'center', inline: 'nearest', behavior });
    }
    return;
  }
  const scrollerRect = scroller.getBoundingClientRect();
  const topClearance = (searchBarEl?.getBoundingClientRect?.().height ?? 44) + 28;
  const bottomClearance = (composerEl?.getBoundingClientRect?.().height ?? 0) + 28;
  const usableHeight = Math.max(40, scrollerRect.height - topClearance - bottomClearance);
  const matchTopInContent = scroller.scrollTop + (rect.top - scrollerRect.top);
  const desiredTop = matchTopInContent - topClearance - Math.max(0, (usableHeight - rect.height) / 2);
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const targetTop = Math.min(maxTop, Math.max(0, desiredTop));
  if (typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top: targetTop, behavior });
  } else {
    scroller.scrollTop = targetTop;
  }
  // Reveal matches inside horizontally scrollable blocks such as wide code fences or tables.
  for (let parent = match.startNode?.parentElement; parent && parent !== scroller; parent = parent.parentElement) {
    if (parent.scrollWidth > parent.clientWidth + 1) {
      const box = parent.getBoundingClientRect();
      if (rect.left < box.left + 16 || rect.right > box.right - 16) {
        const desiredLeft = parent.scrollLeft + (rect.left - box.left) - Math.max(16, (box.width - rect.width) / 2);
        const maxLeft = Math.max(0, parent.scrollWidth - parent.clientWidth);
        const targetLeft = Math.min(maxLeft, Math.max(0, desiredLeft));
        if (typeof parent.scrollTo === 'function') parent.scrollTo({ left: targetLeft, behavior });
        else parent.scrollLeft = targetLeft;
      }
      break;
    }
  }
}

/**
 * Window-scoped coordinator linking the active session header search control with Ctrl+F / Cmd+F and Esc.
 * Only an active, visible conversation session without foreground modals can claim the shortcut.
 */
export function createSessionSearchRegistry(modalSelector = SESSION_SEARCH_DEFAULT_MODAL_SELECTOR) {
  const controllers = new Set();
  const isContentActive = content => Boolean(
    content
    && content.isConnected
    && content.getAttribute('data-content-phase') === 'active'
    && !content.closest('[hidden], [inert]')
    && content.ownerDocument?.defaultView?.getComputedStyle?.(content)?.display !== 'none',
  );
  const hasBlockingModal = doc => Boolean(doc?.querySelector?.(modalSelector));
  const activeController = (doc = typeof document === 'undefined' ? null : document) => {
    if (!doc || doc.documentElement?.dataset?.tpcoworkShortcutRecording !== undefined || hasBlockingModal(doc)) return null;
    for (const controller of controllers) {
      if (isContentActive(controller.getContent())) return controller;
    }
    return null;
  };
  return {
    register(controller) {
      controllers.add(controller);
      return () => { controllers.delete(controller); };
    },
    activeController,
    openActive() {
      const controller = activeController();
      if (!controller) return false;
      controller.openFromShortcut();
      return true;
    },
    listen(target = (typeof document !== 'undefined' ? document.defaultView : null) ?? (typeof window !== 'undefined' ? window : null), mac = isMacPlatform()) {
      if (typeof target?.addEventListener !== 'function') return () => {};
      const onKeyDown = event => {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        const doc = target.document ?? (typeof document !== 'undefined' ? document : null);
        if (!doc) return;
        const targetEl = event.target instanceof Element ? event.target : doc.activeElement;
        if (targetEl?.closest?.('.xterm, iframe, webview')) return;
        if (isSessionSearchShortcut(event, mac)) {
          const controller = activeController(doc);
          if (!controller) return;
          event.preventDefault();
          event.stopPropagation();
          controller.openFromShortcut();
          return;
        }
        if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
          const controller = activeController(doc);
          if (!controller || !controller.isOpen()) return;
          event.preventDefault();
          event.stopPropagation();
          controller.closeFromEscape();
        }
      };
      target.addEventListener('keydown', onKeyDown, true);
      return () => { target.removeEventListener('keydown', onKeyDown, true); };
    },
    dispose() {
      controllers.clear();
      clearSessionSearchHighlights();
    },
  };
}

/** Create the session header trigger button and portaled in-session search bar. */
export function createSessionSearchControl(React, createPortal, primitives) {
  const h = React.createElement;
  const {
    Button, Tooltip, focusWithoutRing,
    IconSearchOutlineRegular, IconChevronUpOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular,
  } = primitives;
  const SearchIcon = IconSearchOutlineRegular
    ?? (({ size = 15 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('circle', { cx: 11, cy: 11, r: 8 }), h('path', { d: 'm21 21-4.3-4.3' })));
  const PrevIcon = IconChevronUpOutlineRegular
    ?? (({ size = 14 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'm18 15-6-6-6 6' })));
  const NextIcon = IconChevronDownOutlineRegular
    ?? (({ size = 14 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'm6 9 6 6 6-6' })));
  const CloseIcon = IconCloseOutlineRegular
    ?? (({ size = 14 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: 'M18 6 6 18M6 6l12 12' })));

  return function SessionSearchControl({ sessionId, shortcuts, registry, t }) {
    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState('');
    const [matchCount, setMatchCount] = React.useState(0);
    const [activeIndex, setActiveIndex] = React.useState(-1);
    const [surface, setSurface] = React.useState(null);
    const triggerRef = React.useRef(null);
    const inputRef = React.useRef(null);
    const barRef = React.useRef(null);
    const openRef = React.useRef(false);
    const queryRef = React.useRef('');
    const matchesRef = React.useRef([]);
    const activeIndexRef = React.useRef(-1);
    const previousFocusRef = React.useRef(null);
    const debounceRef = React.useRef(null);
    const pendingSelectRef = React.useRef(false);
    const emptyCatalog = React.useMemo(() => [], []);
    const catalog = React.useSyncExternalStore(
      listener => shortcuts?.catalog?.subscribe?.(listener) ?? (() => {}),
      () => shortcuts?.catalog?.getSnapshot?.() ?? emptyCatalog,
      () => emptyCatalog,
    );
    const mac = isMacPlatform(triggerRef.current?.ownerDocument);
    const registeredShortcut = catalog.find(entry => entry.id === 'tpcowork.session.search');
    const shortcutKeys = registeredShortcut?.keys?.length
      ? registeredShortcut.keys
      : (mac ? ['⌘', 'F'] : ['Ctrl', '+', 'F']);
    const shortcutAria = registeredShortcut?.aria ?? (mac ? 'Meta+F' : 'Control+F');

    const locateContent = React.useCallback(() => {
      const button = triggerRef.current;
      if (!button) return null;
      const root = button.closest('[data-phase]');
      const sibling = root?.querySelector('[data-conversation-content]') ?? null;
      if (sibling) return sibling;
      const doc = button.ownerDocument;
      return Array.from(doc.querySelectorAll('[data-conversation-content]'))
        .find(node => node.getAttribute('data-conversation-session') === String(sessionId)) ?? null;
    }, [sessionId]);

    const clearPendingDebounce = React.useCallback(() => {
      if (debounceRef.current !== null) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    }, []);

    const focusInput = React.useCallback((selectAll = false) => {
      const input = inputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      if (selectAll && input.value.length > 0) input.select();
    }, []);

    const scrollCurrentMatch = React.useCallback((content, matches, index) => {
      if (!content || index < 0 || index >= matches.length) return;
      const scroller = content.querySelector('[data-conversation-scroll]');
      const composer = content.querySelector('[data-composer-seat]');
      scrollMatchIntoView(matches[index], scroller, barRef.current, composer);
    }, []);

    const runSearch = React.useCallback((nextQuery, { preserveIndex = false, scroll = false } = {}) => {
      const content = locateContent();
      if (!openRef.current || nextQuery === '' || !content) {
        matchesRef.current = [];
        activeIndexRef.current = -1;
        clearSessionSearchHighlights();
        setMatchCount(0);
        setActiveIndex(-1);
        return;
      }
      const flowRoot = content.querySelector('[data-chat-flow]');
      if (!flowRoot) {
        matchesRef.current = [];
        activeIndexRef.current = -1;
        clearSessionSearchHighlights();
        setMatchCount(0);
        setActiveIndex(-1);
        return;
      }
      const matches = findSessionSearchMatches(flowRoot, nextQuery);
      matchesRef.current = matches;
      let nextIndex = -1;
      if (matches.length > 0) {
        nextIndex = preserveIndex && activeIndexRef.current >= 0
          ? Math.min(activeIndexRef.current, matches.length - 1)
          : 0;
      }
      activeIndexRef.current = nextIndex;
      applySessionSearchHighlights(matches, nextIndex);
      setMatchCount(matches.length);
      setActiveIndex(nextIndex);
      if (scroll && nextIndex >= 0) scrollCurrentMatch(content, matches, nextIndex);
    }, [locateContent, scrollCurrentMatch]);

    const closeSearch = React.useCallback(({ restoreFocus = true } = {}) => {
      clearPendingDebounce();
      openRef.current = false;
      queryRef.current = '';
      matchesRef.current = [];
      activeIndexRef.current = -1;
      clearSessionSearchHighlights();
      setOpen(false);
      setQuery('');
      setMatchCount(0);
      setActiveIndex(-1);
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!restoreFocus) return;
      const doc = triggerRef.current?.ownerDocument;
      const candidate = previous
        && previous.isConnected
        && previous !== doc?.body
        && !previous.closest?.('[hidden], [inert]')
        && !previous.hasAttribute?.('disabled')
        ? previous
        : triggerRef.current;
      if (candidate && typeof candidate.focus === 'function') {
        if (typeof focusWithoutRing === 'function') focusWithoutRing(candidate);
        else candidate.focus({ preventScroll: true });
      }
    }, [clearPendingDebounce]);

    const openSearch = React.useCallback((fromShortcut = false) => {
      if (openRef.current) {
        if (fromShortcut) {
          focusInput(true);
        } else {
          closeSearch({ restoreFocus: true });
        }
        return;
      }
      const content = locateContent();
      if (!content || content.getAttribute('data-content-phase') !== 'active') return;
      const active = content.ownerDocument?.activeElement;
      previousFocusRef.current = active instanceof HTMLElement ? active : null;
      pendingSelectRef.current = fromShortcut;
      openRef.current = true;
      setSurface(content);
      setOpen(true);
    }, [closeSearch, focusInput, locateContent]);

    const stepMatch = React.useCallback(delta => {
      if (!openRef.current || queryRef.current === '') return;
      const content = locateContent();
      if (!content) return;
      const stale = matchesRef.current.length === 0
        || matchesRef.current.some(item => !item.startNode?.isConnected || !item.endNode?.isConnected);
      if (stale) runSearch(queryRef.current, { preserveIndex: true, scroll: false });
      const matches = matchesRef.current;
      if (matches.length === 0) return;
      const total = matches.length;
      const current = activeIndexRef.current;
      const nextIndex = current < 0 ? (delta >= 0 ? 0 : total - 1) : (current + delta + total) % total;
      activeIndexRef.current = nextIndex;
      applySessionSearchHighlights(matches, nextIndex);
      setActiveIndex(nextIndex);
      scrollCurrentMatch(content, matches, nextIndex);
    }, [locateContent, runSearch, scrollCurrentMatch]);

    // Reset all state and clear highlights whenever the session changes or this control unmounts.
    React.useEffect(() => {
      clearPendingDebounce();
      openRef.current = false;
      queryRef.current = '';
      matchesRef.current = [];
      activeIndexRef.current = -1;
      previousFocusRef.current = null;
      clearSessionSearchHighlights();
      setOpen(false);
      setQuery('');
      setMatchCount(0);
      setActiveIndex(-1);
      setSurface(null);
      return () => {
        clearPendingDebounce();
        openRef.current = false;
        matchesRef.current = [];
        activeIndexRef.current = -1;
        clearSessionSearchHighlights();
      };
    }, [sessionId, clearPendingDebounce]);

    // Register with the window shortcut registry while this session control is mounted.
    React.useEffect(() => {
      if (!registry) return undefined;
      return registry.register({
        sessionId,
        getContent: locateContent,
        isOpen: () => openRef.current,
        openFromShortcut: () => openSearch(true),
        closeFromEscape: () => closeSearch({ restoreFocus: true }),
      });
    }, [registry, sessionId, locateContent, openSearch, closeSearch]);

    // Focus input immediately when the floating search bar mounts.
    React.useLayoutEffect(() => {
      if (!open || !surface) return;
      focusInput(pendingSelectRef.current);
      pendingSelectRef.current = false;
      if (queryRef.current !== '') runSearch(queryRef.current, { preserveIndex: true, scroll: true });
    }, [open, surface, focusInput, runSearch]);

    // Debounced live refresh for streaming tokens, new messages, and expanded/collapsed disclosures.
    React.useEffect(() => {
      if (!open || query === '' || !surface) return undefined;
      const flowRoot = surface.querySelector('[data-chat-flow]');
      if (!flowRoot || typeof MutationObserver === 'undefined') return undefined;
      const observer = new MutationObserver(() => {
        clearPendingDebounce();
        debounceRef.current = setTimeout(() => {
          debounceRef.current = null;
          if (!openRef.current || queryRef.current === '') return;
          runSearch(queryRef.current, { preserveIndex: true, scroll: false });
        }, SESSION_SEARCH_DEBOUNCE_MS);
      });
      observer.observe(flowRoot, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['hidden'],
      });
      return () => {
        observer.disconnect();
        clearPendingDebounce();
      };
    }, [open, query, surface, runSearch, clearPendingDebounce]);

    const onQueryChange = event => {
      const next = event.target.value;
      queryRef.current = next;
      setQuery(next);
      clearPendingDebounce();
      runSearch(next, { preserveIndex: false, scroll: true });
    };

    const onInputKeyDown = event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        stepMatch(event.shiftKey ? -1 : 1);
        return;
      }
      if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch({ restoreFocus: true });
      }
    };

    const clearQuery = () => {
      queryRef.current = '';
      setQuery('');
      clearPendingDebounce();
      runSearch('', { preserveIndex: false, scroll: false });
      focusInput(false);
    };

    const hasQuery = query.length > 0;
    const noResults = hasQuery && matchCount === 0;
    const countText = hasQuery ? `${matchCount === 0 ? 0 : activeIndex + 1} / ${matchCount}` : '';
    const prevKeys = mac ? ['⇧', 'Enter'] : ['Shift', '+', 'Enter'];
    const nextKeys = ['Enter'];
    const closeKeys = ['Esc'];

    const trigger = h(Tooltip, { label: t('sessionSearch'), shortcutKeys, side: 'bottom', delayMs: 500, portal: true },
      h(Button, {
        ref: triggerRef,
        size: 'sm',
        className: 'tpcowork-session-search-trigger',
        'aria-label': t('sessionSearch'),
        'aria-pressed': open,
        'aria-keyshortcuts': shortcutAria,
        'data-testid': 'session-search-trigger',
        onClick: () => openSearch(false),
      }, h(SearchIcon, { size: 15 })));

    const searchBar = open && surface ? createPortal(
      h('div', {
        ref: barRef,
        className: 'tpcowork-session-search',
        role: 'search',
        'aria-label': t('sessionSearch'),
        'data-tpcowork-session-search': '',
        'data-testid': 'session-search-bar',
      },
      h('div', { className: 'tpcowork-session-search-row' },
        h('span', { className: 'tpcowork-session-search-icon', 'aria-hidden': true }, h(SearchIcon, { size: 14 })),
        h('input', {
          ref: inputRef,
          type: 'text',
          className: 'tpcowork-session-search-input',
          value: query,
          placeholder: t('sessionSearchPlaceholder'),
          'aria-label': t('sessionSearchInput'),
          'data-testid': 'session-search-input',
          spellCheck: false,
          autoComplete: 'off',
          onChange: onQueryChange,
          onKeyDown: onInputKeyDown,
        }),
        hasQuery ? h(Tooltip, { label: t('sessionSearchClear'), side: 'bottom', delayMs: 500, portal: true },
          h('button', {
            type: 'button',
            className: 'tpcowork-session-search-clear',
            'aria-label': t('sessionSearchClear'),
            'data-testid': 'session-search-clear',
            onClick: clearQuery,
          }, h(CloseIcon, { size: 12 }))) : null,
        hasQuery ? h('span', {
          className: 'tpcowork-session-search-count',
          role: 'status',
          'aria-live': 'polite',
          'aria-label': noResults ? t('sessionSearchNoResults') : countText,
          'data-empty': noResults || undefined,
          'data-testid': 'session-search-count',
        }, countText) : null,
        h('span', { className: 'tpcowork-session-search-divider', 'aria-hidden': true }),
        h(Tooltip, { label: t('sessionSearchPrev'), shortcutKeys: prevKeys, side: 'bottom', delayMs: 500, portal: true },
          h('button', {
            type: 'button',
            className: 'tpcowork-session-search-nav',
            disabled: matchCount === 0,
            'aria-label': t('sessionSearchPrev'),
            'data-testid': 'session-search-prev',
            onClick: () => stepMatch(-1),
          }, h(PrevIcon, { size: 14 }))),
        h(Tooltip, { label: t('sessionSearchNext'), shortcutKeys: nextKeys, side: 'bottom', delayMs: 500, portal: true },
          h('button', {
            type: 'button',
            className: 'tpcowork-session-search-nav',
            disabled: matchCount === 0,
            'aria-label': t('sessionSearchNext'),
            'data-testid': 'session-search-next',
            onClick: () => stepMatch(1),
          }, h(NextIcon, { size: 14 }))),
        h(Tooltip, { label: t('sessionSearchClose'), shortcutKeys: closeKeys, side: 'bottom', delayMs: 500, portal: true },
          h('button', {
            type: 'button',
            className: 'tpcowork-session-search-nav',
            'aria-label': t('sessionSearchClose'),
            'data-testid': 'session-search-close',
            onClick: () => closeSearch({ restoreFocus: true }),
          }, h(CloseIcon, { size: 14 })))),
      noResults ? h('div', {
        className: 'tpcowork-session-search-empty',
        'data-testid': 'session-search-empty',
      }, t('sessionSearchNoResults')) : null),
      surface,
    ) : null;

    return h(React.Fragment, null, trigger, searchBar);
  };
}
