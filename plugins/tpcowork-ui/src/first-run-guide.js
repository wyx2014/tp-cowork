/** Saved once the guide is finished or skipped; per device, like the other General preferences. */
export const FIRST_RUN_GUIDE_KEY = 'tpcowork.first-run-guide.v1';
/** 界面字号 choices within the reference product's 12–20px range; 14px is the default. */
export const FIRST_RUN_FONT_SIZES = Object.freeze([13, 14, 16]);
/** Supported interface theme modes presented on the back of the partner pass. */
export const FIRST_RUN_THEMES = Object.freeze(['light', 'dark', 'system']);

const COMPLETED_GUIDE_STATES = new Set(['done', 'skipped']);

/**
 * Whether a persisted storage value represents a finished or skipped first-run guide.
 * Legacy or partial mid-flow values return `false` so upgraded installs cleanly complete setup once.
 * @param value - Value read from storage.
 */
export function isFirstRunGuideCompleted(value) {
  return typeof value === 'string' && COMPLETED_GUIDE_STATES.has(value);
}

/**
 * Whether the guide is due and the calls that show or end it. Existing installs that already
 * recorded `done` or `skipped` never see it again unless reopened from General settings.
 * @param storage - `localStorage`, or a stand-in for tests.
 */
export function createFirstRunGuideState(storage = globalThis.localStorage) {
  const listeners = new Set();
  let open = false;
  try {
    open = Boolean(storage) && !isFirstRunGuideCompleted(storage.getItem(FIRST_RUN_GUIDE_KEY));
  } catch (_error) {
    open = false;
  }
  const publish = next => {
    open = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    source: {
      getSnapshot: () => open,
      subscribe: listener => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    /** Reopen from General settings. */
    show: () => publish(true),
    /** @param reason - 'done' after 和 TP Cowork 开工, 'skipped' after 跳过. */
    finish(reason) {
      const normalized = reason === 'skipped' ? 'skipped' : 'done';
      try {
        storage?.setItem(FIRST_RUN_GUIDE_KEY, normalized);
      } catch (_error) {
        /* The guide still closes for this run. */
      }
      publish(false);
    },
  };
}

// Studio coordinates for the 3D lanyard and badge rig: CSS pixels, +y down, +z toward the viewer.
const PASS_PI = Math.PI;
const PASS_D = 1160;
const PASS_CY = 270;
const PASS_H = 422;
const PASS_W = 300;
const PASS_EDGE = 3.4;
const PASS_PIN = 13;
const PASS_REST = 116;
const PASS_AXES = ['swing', 'roll', 'lift', 'pitch', 'yaw', 'bend'];
const PASS_VELOCITY_LIMITS = { swing: 2.9, roll: 1.5, lift: 240, pitch: 1.1, yaw: 6, bend: 170 };

const passClamp = (x, min, max) => Math.max(min, Math.min(max, x));
const passMix = (a, b, t) => a + (b - a) * t;
const passDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const passShift = (p, v, d) => [p[0] + v[0] * d, p[1] + v[1] * d, p[2] + v[2] * d];
const passCombine = (a, x, b, y) => [a[0] * x + b[0] * y, a[1] * x + b[1] * y, a[2] * x + b[2] * y];
const passCross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const passNorm = a => {
  const k = 1 / Math.sqrt(passDot(a, a) || 1);
  return [a[0] * k, a[1] * k, a[2] * k];
};
const passScreen = a => {
  const s = PASS_D / (PASS_D - a[2]);
  return [a[0] * s, PASS_CY + (a[1] - PASS_CY) * s, s];
};
const passBasis = (roll, pitch, yaw) => {
  const c = Math.cos(roll);
  const s = Math.sin(roll);
  const d = Math.cos(pitch);
  const h = Math.sin(pitch);
  const m = Math.cos(yaw);
  const n = Math.sin(yaw);
  return [
    [c * m + s * h * n, -s * m + c * h * n, -d * n],
    [s * d, c * d, h],
    [c * n - s * h * m, -s * n - c * h * m, d * m],
  ];
};
const passPos = (p, x, y, z, u, v, n) => passShift(passShift(passShift(p, u, x), v, y), n, z);
const passHere = (p, x, y, z) => passPos(p.o, x, y, z, p.u, p.v, p.n);

function passRoundPoints(hw, hh, r, cy) {
  const path = [];
  for (let i = 0; i < 4; i++) {
    const x = (i === 0 || i === 3 ? 1 : -1) * (hw - r);
    const y = (i <= 1 ? 1 : -1) * (hh - r);
    for (let j = 0; j <= 9; j++) {
      const a = (i + j / 9) * PASS_PI / 2;
      path.push([x + r * Math.cos(a), cy + y + r * Math.sin(a)]);
    }
  }
  return path;
}

const PASS_BORDER_POINTS = passRoundPoints(PASS_W / 2, PASS_H / 2, 21, PASS_PIN + PASS_H / 2);
const PASS_SLOT_POINTS = passRoundPoints(31, 6, 6, PASS_PIN + 22);

function passHull(points) {
  const path = [];
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 0; i < 2; i++) {
    const first = path.length;
    for (const c of points) {
      while (path.length >= first + 2) {
        const a = path[path.length - 2];
        const b = path[path.length - 1];
        if ((b[0] - a[0]) * (c[1] - a[1]) > (b[1] - a[1]) * (c[0] - a[0])) break;
        path.pop();
      }
      path.push(c);
    }
    path.pop();
    points.reverse();
  }
  return path;
}

let cachedPassCloth = null;

/** Generate one woven twill lanyard period lazily on first canvas render. */
function getPassCloth(doc) {
  if (cachedPassCloth) return cachedPassCloth;
  if (!doc || typeof doc.createElement !== 'function') return null;
  const tile = doc.createElement('canvas');
  const k = 4;
  const w = tile.width = 44 * k;
  const h = tile.height = 96 * k;
  let ctx;
  try {
    ctx = tile.getContext('2d');
  } catch (_error) {
    return null;
  }
  if (!ctx) return null;
  ctx.scale(k, k);
  const dye = ctx.createLinearGradient(0, 0, 44, 0);
  for (const [at, tint] of [
    [0, '#071031'], [0.036, '#405b97'], [0.078, '#18264c'], [0.15, '#273c72'],
    [0.38, '#23447e'], [0.75, '#1f3566'], [0.92, '#13274f'], [0.96, '#485f97'], [1, '#08132e'],
  ]) {
    dye.addColorStop(at, tint);
  }
  ctx.fillStyle = dye;
  ctx.fillRect(0, 0, 44, 96);
  ctx.lineWidth = 0.58;
  ctx.strokeStyle = '#9db7e08a';
  ctx.setLineDash([1.25, 1.5]);
  ctx.beginPath();
  ctx.moveTo(4, 0);
  ctx.lineTo(4, 96);
  ctx.moveTo(40, 0);
  ctx.lineTo(40, 96);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.translate(22, 11);
  ctx.rotate(PASS_PI / 2);
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.strokeStyle = '#e0efff';
  ctx.lineWidth = 2.45;
  if (typeof Path2D === 'function') {
    ctx.stroke(new Path2D('M6-.6 8.5 4H13L15.5 0 13-4H7.5M10 .5 7.5-4H3L.5 0 3 4H8.5'));
  }
  ctx.font = '650 11px -apple-system,BlinkMacSystemFont,Arial,sans-serif';
  ctx.fillStyle = '#f0f8ff';
  ctx.fillText('TP Cowork', 21, 3.85, 54);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      const off = (Math.floor(x / 5) % 2) * PASS_PI;
      const a = y * PASS_PI / 4;
      const b = x * PASS_PI / 3;
      const grain = 6.7 * Math.sin(a + off) + 4.6 * Math.sin(b) + 4.3 * Math.cos((x + y) * 0.74)
        + 3.8 * Math.cos(a * 2) + 3.6 * Math.sin(x * y * 231.87);
      for (let c = 0; c < 3; c++) pixels[i + c] += grain;
    }
  }
  cachedPassCloth = { w, h, pixels };
  return cachedPassCloth;
}

const PASS_UPPER_WAVES = [
  'M-18 237 C55 317 157 290 211 235 S289 188 346 162',
  'M-18 238.9 C55 314.8 157 291.7 211 236.8 S289 190.4 346 163.1',
  'M-18 240.8 C55 312.6 157 293.4 211 238.6 S289 192.8 346 164.2',
  'M-18 242.7 C55 310.4 157 295.1 211 240.4 S289 195.2 346 165.3',
  'M-18 244.6 C55 308.2 157 296.8 211 242.2 S289 197.6 346 166.4',
  'M-18 246.5 C55 306 157 298.5 211 244 S289 200 346 167.5',
  'M-18 248.4 C55 303.8 157 300.2 211 245.8 S289 202.4 346 168.6',
  'M-18 250.3 C55 301.6 157 301.9 211 247.6 S289 204.8 346 169.7',
  'M-18 252.2 C55 299.4 157 303.6 211 249.4 S289 207.2 346 170.8',
  'M-18 254.1 C55 297.2 157 305.3 211 251.2 S289 209.6 346 171.9',
  'M-18 256 C55 295 157 307 211 253 S289 212 346 173',
  'M-18 257.9 C55 292.8 157 308.7 211 254.8 S289 214.4 346 174.1',
  'M-18 259.8 C55 290.6 157 310.4 211 256.6 S289 216.8 346 175.2',
  'M-18 261.7 C55 288.4 157 312.1 211 258.4 S289 219.2 346 176.3',
  'M-18 263.6 C55 286.2 157 313.8 211 260.2 S289 221.6 346 177.4',
  'M-18 265.5 C55 284 157 315.5 211 262 S289 224 346 178.5',
  'M-18 267.4 C55 281.8 157 317.2 211 263.8 S289 226.4 346 179.6',
];

const PASS_LOWER_WAVES_A = [
  'M-8 410 C62 398 91 488 157 419 S279 352 338 293',
  'M-8 412.5 C62 399.77 91 486.98 157 420.5 S279 354.7 338 295.25',
  'M-8 415 C62 401.54 91 485.96 157 422 S279 357.4 338 297.5',
  'M-8 417.5 C62 403.31 91 484.94 157 423.5 S279 360.1 338 299.75',
  'M-8 420 C62 405.08 91 483.92 157 425 S279 362.8 338 302',
  'M-8 422.5 C62 406.85 91 482.9 157 426.5 S279 365.5 338 304.25',
  'M-8 425 C62 408.62 91 481.88 157 428 S279 368.2 338 306.5',
  'M-8 427.5 C62 410.39 91 480.86 157 429.5 S279 370.9 338 308.75',
  'M-8 430 C62 412.16 91 479.84 157 431 S279 373.6 338 311',
  'M-8 432.5 C62 413.93 91 478.82 157 432.5 S279 376.3 338 313.25',
  'M-8 435 C62 415.7 91 477.8 157 434 S279 379 338 315.5',
  'M-8 437.5 C62 417.47 91 476.78 157 435.5 S279 381.7 338 317.75',
  'M-8 440 C62 419.24 91 475.76 157 437 S279 384.4 338 320',
  'M-8 442.5 C62 421.01 91 474.74 157 438.5 S279 387.1 338 322.25',
  'M-8 445 C62 422.78 91 473.72 157 440 S279 389.8 338 324.5',
  'M-8 447.5 C62 424.55 91 472.7 157 441.5 S279 392.5 338 326.75',
  'M-8 450 C62 426.32 91 471.68 157 443 S279 395.2 338 329',
  'M-8 452.5 C62 428.09 91 470.66 157 444.5 S279 397.9 338 331.25',
  'M-8 455 C62 429.86 91 469.64 157 446 S279 400.6 338 333.5',
  'M-8 457.5 C62 431.63 91 468.62 157 447.5 S279 403.3 338 335.75',
  'M-8 460 C62 433.4 91 467.6 157 449 S279 406 338 338',
  'M-8 462.5 C62 435.17 91 466.58 157 450.5 S279 408.7 338 340.25',
  'M-8 465 C62 436.94 91 465.56 157 452 S279 411.4 338 342.5',
  'M-8 467.5 C62 438.71 91 464.54 157 453.5 S279 414.1 338 344.75',
];

const PASS_LOWER_WAVES_B = [
  'M-8 438 C102 424 121 486 208 427 S275 429 338 369',
  'M-8 440.75 C102 425.85 121 485.3 208 428.66 S275 430.4 338 371.1',
  'M-8 443.5 C102 427.7 121 484.6 208 430.32 S275 431.8 338 373.2',
  'M-8 446.25 C102 429.55 121 483.9 208 431.98 S275 433.2 338 375.3',
  'M-8 449 C102 431.4 121 483.2 208 433.64 S275 434.6 338 377.4',
  'M-8 451.75 C102 433.25 121 482.5 208 435.3 S275 436 338 379.5',
  'M-8 454.5 C102 435.1 121 481.8 208 436.96 S275 437.4 338 381.6',
  'M-8 457.25 C102 436.95 121 481.1 208 438.62 S275 438.8 338 383.7',
  'M-8 460 C102 438.8 121 480.4 208 440.28 S275 440.2 338 385.8',
  'M-8 462.75 C102 440.65 121 479.7 208 441.94 S275 441.6 338 387.9',
  'M-8 465.5 C102 442.5 121 479 208 443.6 S275 443 338 390',
  'M-8 468.25 C102 444.35 121 478.3 208 445.26 S275 444.4 338 392.1',
  'M-8 471 C102 446.2 121 477.6 208 446.92 S275 445.8 338 394.2',
  'M-8 473.75 C102 448.05 121 476.9 208 448.58 S275 447.2 338 396.3',
  'M-8 476.5 C102 449.9 121 476.2 208 450.24 S275 448.6 338 398.4',
];

/**
 * Interactive 3D lanyard Partner Pass onboarding experience rendered in `shell.overlay`.
 * Front: TP Cowork partner identity with waving pet portrait, holographic seal, iridescent whale
 * fluke, barcode, serial, woven twill lanyard, brushed steel clamp, and dual slot links.
 * Back: live preference controls for Language, Theme, and Text size wired directly to DSH stores.
 * Dragging swings and twists the badge; releasing settles back to rest and stops rAF cleanly.
 */
export function createFirstRunGuide(React, _primitives, _appVersion = '', _brandIcon = '', partnerPortrait = '') {
  const h = React.createElement;
  const { useEffect, useRef, useState, useSyncExternalStore } = React;

  return function FirstRunGuide({ t, useGuide, finish, theme, preferences, locale }) {
    const open = useGuide(value => value);
    const [reverse, setReverse] = useState(false);
    const [statusAnnouncement, setStatusAnnouncement] = useState('');
    const rootRef = useRef(null);
    const stageRef = useRef(null);
    const spaceRef = useRef(null);
    const castRef = useRef(null);
    const rimRef = useRef(null);
    const cardRef = useRef(null);
    const frontRef = useRef(null);
    const backRef = useRef(null);
    const prefTitleRef = useRef(null);
    const hardwareRef = useRef(null);
    const gripRef = useRef(null);
    const actionsRef = useRef(null);
    const controllerRef = useRef(null);

    const appearance = useSyncExternalStore(theme.subscribe, theme.get);
    const followSystem = useSyncExternalStore(preferences.subscribe, () => preferences.get().followSystemLanguage);
    const language = useSyncExternalStore(locale.subscribe, locale.get);

    const resolvedScheme = appearance?.active?.colorScheme;
    const isDark = resolvedScheme
      ? resolvedScheme === 'dark'
      : (typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme'))
        || appearance?.preference === 'dark';

    const latestRef = useRef({ t, isDark, reverse });
    latestRef.current = { t, isDark, reverse };

    // Reset side state whenever the guide opens (first run or reopened from General settings).
    useEffect(() => {
      if (open) {
        setReverse(false);
        setStatusAnnouncement('');
      }
    }, [open]);

    // Sync inert property and attribute for Chromium and JSDOM compatibility.
    useEffect(() => {
      if (!open) return;
      const frontEl = frontRef.current;
      const backEl = backRef.current;
      if (frontEl) {
        frontEl.inert = reverse;
        frontEl.toggleAttribute?.('inert', reverse);
      }
      if (backEl) {
        backEl.inert = !reverse;
        backEl.toggleAttribute?.('inert', !reverse);
      }
    }, [open, reverse]);

    // Mount the 3D lanyard physics & canvas rig for the active lifetime of the overlay.
    useEffect(() => {
      if (!open) return undefined;
      const root = rootRef.current;
      const stage = stageRef.current;
      const space = spaceRef.current;
      const cast = castRef.current;
      const rim = rimRef.current;
      const card = cardRef.current;
      const front = frontRef.current;
      const back = backRef.current;
      const hardwareCanvas = hardwareRef.current;
      const grip = gripRef.current;
      if (!root || !stage || !space || !cast || !rim || !card || !front || !back || !hardwareCanvas || !grip) {
        return undefined;
      }

      const doc = root.ownerDocument;
      const win = doc.defaultView ?? globalThis;
      const reducedQuery = typeof win.matchMedia === 'function'
        ? win.matchMedia('(prefers-reduced-motion: reduce)')
        : { matches: false, addEventListener: null, removeEventListener: null };
      const darkSchemeQuery = typeof win.matchMedia === 'function'
        ? win.matchMedia('(prefers-color-scheme: dark)')
        : { matches: false, addEventListener: null, removeEventListener: null };

      let disposed = false;
      let sideReverse = false;
      let scale = 1;
      let half = 320;
      let themeDark = latestRef.current.isDark;
      let arrived = false;

      // Software depth buffer for the woven twill strap, brushed clamp, and dual steel slot rings.
      let metalContext = null;
      let cloth = null;
      let layer = null;
      let rgba = null;
      let depth = null;
      const density = 2.5;
      const HW = 260;
      const HH = 196;
      const tw = HW * density;
      const th = HH * density;
      try {
        metalContext = hardwareCanvas.getContext('2d');
      } catch (_error) {
        metalContext = null;
      }
      if (metalContext) {
        cloth = getPassCloth(doc);
        hardwareCanvas.width = tw;
        hardwareCanvas.height = th;
        Object.assign(hardwareCanvas.style, { width: `${HW}px`, height: `${HH}px`, left: `${-HW / 2}px` });
        layer = metalContext.createImageData(tw, th);
        rgba = new Uint32Array(layer.data.buffer);
        depth = new Float32Array(tw * th);
      }

      let rimContext = null;
      const rimScale = 2;
      const rimW = 900;
      const rimH = 590;
      try {
        rimContext = rim.getContext('2d');
      } catch (_error) {
        rimContext = null;
      }
      if (rimContext) {
        rim.width = rimW * rimScale;
        rim.height = rimH * rimScale;
        Object.assign(rim.style, { width: `${rimW}px`, height: `${rimH}px`, left: `${-rimW / 2}px` });
        rimContext.setTransform(rimScale, 0, 0, rimScale, rimW / 2 * rimScale, 0);
      }

      const vertex = (point, a = 0, b = 0, c = 0) => {
        const p = passScreen(point);
        return [(p[0] + HW / 2) * density, p[1] * density, p[2], a, b, c];
      };

      const triangle = (a, b, c, mode) => {
        const x0 = Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0]) - 0.5));
        const x1 = Math.min(tw - 1, Math.floor(Math.max(a[0], b[0], c[0]) - 0.5));
        const y0 = Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1]) - 0.5));
        const y1 = Math.min(th - 1, Math.floor(Math.max(a[1], b[1], c[1]) - 0.5));
        if (x1 < x0 || y1 < y0) return;
        const ux = b[0] - a[0];
        const uy = b[1] - a[1];
        const vx = c[0] - a[0];
        const vy = c[1] - a[1];
        const det = ux * vy - uy * vx;
        if (Math.abs(det) < 1e-8) return;
        const du = vy / det;
        const dv = -uy / det;
        for (let y = y0; y <= y1; y++) {
          let u = (x0 + 0.5 - a[0]) * du - (y + 0.5 - a[1]) * vx / det;
          let v = (x0 + 0.5 - a[0]) * dv + (y + 0.5 - a[1]) * ux / det;
          let index = y * tw + x0;
          for (let x = x0; x <= x1; x++, index++, u += du, v += dv) {
            const l = 1 - u - v;
            if (l < -0.0001 || u < -0.0001 || v < -0.0001) continue;
            const z = a[2] * l + b[2] * u + c[2] * v;
            if (z <= depth[index]) continue;
            depth[index] = z;
            if (mode === 0) continue;
            const p = a[3] * l + b[3] * u + c[3] * v;
            const q = a[4] * l + b[4] * u + c[4] * v;
            const r = a[5] * l + b[5] * u + c[5] * v;
            if (mode === 2 && cloth) {
              const px = passClamp(p | 0, 0, cloth.w - 1);
              const py = passClamp(q | 0, 0, cloth.h - 1);
              const offset = 4 * (px + py * cloth.w);
              const tex = cloth.pixels;
              rgba[index] = 0xff000000
                | (Math.min(255, tex[offset + 2] * r) << 16)
                | (Math.min(255, tex[offset + 1] * r) << 8)
                | (Math.min(255, tex[offset] * r) | 0);
            } else {
              rgba[index] = 0xff000000 | (r << 16) | (q << 8) | (p | 0);
            }
          }
        }
      };

      const quad = (a, b, c, d, m) => {
        triangle(a, b, c, m);
        triangle(a, c, d, m);
      };

      const grid = (columns, rows, make, m = 1) => {
        let prev = [];
        for (let j = 0; j <= rows; j++) {
          const row = [];
          for (let i = 0; i <= columns; i++) {
            row[i] = make(i / columns, j / rows, i, j);
            if (i && j) quad(prev[i - 1], prev[i], row[i], row[i - 1], m);
          }
          prev = row;
        }
      };

      const occlude = p => {
        const point = (x, y, z) => vertex(passHere(p, x, y + PASS_PIN, z));
        for (const z of [-PASS_EDGE, PASS_EDGE]) {
          for (const [x, y, w, hRect] of [[-150, 0, 300, 16], [-150, 28, 300, PASS_H - 28], [-150, 16, 125, 12], [25, 16, 125, 12]]) {
            quad(point(x, y, z), point(x + w, y, z), point(x + w, y + hRect, z), point(x, y + hRect, z), 0);
          }
        }
        for (const [y, w] of [[0, 150], [16, 25], [28, 25]]) {
          quad(point(-w, y, -PASS_EDGE), point(w, y, -PASS_EDGE), point(w, y, PASS_EDGE), point(-w, y, PASS_EDGE), 0);
        }
      };

      const steel = (pt, n, level = 1) => {
        const k = 2 * n[2];
        const x = k * n[0];
        const y = k * n[1];
        const z = k * n[2] - 1;
        const ry = y + 0.19 * x - 0.08 * z;
        const rx = x - 0.14 * y + 0.17 * z;
        let f = 135 - 62 * ry + 26 * Math.cos(rx * 7.1) + 16 * Math.cos(ry * 16);
        f += 116 * passClamp(1 - Math.abs(ry + 0.47) * 5, 0, 1) + 98 * passClamp(1 - Math.abs(rx - 0.58) * 9, 0, 1);
        f -= 109 * passClamp(1 - Math.abs(ry - 0.11) * 8, 0, 1) + 95 * passClamp(1 - Math.abs(rx + 0.38) * 5.5, 0, 1);
        f += 118 * passClamp(1 - Math.abs(ry - 0.65) * 4.5, 0, 1) + 140 * passClamp(1 - Math.abs(rx + 0.7) * 11, 0, 1);
        f = passClamp(f * level, 18, 252);
        return vertex(pt, f * 0.964, Math.min(255, f + 5), Math.min(255, f + 16));
      };

      const link = (O, U, V, radius, wire, big) => {
        const N = passCross(U, V);
        grid(big ? 52 : 36, big ? 22 : 16, (a, b) => {
          const angle = a * PASS_PI * 2;
          const theta = b * PASS_PI * 2;
          const radial = passCombine(U, Math.cos(angle), V, Math.sin(angle));
          const normal = passCombine(radial, Math.cos(theta), N, Math.sin(theta));
          const pt = passShift(passShift(O, radial, radius), normal, wire);
          return steel(pt, normal, passClamp(0.7 + 0.48 * Math.sin(angle) + 0.09 * Math.abs(Math.cos(angle)), 0.64, 1.14));
        });
      };

      const clampBody = (o, u, v, n, twist) => {
        const center = passShift(o, v, -21.8);
        const to = (x, y, z) => passPos(center, x, y, z, u, v, n);
        const width = 25;
        const height = 12.3;
        const r = 5.7;
        const profile = [
          [-0.4, -3.5, 0.95], [0, -2.7, 0.64], [0, 2.4, 0.79], [-0.25, 3.2, 0.86],
          [-1, 3.85, 1.19], [-1.55, 4, 0.91], [-1.9, 3.78, 0.54], [-2.25, 3.6, 0.98],
        ];
        const rc = (i, pad = 0) => {
          const side = Math.min(3, Math.floor(i / 8));
          const ang = (side + (i - side * 8) / 7) * PASS_PI / 2;
          return [
            (side === 0 || side === 3 ? 1 : -1) * (width - r) + (r + pad) * Math.cos(ang),
            (side <= 1 ? 1 : -1) * (height - r) + (r + pad) * Math.sin(ang),
            ang,
          ];
        };
        grid(32, profile.length - 1, (_s, _t, i, j) => {
          const [inset, z, shade] = profile[j];
          const [x, y, a] = rc(i > 31 ? 0 : i, inset);
          const normal = passCombine(passCombine(u, Math.cos(a), v, Math.sin(a)), Math.cos((j - 2) * 0.48), n, Math.sin((j - 2) * 0.48));
          return steel(to(x, y, z), normal, shade);
        });
        const hInner = height - 2.2;
        const rad = r - 2.2;
        grid(42, 20, (s, tVal) => {
          const y = (tVal * 2 - 1) * hInner;
          const yd = Math.max(0, Math.abs(y) - hInner + rad);
          const x = (s * 2 - 1) * (width - r + Math.sqrt(Math.max(0, rad * rad - yd * yd)));
          const a = x + twist * 16 - y * 0.17;
          let brightness = 155 + 34 * Math.cos(a * 0.29) + 15 * Math.cos(a * 0.52)
            + 29 * passClamp(1 - Math.abs(a + 16) * 0.27, 0, 1)
            + 21 * passClamp(1 - Math.abs(a - 10) * 0.21, 0, 1);
          brightness = passClamp(brightness + 18 * Math.cos(tVal * PASS_PI) + 3 * Math.cos(tVal * 253), 57, 234);
          return vertex(to(x, y, 3.62), brightness * 0.955, brightness + 1, brightness + 14);
        });
        link(passShift(o, v, -3.8), u, v, 6.9, 2.1, false);
      };

      const ribbon = p => {
        const O = p.o;
        const last = passNorm([O[0] * 0.77 - p.flex * 1.8, O[1] + 6, O[2] - p.fold]);
        const end = passShift(O, last, -29);
        const a = [0, 0, -3];
        const b = [end[0] * 0.25 + p.flex * 0.79, Math.max(12, end[1] * 0.32), end[2] * 0.4 + p.fold];
        const c = passShift(end, last, -Math.max(14, (end[1] + 6) * 0.36));
        const twist = p.twist;
        let center;
        let axis;
        let normal;
        let width;
        let tangent;
        const length = Math.sqrt(passDot(end, end));
        grid(12, 43, (s, _t, i, j) => {
          const tVal = Math.max(0, (j - 1) / 42);
          if (i === 0) {
            const f = 1 - tVal;
            center = passCombine(passCombine(a, f * f * f, b, 3 * f * f * tVal), 1, passCombine(c, 3 * f * tVal * tVal, end, tVal * tVal * tVal), 1);
            const d = passCombine(passCombine(a, -f * f, b, f * f - 2 * f * tVal), 1, passCombine(c, 2 * f * tVal - tVal * tVal, end, tVal * tVal), 1);
            tangent = passNorm(d);
            const horizontal = passNorm([tangent[1], -tangent[0], 0]);
            const slope = twist * tVal + 0.14 * Math.sin(PASS_PI * tVal) * p.flex / 22;
            axis = passCombine(horizontal, Math.cos(slope), passCross(horizontal, tangent), -Math.sin(slope));
            normal = passCross(axis, tangent);
            width = 22 - passClamp((O[1] - PASS_REST) * 0.052, -0.6, 1.3) * Math.sin(PASS_PI * tVal);
          }
          const x = s * 2 - 1;
          const point = passShift(passShift(j ? center : passShift(center, tangent, -37), axis, x * width), normal, 1 - x * x);
          const light = 1.02 + 0.12 * Math.cos(3.6 * tVal + twist * 3) + 0.12 * Math.sin(4.2 * s - tVal - twist * 3)
            - 0.33 * Math.abs(normal[0] - 0.12 * x) - 0.35 * Math.abs(normal[1]);
          const vTex = passClamp((96 - (1 - tVal) * (length * 0.9 + 11.5)) / 96, 0, 1);
          return vertex(point, s * ((cloth?.w ?? 1) - 1), vTex * ((cloth?.h ?? 1) - 1), passClamp(light, 0.55, 1.24));
        }, 2);
        clampBody(O, axis, tangent, normal, twist);
      };

      const renderHardware = p => {
        if (!metalContext || !layer || !rgba || !depth) return;
        depth.fill(0);
        rgba.fill(0);
        occlude(p);
        ribbon(p);
        link(passShift(p.o, p.v, 17.5), passCombine(p.u, 0.6, p.n, 0.8), p.v, 17.5, 2.9, true);
        metalContext.putImageData(layer, 0, 0);
      };

      const renderEdgeWall = p => {
        if (!rimContext) return;
        const project = (path, d) => path.map(([x, y]) => passScreen(passHere(p, x, y, d)));
        const polygon = points => {
          rimContext.beginPath();
          for (const point of points) rimContext.lineTo(point[0], point[1]);
          rimContext.closePath();
        };
        rimContext.clearRect(-rimW / 2, 0, rimW, rimH);
        const near = p.front ? PASS_EDGE : -PASS_EDGE;
        const gradient = rimContext.createLinearGradient(p.o[0] - 60, p.o[1], p.o[0] + 70, p.o[1] + 420);
        const dims = p.dark
          ? ['#738baa', '#253955', '#8fadc7', '#3b5276', '#708aaa', '#52627a', '#1b3049']
          : ['#8d9cb5', '#e7f3ff', '#8ca4c7', '#e4f6ff', '#9fb3d1', '#d7e9fc', '#849dc0'];
        dims.forEach((color, idx) => gradient.addColorStop(idx / (dims.length - 1), color));
        const outer = project(PASS_BORDER_POINTS, -near);
        const inner = project(PASS_BORDER_POINTS, near);
        polygon(passHull(outer.concat(inner)));
        rimContext.fillStyle = gradient;
        rimContext.fill();
        rimContext.lineWidth = 0.8;
        rimContext.strokeStyle = p.dark ? '#0d162b' : '#8191a75e';
        rimContext.stroke();
        polygon(inner);
        rimContext.strokeStyle = p.dark ? '#c0e8ff88' : '#ffffffad';
        rimContext.stroke();
        polygon(project(PASS_SLOT_POINTS, near));
        rimContext.fillStyle = p.dark ? '#0f192a' : '#899bb7';
        rimContext.fill();
        rimContext.save();
        for (const z of [-PASS_EDGE, PASS_EDGE]) {
          polygon(project(PASS_SLOT_POINTS, z));
          rimContext.clip();
        }
        rimContext.clearRect(-rimW / 2, 0, rimW, rimH);
        rimContext.restore();
      };

      const makePose = (o, b, a, y, flex = 0, twist = 0, fold = 0) => {
        const [u, v, n] = passBasis(b, a, y);
        const isFront = n[2] * (PASS_D - o[2]) - n[0] * o[0] + n[1] * (PASS_CY - o[1]) > 0;
        return { o, u, v, n, b, a, y, front: isFront, flex, twist, fold };
      };

      const draw = p => {
        p.dark = themeDark;
        const [x, y, z] = p.o;
        const side = p.front ? 1 : -1;
        card.style.transform = `translate3d(${x}px,${y + PASS_PIN}px,${z}px) rotateZ(${-p.b}rad) rotateX(${p.a}rad) rotateY(${p.y}rad)`;
        cast.style.transform = `translateY(284px) perspective(1160px) translateY(-270px) translate3d(${x}px,${y}px,${z}px) rotateZ(${-p.b}rad) rotateX(${p.a}rad) rotateY(${p.y}rad) translate(-150px,13px)`;
        cast.style.opacity = String(1 - 0.39 * Math.abs(p.u[2]));
        const offset = p.n[0] * side + p.a * 0.45 + x / 350;
        card.style.setProperty('--tpcowork-pass-foil-hue', `${offset * 185}deg`);
        card.style.setProperty('--tpcowork-pass-light-x', `${offset * 82}px`);
        card.style.setProperty('--tpcowork-pass-holo', `${16 + offset * 275}deg`);
        card.style.setProperty('--tpcowork-pass-fluke', String((p.dark ? 0.68 : 0.91) + 0.21 * Math.abs(p.u[2])));
        card.style.setProperty('--tpcowork-pass-lines', p.dark ? '0.47' : '1');
        card.style.setProperty('--tpcowork-pass-light', String((p.dark ? 0.21 : 0.77) + 0.26 * Math.abs(p.u[2])));
        card.style.setProperty('--tpcowork-pass-shade1', String(passClamp(-offset * 0.19, 0, 0.23)));
        card.style.setProperty('--tpcowork-pass-shade2', String(passClamp(offset * 0.19, 0, 0.23)));
        grip.style.height = `${Math.hypot(x, y)}px`;
        grip.style.transform = `translateX(-32px) rotate(${-Math.atan2(x, y)}rad)`;
        renderEdgeWall(p);
        renderHardware(p);
      };

      const isVisibleSurface = () => {
        if (disposed || doc.hidden) return false;
        if (root.closest('[hidden], [inert]')) return false;
        return stage.clientWidth > 0;
      };

      const layout = () => {
        const stageWidth = stage.clientWidth;
        if (stageWidth <= 0) return false;
        const guideHeight = root.clientHeight;
        const actionsHeight = actionsRef.current ? actionsRef.current.offsetHeight : 108;
        const reservedBottom = actionsHeight + 44;
        const widthScale = passClamp((stageWidth - 36) / PASS_W, 0.35, 1);
        const heightScale = guideHeight > 0 ? passClamp((guideHeight - reservedBottom) / 552, 0.56, 1) : 1;
        scale = Math.min(widthScale, heightScale);
        if (scale === 1 && stageWidth % 2 === 1) space.style.marginLeft = '-.5px';
        else space.style.marginLeft = '';
        half = (stageWidth / scale) / 2;
        stage.style.height = `${Math.ceil(552 * scale)}px`;
        space.style.transform = `scale(${scale})`;
        return true;
      };

      const still = () => ({ swing: 0, roll: 0, lift: 0, pitch: 0, yaw: 0, bend: 0 });
      let joint = still();
      let velocity = still();
      let goal = 0;
      let hand = null;
      let frame = 0;
      let last = 0;

      const calm = () => {
        goal = sideReverse ? PASS_PI : 0;
        joint = still();
        joint.yaw = goal;
        velocity = still();
      };

      const rig = () => {
        const j = joint;
        const s = passClamp(j.swing, -0.73, 0.73);
        const r = passClamp(j.roll, -0.39, 0.39);
        const l = passClamp(j.lift, -42, 19);
        const pitch = passClamp(j.pitch, -0.34, 0.28);
        const flex = passClamp(j.bend, -26, 26);
        const twist = passClamp(Math.sin(j.yaw) * 0.45 - s * 0.19 + velocity.yaw * 0.009, -0.58, 0.58);
        const reach = PASS_REST + 6 + l;
        const test = factor => {
          const angle = s * factor;
          const o = [reach * Math.sin(angle), reach * Math.cos(angle) - 6, -PASS_EDGE + Math.abs(s) * 5 - Math.abs(l) * 0.29];
          const p = makePose(o, r * factor, pitch, j.yaw, flex, twist, Math.max(0, -l * 0.65) + Math.sin(j.yaw) * 6);
          let largest = 0;
          let bottom = 0;
          for (const x of [-149, 149]) {
            for (const y of [PASS_PIN, PASS_H + PASS_PIN]) {
              for (const z of [-PASS_EDGE, PASS_EDGE]) {
                const xy = passScreen(passHere(p, x, y, z));
                largest = Math.max(largest, Math.abs(xy[0]));
                bottom = Math.max(bottom, xy[1]);
              }
            }
          }
          p.o[1] -= Math.max(0, bottom - 570);
          p.fits = largest <= Math.min(half - 6, 440);
          return p;
        };
        let p = test(1);
        if (!p.fits) {
          let low = 0;
          let high = 1;
          for (let i = 0; i < 8; i++) {
            const mid = (low + high) / 2;
            if (test(mid).fits) low = mid;
            else high = mid;
          }
          p = test(low);
        }
        return p;
      };

      const paint = () => {
        if (disposed) return;
        draw(rig());
      };

      const advance = dt => {
        const j = joint;
        const v = velocity;
        const step = (key, force) => {
          v[key] += force * dt;
          j[key] += v[key] * dt;
        };
        step('swing', -65 * Math.sin(j.swing) - 6.45 * v.swing);
        step('roll', -119 * Math.sin(j.roll - 0.33 * j.swing) - 8.6 * v.roll - 0.87 * v.swing);
        step('pitch', -115 * j.pitch - 9 * v.pitch);
        step('lift', -181 * j.lift - 12.9 * v.lift);
        step('yaw', 154 * (goal - j.yaw) - 18.25 * v.yaw);
        step('bend', 200 * (-j.swing * 11 - v.swing * 3 - j.bend) - 14 * v.bend);
      };

      const stop = () => {
        if (frame) {
          win.cancelAnimationFrame?.(frame);
          frame = 0;
        }
        last = 0;
      };

      const settle = () => {
        stop();
        calm();
        paint();
      };

      const stepFrame = now => {
        frame = 0;
        if (disposed) return;
        if (hand) {
          paint();
          return;
        }
        if (reducedQuery.matches || !isVisibleSurface()) {
          settle();
          return;
        }
        let elapsed = Math.min(0.055, Math.max(0, (now - last) / 1000));
        last = now;
        while (elapsed > 0) {
          const dt = Math.min(elapsed, 1 / 180);
          advance(dt);
          elapsed -= dt;
        }
        const j = joint;
        const v = velocity;
        const active = Math.abs(j.yaw - goal) + Math.abs(v.yaw) * 0.075 > 0.0035
          || Math.abs(j.swing) + Math.abs(v.swing) * 0.11 + Math.abs(j.roll) + Math.abs(v.roll) * 0.08 > 0.0018
          || Math.abs(j.lift) + Math.abs(v.lift) * 0.06 + Math.abs(j.bend) * 0.4 + Math.abs(v.bend) * 0.03 > 0.23
          || Math.abs(j.pitch) + Math.abs(v.pitch) * 0.095 > 0.0025;
        if (!active) {
          settle();
          return;
        }
        paint();
        if (typeof win.requestAnimationFrame === 'function') {
          frame = win.requestAnimationFrame(stepFrame);
        }
      };

      const play = () => {
        stop();
        if (reducedQuery.matches || !isVisibleSurface() || typeof win.requestAnimationFrame !== 'function') {
          settle();
          return;
        }
        last = win.performance ? win.performance.now() : Date.now();
        frame = win.requestAnimationFrame(stepFrame);
      };

      const setSide = (next, keyboard = false) => {
        sideReverse = next;
        setReverse(next);
        const tr = latestRef.current.t;
        setStatusAnnouncement(tr(next ? 'guidePrefsTitle' : 'guideFrontLabel'));
        if (keyboard) {
          const target = next ? prefTitleRef.current : frontRef.current;
          if (target) {
            target.inert = false;
            target.toggleAttribute?.('inert', false);
            target.focus?.({ preventScroll: true });
          }
        }
      };

      const arrive = () => {
        arrived = true;
        stop();
        calm();
        if (!reducedQuery.matches && isVisibleSurface() && typeof win.requestAnimationFrame === 'function') {
          Object.assign(joint, { swing: 0.089, roll: 0.013, lift: -35, pitch: -0.108, yaw: -0.26, bend: 7 });
          Object.assign(velocity, { swing: 0.17, lift: 190, yaw: 1.2 });
        }
        paint();
        if (!reducedQuery.matches && isVisibleSurface()) play();
      };

      const turn = (direction, keyboard = false) => {
        if (hand || disposed) return;
        const next = !sideReverse;
        let dir = direction;
        if (Math.abs(joint.yaw - goal) > 0.5 * PASS_PI) {
          dir = Math.sign(joint.yaw - goal) || dir;
        }
        goal += dir * PASS_PI;
        setSide(next, keyboard);
        velocity.yaw = dir * 5.8;
        velocity.swing = dir * 0.36;
        velocity.roll = -dir * 0.21;
        velocity.pitch = -0.46;
        velocity.lift = -8;
        play();
      };

      const onPointerDown = event => {
        if (hand || disposed || !event.isPrimary || event.button !== 0) return;
        if (event.target?.closest?.('.tpcowork-pass-prefs')) {
          if (sideReverse && frame) settle();
          return;
        }
        const tether = event.target === grip;
        const face = event.target?.closest?.('.tpcowork-pass-face');
        if (!face && !tether) return;
        const rect = (face || grip).getBoundingClientRect();
        const u = passClamp((event.clientX - rect.left) / Math.max(1, rect.width) * 2 - 1, -1, 1);
        const v = passClamp((event.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
        hand = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          tether,
          u,
          v,
          origin: { ...joint },
          at: event.timeStamp,
          last: event.timeStamp,
          edgeDrag: false,
          moved: false,
        };
        stop();
        if (typeof stage.setPointerCapture === 'function') {
          try { stage.setPointerCapture(event.pointerId); } catch (_error) { /* Synthetic test event */ }
        }
        event.preventDefault();
      };

      const onPointerMove = event => {
        const g = hand;
        if (!g || g.id !== event.pointerId) return;
        const dx = (event.clientX - g.x) / scale;
        const dy = (event.clientY - g.y) / scale;
        if (!g.moved) {
          if (Math.hypot(dx, dy) < 5.5) return;
          g.moved = true;
          velocity = still();
          root.classList.add('tpcowork-guide-dragging');
        }
        // Pulling an outer edge across the center twists the badge around its spindle.
        const crossed = !g.tether && dx * g.u < 0;
        const edgeWeight = crossed ? passClamp((Math.abs(g.u) - 0.48) / 0.21, 0, 1) : 0;
        const amount = 1 - edgeWeight * 0.67;
        const slide = Math.tanh(dx / (g.tether ? 111 : 125 + g.v * 56)) * amount;
        const q = g.origin;
        const dt = passClamp((event.timeStamp - g.last) / 1000, 0.006, 0.065);
        const lift = (dy > 0 ? 17 : 39) * Math.tanh(dy / (dy > 0 ? 65 : 83));
        const yaw = passMix((g.tether ? 0.24 : 0.82) * Math.tanh(dx / 158), passClamp(dx * PASS_PI / 204, -PASS_PI * 0.99, PASS_PI * 0.99), edgeWeight);
        const desired = {
          swing: q.swing + 0.71 * slide,
          roll: q.roll + (g.tether ? 0.065 : 0.34) * slide,
          lift: q.lift + lift,
          pitch: q.pitch - 0.23 * Math.tanh(dy / 85) - 0.07 * Math.abs(slide),
          yaw: q.yaw + yaw,
          bend: q.bend - 15 * slide + Math.tanh(dx / 35) * Math.max(0, -lift) * 0.18,
        };
        for (const k of PASS_AXES) {
          const rate = passClamp((desired[k] - joint[k]) / dt, -PASS_VELOCITY_LIMITS[k], PASS_VELOCITY_LIMITS[k]);
          velocity[k] = passMix(velocity[k], rate, 0.51);
        }
        g.last = event.timeStamp;
        g.lastX = event.clientX;
        g.lastY = event.clientY;
        g.edgeDrag = edgeWeight > 0.34;
        joint = desired;
        if (!frame) {
          if (typeof win.requestAnimationFrame === 'function') frame = win.requestAnimationFrame(stepFrame);
          else paint();
        }
        event.preventDefault();
      };

      const onPointerRelease = event => {
        if (!hand || hand.id !== event.pointerId) return;
        const g = hand;
        const cancelled = event.type !== 'pointerup';
        if (!cancelled && g.moved && (g.lastX !== event.clientX || g.lastY !== event.clientY)) {
          onPointerMove(event);
        }
        hand = null;
        root.classList.remove('tpcowork-guide-dragging');
        if (typeof stage.hasPointerCapture === 'function' && stage.hasPointerCapture(event.pointerId)) {
          try { stage.releasePointerCapture(event.pointerId); } catch (_error) { /* Already released */ }
        }
        if (!g.moved) {
          if (!cancelled && !g.tether && event.timeStamp - g.at < 570) {
            turn(g.u < 0 ? -1 : 1, false);
          } else {
            play();
          }
          return;
        }
        const strength = cancelled ? 0 : passClamp(1 - (event.timeStamp - g.last - 20) / 90, 0, 1);
        for (const k of PASS_AXES) velocity[k] *= strength;
        const rotation = joint.yaw - goal + velocity.yaw * 0.041;
        if (!cancelled && g.edgeDrag && Math.abs(rotation) > PASS_PI * 0.485) {
          goal += Math.sign(rotation) * PASS_PI;
          setSide(!sideReverse, false);
        }
        play();
      };

      const onWindowBlur = () => {
        if (hand) {
          onPointerRelease({
            pointerId: hand.id,
            type: 'blur',
            timeStamp: win.performance ? win.performance.now() : Date.now(),
          });
        }
      };

      const onVisibilityChange = () => {
        if (doc.hidden) {
          onWindowBlur();
          stop();
        } else if (!disposed && isVisibleSurface()) {
          if (!arrived) {
            if (layout()) arrive();
          } else {
            paint();
          }
        }
      };

      const onResize = () => {
        if (disposed) return;
        if (!layout()) return;
        if (!arrived && isVisibleSurface()) {
          arrive();
        } else {
          paint();
        }
      };

      const onReducedChange = () => {
        if (reducedQuery.matches && !hand) settle();
      };

      const onKeyDown = event => {
        if (hand || disposed || root.closest('[inert], [hidden]')) return;
        if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
          // Keep Tab cycling inside the modal dialog without breaking native radio-group arrow navigation
          // or Windows desktop caption menu accessibility.
          const htmlRoot = doc.documentElement;
          const allowCaption = htmlRoot.hasAttribute('data-windows-titlebar') && !htmlRoot.hasAttribute('data-fullscreen');
          if (!allowCaption) {
            const focusables = [...root.querySelectorAll('button:not([disabled]), input[type="radio"]:not([disabled])')]
              .filter(el => !el.closest('[inert], [aria-hidden="true"]') && el.tabIndex >= 0);
            const radioGroups = new Set();
            const tabStops = focusables.filter(el => {
              if (el.tagName !== 'INPUT' || el.type !== 'radio') return true;
              if (radioGroups.has(el.name)) return false;
              radioGroups.add(el.name);
              const checked = focusables.find(candidate => candidate.tagName === 'INPUT' && candidate.name === el.name && candidate.checked);
              return !checked || checked === el;
            });
            if (tabStops.length > 0) {
              const first = tabStops[0];
              const lastStop = tabStops[tabStops.length - 1];
              const active = doc.activeElement;
              if (event.shiftKey && (active === first || !root.contains(active))) {
                event.preventDefault();
                lastStop.focus();
                return;
              }
              if (!event.shiftKey && (active === lastStop || !root.contains(active))) {
                event.preventDefault();
                first.focus();
                return;
              }
            }
          }
        }
        if (!sideReverse) return;
        if (event.key === 'Escape' || (event.target === prefTitleRef.current && (event.key === 'Enter' || event.key === ' '))) {
          event.preventDefault();
          turn(-1, true);
        }
      };

      stage.addEventListener('pointerdown', onPointerDown);
      stage.addEventListener('pointermove', onPointerMove);
      stage.addEventListener('pointerup', onPointerRelease);
      stage.addEventListener('pointercancel', onPointerRelease);
      stage.addEventListener('lostpointercapture', onPointerRelease);
      root.addEventListener('keydown', onKeyDown);
      win.addEventListener('blur', onWindowBlur);
      doc.addEventListener('visibilitychange', onVisibilityChange);
      reducedQuery.addEventListener?.('change', onReducedChange);
      darkSchemeQuery.addEventListener?.('change', onResize);

      let resizeObserver = null;
      if (typeof win.ResizeObserver === 'function') {
        resizeObserver = new win.ResizeObserver(onResize);
        resizeObserver.observe(stage);
        resizeObserver.observe(root);
      } else {
        win.addEventListener('resize', onResize);
      }

      controllerRef.current = {
        turn: (dir, keyboard) => turn(dir, keyboard),
        settle: () => {
          if (!hand) settle();
        },
        syncTheme: nextDark => {
          themeDark = nextDark;
          layout();
          paint();
        },
        syncLayout: () => {
          if (layout()) paint();
        },
      };

      if (layout()) {
        arrive();
      } else {
        paint();
      }

      return () => {
        disposed = true;
        stop();
        hand = null;
        controllerRef.current = null;
        root.classList.remove('tpcowork-guide-dragging');
        stage.removeEventListener('pointerdown', onPointerDown);
        stage.removeEventListener('pointermove', onPointerMove);
        stage.removeEventListener('pointerup', onPointerRelease);
        stage.removeEventListener('pointercancel', onPointerRelease);
        stage.removeEventListener('lostpointercapture', onPointerRelease);
        root.removeEventListener('keydown', onKeyDown);
        win.removeEventListener('blur', onWindowBlur);
        doc.removeEventListener('visibilitychange', onVisibilityChange);
        reducedQuery.removeEventListener?.('change', onReducedChange);
        darkSchemeQuery.removeEventListener?.('change', onResize);
        if (resizeObserver) resizeObserver.disconnect();
        else win.removeEventListener('resize', onResize);
      };
    }, [open]);

    // Redraw edge wall, optical sheen, and scale smoothly when theme or font size changes.
    useEffect(() => {
      if (!open) return;
      controllerRef.current?.syncTheme(isDark);
    }, [open, isDark, appearance?.fontSizes?.text, language?.active]);

    if (!open) return null;

    const selectedLanguage = followSystem ? 'system' : language.active;
    const activeTheme = appearance.preference ?? 'system';
    const activeFontSize = appearance.fontSizes?.text ?? 14;
    const localeRows = Array.isArray(language.locales) ? language.locales : [];
    const languageOptions = [
      ...localeRows.map(row => ({ id: row.id, label: row.label, lang: row.id })),
      { id: 'system', label: t('guideSystem'), lang: undefined },
    ];
    const languageColumns = languageOptions.length <= 3 ? languageOptions.length : 2;

    const handlePreferenceChange = action => {
      action();
      controllerRef.current?.settle();
    };

    const handleBackFocusIn = event => {
      if (reverse && event.target?.tagName === 'INPUT') {
        controllerRef.current?.settle();
      }
    };

    return h('div', {
      ref: rootRef,
      className: 'tpcowork-guide',
      role: 'dialog',
      'aria-modal': true,
      'aria-label': t('guideTitle'),
      lang: language.active,
      'data-testid': 'first-run-guide',
      'data-guide-side': reverse ? 'back' : 'front',
      'data-theme-resolved': isDark ? 'dark' : 'light',
    },
    h('svg', {
      xmlns: 'http://www.w3.org/2000/svg',
      className: 'tpcowork-guide-sr',
      focusable: 'false',
      'aria-hidden': true,
    },
    h('defs', null,
      h('clipPath', { id: 'tpcowork-pass-cut' },
        h('path', {
          clipRule: 'evenodd',
          d: 'M21 0H279A21 21 0 0 1 300 21V401A21 21 0 0 1 279 422H21A21 21 0 0 1 0 401V21A21 21 0 0 1 21 0ZM125 16H175A6 6 0 0 1 175 28H125A6 6 0 0 1 125 16Z',
        })),
      h('g', { id: 'tpcowork-pass-tp', fill: 'none', strokeWidth: 4.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M16 19 21 28H30L35 20 30 12 19 12M24 21 19 12 10 12 5 20 10 28H20.8' })),
      h('symbol', { id: 'tpcowork-pass-right', viewBox: '0 0 24 24' },
        h('path', { d: 'M3 12h17m-7-7 7 7-7 7', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      h('g', { id: 'tpcowork-pass-rotate', fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 1.65 },
        h('path', { d: 'M8.5 8V4.6q0-1.5 1.5-1.5h4q1.5 0 1.5 1.5V8m0 7v4.4q0 1.5-1.5 1.5h-4q-1.5 0-1.5-1.5v-2.2M5.2 9C-2 11 2 15 11 15m7.7-6c4.6 1.4 4.4 4.4-1 5.6M8.8 12.5 11.4 15l-2.6 2.5' })),
      h('g', { id: 'tpcowork-pass-globe', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7 },
        h('circle', { cx: 12, cy: 12, r: 9.5 }),
        h('ellipse', { cx: 12, cy: 12, rx: 4.2, ry: 9.5 }),
        h('path', { d: 'M2.5 12h19' })),
      h('g', { id: 'tpcowork-pass-theme' },
        h('circle', { cx: 12, cy: 12, r: 9.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8 }),
        h('path', { d: 'M12 2.5a9.5 9.5 0 0 1 0 19Z', fill: 'currentColor' })),
      h('path', {
        id: 'tpcowork-pass-type',
        d: 'M3 7V4h12v3M9 4v16m-3 0h6m3-8v-2h7v2m-3.5-2v10m-1.8 0h3.6',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      h('linearGradient', { id: 'tpcowork-pass-logo-g', x1: 0, y1: 0, x2: 0.85, y2: 1 },
        h('stop', { stopColor: '#86f6fd' }),
        h('stop', { offset: '0.32', stopColor: '#45cafe' }),
        h('stop', { offset: '0.75', stopColor: '#6963f9' }),
        h('stop', { offset: '1', stopColor: '#ad96ff' })),
      h('linearGradient', { id: 'tpcowork-pass-logo-r', x1: 1, y1: 1, x2: 0.15, y2: 0.2 },
        h('stop', { stopColor: '#81effd' }),
        h('stop', { offset: '0.42', stopColor: '#39c1f9' }),
        h('stop', { offset: '1', stopColor: '#5643fa' })),
      h('g', { id: 'tpcowork-pass-brand' },
        h('rect', { width: 40, height: 40, rx: 10, fill: '#08132f' }),
        h('g', { strokeWidth: 4.7, fill: 'none', strokeLinejoin: 'round', strokeLinecap: 'round' },
          h('path', { d: 'M16 19 21 28H30L35 20 30 12 19 12', stroke: 'url(#tpcowork-pass-logo-r)' }),
          h('path', { d: 'M24 21 19 12 10 12 5 20 10 28H20.8', stroke: 'url(#tpcowork-pass-logo-g)' }),
          h('path', { d: 'M16 19 21 28H30', stroke: '#7adcf9' }))))),
    h('div', { className: 'tpcowork-pass-backdrop', 'data-testid': 'guide-backdrop', 'aria-hidden': true },
      h('svg', { className: 'tpcowork-pass-orbit', viewBox: '0 0 800 800', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 400, cy: 400, r: 292, className: 'tpcowork-pass-orbit-ring' }),
        h('circle', { cx: 400, cy: 400, r: 344, className: 'tpcowork-pass-orbit-dashed' }),
        h('path', { d: 'M400 32v40M400 728v40M32 400h40M728 400h40', className: 'tpcowork-pass-orbit-tick' })),
      h('p', { className: 'tpcowork-pass-watermark', 'data-testid': 'guide-watermark' }, 'TP Cowork'),
      h('div', { className: 'tpcowork-pass-floor' }),
      h('div', { className: 'tpcowork-pass-editorial' },
        h('p', { className: 'tpcowork-pass-editorial-eyebrow' }, t('guideBackdropEyebrow')),
        h('p', { className: 'tpcowork-pass-editorial-title' }, t('guideBackdropLine1'), h('br', null), t('guideBackdropLine2')),
        h('p', { className: 'tpcowork-pass-editorial-caption' }, t('guideBackdropCaption')),
        h('span', { className: 'tpcowork-pass-editorial-stamp' }, t('guideBackdropStamp'))),
      h('div', { className: 'tpcowork-pass-status-note' },
        h('span', { className: 'tpcowork-pass-status-dot' }),
        h('span', null, t('guideBackdropReady')),
        h('span', { className: 'tpcowork-pass-status-serial' }, t('guideBackdropSerial')))),
    h('div', { className: 'tpcowork-guide-drag', 'aria-hidden': true }),
    h('header', { className: 'tpcowork-pass-header' },
      h('button', {
        type: 'button',
        className: 'tpcowork-pass-soft tpcowork-pass-skip',
        'data-testid': 'guide-skip',
        onClick: () => finish('skipped'),
      },
      h('span', null, t('guideSkip')),
      h('svg', { width: 16, height: 16, 'aria-hidden': true },
        h('use', { href: '#tpcowork-pass-right' })))),
    h('div', { className: 'tpcowork-pass-intro' },
      h('div', { ref: stageRef, className: 'tpcowork-pass-stage', 'data-testid': 'guide-stage' },
        h('div', { ref: spaceRef, className: 'tpcowork-pass-space' },
          h('div', { ref: castRef, className: 'tpcowork-pass-cast', 'aria-hidden': true }),
          h('canvas', { ref: rimRef, className: 'tpcowork-pass-rim', 'data-testid': 'guide-rim', 'aria-hidden': true }),
          h('div', { className: 'tpcowork-pass-scene' },
            h('div', { ref: cardRef, className: 'tpcowork-pass-card', 'data-testid': 'guide-card' },
              h('button', {
                ref: frontRef,
                type: 'button',
                className: 'tpcowork-pass-face tpcowork-pass-front',
                'data-testid': 'guide-card-front',
                'aria-label': t('guideFrontLabel'),
                'aria-hidden': reverse ? 'true' : undefined,
                tabIndex: reverse ? -1 : 0,
                onClick: event => {
                  if (event.detail === 0) controllerRef.current?.turn(1, true);
                },
              },
              h('svg', { 'aria-hidden': true, className: 'tpcowork-pass-stationery', viewBox: '0 0 324 456', fill: 'none' },
                h('defs', null,
                  h('linearGradient', { id: 'tpcowork-pass-satin', x1: 0, y1: 0.6, x2: 0.91, y2: 0.2 },
                    h('stop', { stopColor: '#fcffff', stopOpacity: '0.46' }),
                    h('stop', { offset: '0.4', stopColor: '#fcffff', stopOpacity: '0.23' }),
                    h('stop', { offset: '0.78', stopColor: '#fcffff', stopOpacity: '0.47' }),
                    h('stop', { offset: '1', stopColor: '#fcffff', stopOpacity: '0.28' })),
                  h('linearGradient', { id: 'tpcowork-pass-crest', x1: 0.23, y1: 0.75, x2: 0.37, y2: 0.42 },
                    h('stop', { stopColor: '#fff', stopOpacity: '0' }),
                    h('stop', { offset: '0.9', stopColor: '#fff', stopOpacity: '0.36' }),
                    h('stop', { offset: '1', stopColor: '#fff', stopOpacity: '0' })),
                  h('path', { id: 'tpcowork-pass-glint', d: 'M0-10Q.6-.7 9 0Q.6.7 0 10Q-.6.7-9 0Q-.6-.7 0-10Z' })),
                h('g', { opacity: '0.75' },
                  h('path', { d: 'M-12 244Q78 343 252 312Q56 350-12 271Z', fill: 'url(#tpcowork-pass-crest)', opacity: '0.55' }),
                  h('circle', { cx: 160, cy: 181, r: 121, stroke: '#7598ca', strokeOpacity: '0.4', strokeWidth: '0.65' }),
                  h('circle', { cx: 160, cy: 181, r: 120.3, stroke: '#fff', strokeOpacity: '0.72', strokeWidth: '0.54' }),
                  h('circle', { cx: 160, cy: 181, r: 110, stroke: '#7296cc', strokeOpacity: '0.62', strokeDasharray: '.5 2.5', strokeLinecap: 'round', strokeWidth: '0.68' })),
                h('g', { stroke: '#7697c7', strokeWidth: '0.67', strokeOpacity: '0.35' },
                  h('path', { id: 'tpcowork-pass-ticks', d: 'M16 70L32 54M29 63l9-9M35 63l9-9M280 280l9-9m-3 9 9-9m-3 9 9-9' }),
                  h('use', { href: '#tpcowork-pass-ticks', stroke: '#fff', strokeOpacity: '0.64', transform: 'translate(.67 .25)' })),
                h('g', { fill: '#fff' },
                  h('use', { href: '#tpcowork-pass-glint', transform: 'translate(34 103)' }),
                  h('use', { href: '#tpcowork-pass-glint', transform: 'translate(19 125) scale(.55)', opacity: '0.86' })),
                h('g', { stroke: '#719ce0', strokeOpacity: '0.22', strokeWidth: '0.53' },
                  PASS_UPPER_WAVES.map(d => h('path', { key: d, d }))),
                h('g', { className: 'tpcowork-pass-waterlines', stroke: 'url(#tpcowork-pass-satin)', strokeWidth: '0.64' },
                  PASS_LOWER_WAVES_A.map(d => h('path', { key: d, d }))),
                h('g', { className: 'tpcowork-pass-waterlines', stroke: 'url(#tpcowork-pass-satin)', strokeWidth: '0.82' },
                  PASS_LOWER_WAVES_B.map(d => h('path', { key: d, d })))),
              h('span', { className: 'tpcowork-pass-prism', 'aria-hidden': true }),
              h('span', { className: 'tpcowork-pass-eye', 'aria-hidden': true }),
              h('span', { className: 'tpcowork-pass-wordmark', 'aria-hidden': true }, 'TP Cowork'),
              h('span', { className: 'tpcowork-pass-edition', 'aria-hidden': true }, 'CREW PASS', h('i', null)),
              h('span', { className: 'tpcowork-pass-rail', 'aria-hidden': true }, t('guidePassRail')),
              h('span', { className: 'tpcowork-pass-field' },
                partnerPortrait
                  ? h('img', {
                      className: 'tpcowork-pass-portrait',
                      'data-testid': 'guide-portrait',
                      src: partnerPortrait,
                      alt: '',
                      width: 1254,
                      height: 1254,
                      draggable: false,
                    })
                  : null),
              h('span', { className: 'tpcowork-pass-name' },
                h('b', null, 'TP Cowork'),
                h('span', null, t('guidePassRole'))),
              h('span', { className: 'tpcowork-pass-seal', 'aria-hidden': true },
                h('svg', { viewBox: '0 0 40 40', 'aria-hidden': true },
                  h('use', { href: '#tpcowork-pass-tp', stroke: '#5069a2cb' }))),
              h('span', { className: 'tpcowork-pass-message' },
                h('span', null, t('guidePassHello')),
                h('span', null, t('guidePassOpen'))),
              h('svg', { className: 'tpcowork-pass-fluke', viewBox: '0 0 52 43', 'aria-hidden': true, fill: 'none' },
                h('defs', null,
                  h('linearGradient', { id: 'tpcowork-pass-foil', x1: 0.01, y1: 0, x2: 0.94, y2: 0.42 },
                    h('stop', { stopColor: '#fffdee' }),
                    h('stop', { offset: '0.14', stopColor: '#ffd5f3' }),
                    h('stop', { offset: '0.32', stopColor: '#cceaff' }),
                    h('stop', { offset: '0.56', stopColor: '#b4f8ff' }),
                    h('stop', { offset: '0.78', stopColor: '#b6ccff' }),
                    h('stop', { offset: '1', stopColor: '#f5d9ff' })),
                  h('linearGradient', { id: 'tpcowork-pass-foiledge', x1: 0, y1: 0.1, x2: 0.95, y2: 0.32 },
                    h('stop', { stopColor: '#fffde8' }),
                    h('stop', { offset: '0.28', stopColor: '#fff3ff' }),
                    h('stop', { offset: '0.59', stopColor: '#d6fcff' }),
                    h('stop', { offset: '1', stopColor: '#fff' }))),
                h('path', {
                  d: 'M2 4C9 10 19 5 25.7 14C31 6 41 10 49 2C48 13 43 18 35 21C28 24 29 32 14 40C22 31 21 25 15 22C8 19 3 15 2 4Z',
                  fill: 'url(#tpcowork-pass-foil)',
                  stroke: 'url(#tpcowork-pass-foiledge)',
                  strokeLinejoin: 'round',
                  strokeWidth: '0.58',
                }),
                h('path', { d: 'M3 5Q17 12 25.6 14.4Q19 7 3 5M49 2Q44 16 31 22Q46 18 49 2', fill: 'white', opacity: '0.26' })),
              h('span', { className: 'tpcowork-pass-credentials', 'aria-hidden': true },
                h('svg', { className: 'tpcowork-pass-barcode', viewBox: '0 0 73 18', preserveAspectRatio: 'none', fill: 'currentColor' },
                  h('path', { d: 'M0 0h1v18H0zM3 0h1v18H3zM5 0h2v18H5zM9 0h1v18H9zM13 0h3v18h-3zM17 0h1v18h-1zM20 0h1v18h-1zM23 0h2v18h-2zM27 0h1v18h-1zM31 0h2v18h-2zM35 0h1v18h-1zM38 0h3v18h-3zM43 0h1v18h-1zM46 0h2v18h-2zM50 0h1v18h-1zM53 0h3v18h-3zM59 0h1v18h-1zM62 0h1v18h-1zM65 0h2v18h-2zM69 0h1v18h-1zM71 0h2v18h-2z' })),
                h('span', { className: 'tpcowork-pass-serial' }, 'CREW PASS ', h('i', null, '·'), ' TP—001')),
              h('span', { className: 'tpcowork-pass-ink-shade', 'aria-hidden': true })),
              h('section', {
                ref: backRef,
                className: 'tpcowork-pass-face tpcowork-pass-back',
                'data-testid': 'guide-card-back',
                'aria-labelledby': 'tpcowork-pass-pref-title',
                'aria-hidden': !reverse ? 'true' : undefined,
                onFocus: handleBackFocusIn,
              },
              h('span', { className: 'tpcowork-pass-eye', 'aria-hidden': true }),
              h('div', { className: 'tpcowork-pass-back-head' },
                h('h2', { ref: prefTitleRef, id: 'tpcowork-pass-pref-title', tabIndex: -1 }, t('guidePrefsTitle')),
                h('svg', { viewBox: '0 0 40 40', 'aria-hidden': true },
                  h('use', { href: '#tpcowork-pass-brand' }))),
              h('div', {
                className: 'tpcowork-pass-prefs',
                'data-compact': languageOptions.length > 3 ? 'true' : undefined,
              },
              h('fieldset', null,
                h('legend', null,
                  h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
                    h('use', { href: '#tpcowork-pass-globe' })),
                  h('span', null, t('guidePrefLanguage'))),
                h('div', {
                  className: 'tpcowork-pass-options',
                  style: { gridTemplateColumns: `repeat(${languageColumns}, minmax(0, 1fr))` },
                },
                languageOptions.map(option => h('label', { key: option.id },
                  h('input', {
                    type: 'radio',
                    name: 'tpcowork-guide-language',
                    value: option.id,
                    checked: selectedLanguage === option.id,
                    tabIndex: reverse ? undefined : -1,
                    onChange: () => handlePreferenceChange(() => locale.choose(option.id)),
                  }),
                  h('span', { lang: option.lang }, option.label))))),
              h('fieldset', null,
                h('legend', null,
                  h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
                    h('use', { href: '#tpcowork-pass-theme' })),
                  h('span', null, t('guidePrefTheme'))),
                h('div', { className: 'tpcowork-pass-options' },
                  FIRST_RUN_THEMES.map(mode => h('label', { key: mode },
                    h('input', {
                      type: 'radio',
                      name: 'tpcowork-guide-theme',
                      value: mode,
                      checked: activeTheme === mode,
                      tabIndex: reverse ? undefined : -1,
                      onChange: () => handlePreferenceChange(() => theme.choose(mode)),
                    }),
                    h('span', null, t(`appearanceTheme_${mode}`)))))),
              h('fieldset', null,
                h('legend', null,
                  h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
                    h('use', { href: '#tpcowork-pass-type' })),
                  h('span', null, t('guidePrefFont')),
                  h('span', {
                    className: 'tpcowork-pass-pts',
                    'data-testid': 'guide-font-size-value',
                    'aria-hidden': true,
                  }, `${activeFontSize} px`)),
                h('div', { className: 'tpcowork-pass-options tpcowork-pass-sizes' },
                  FIRST_RUN_FONT_SIZES.map(px => h('label', { key: px },
                    h('input', {
                      type: 'radio',
                      name: 'tpcowork-guide-font',
                      value: String(px),
                      checked: activeFontSize === px,
                      'aria-label': `${t(`guideFont_${px}`)} · ${px} px`,
                      tabIndex: reverse ? undefined : -1,
                      onChange: () => handlePreferenceChange(() => theme.chooseFontSize(px)),
                    }),
                    h('span', { style: { '--tpcowork-pass-sample': `${px}px` } }, t(`guideFont_${px}`))))))),
              h('span', { className: 'tpcowork-pass-ink-shade', 'aria-hidden': true })))),
          h('canvas', { ref: hardwareRef, className: 'tpcowork-pass-hardware', 'data-testid': 'guide-hardware', 'aria-hidden': true }),
          h('div', { ref: gripRef, className: 'tpcowork-pass-grip', 'data-testid': 'guide-grip', 'aria-hidden': true }))),
      h('div', { ref: actionsRef, className: 'tpcowork-pass-actions' },
        h('button', {
          type: 'button',
          className: 'tpcowork-pass-start',
          'data-testid': 'guide-start',
          onClick: () => finish('done'),
        },
        h('span', null, t('guideStartWithTp')),
        h('svg', { width: 18, height: 18, 'aria-hidden': true },
          h('use', { href: '#tpcowork-pass-right' }))),
        h('button', {
          type: 'button',
          className: 'tpcowork-pass-soft tpcowork-pass-flip',
          'data-testid': 'guide-flip',
          onClick: event => controllerRef.current?.turn(reverse ? -1 : 1, event.detail === 0),
        },
        h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
          h('use', { href: '#tpcowork-pass-rotate' })),
        h('span', null, t(reverse ? 'guideFlipToFront' : 'guideFlipHint'))))),
    h('div', { role: 'status', 'aria-live': 'polite', className: 'tpcowork-guide-sr' }, statusAnnouncement));
  };
}
