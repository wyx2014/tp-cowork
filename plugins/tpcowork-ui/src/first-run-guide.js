/** Saved once the 3D Partner Pass guide is finished or skipped (`v2` rolls out once to all new and upgraded installs without reading legacy `v1`). */
export const FIRST_RUN_GUIDE_KEY = 'tpcowork.first-run-guide.v2';
/** Whole-window zoom presets presented on the back of the partner pass (native windowZoom integer levels). */
export const FIRST_RUN_ZOOM_LEVELS = Object.freeze([-1, 0, 1]);
const FIRST_RUN_ZOOM_KEYS = Object.freeze({ '-1': 'zoomPreset_small', 0: 'zoomPreset_standard', 1: 'zoomPreset_large' });
const DEFAULT_GUIDE_ZOOM_SNAPSHOT = Object.freeze({ available: false, level: 0, min: -3, max: 5 });
const DEFAULT_GUIDE_ZOOM = Object.freeze({ subscribe: () => () => {}, get: () => DEFAULT_GUIDE_ZOOM_SNAPSHOT, choose: () => {} });
const guideZoomPercent = level => Math.round((1.1 ** level) * 100);
/** Supported interface theme modes presented on the back of the partner pass. */
export const FIRST_RUN_THEMES = Object.freeze(['light', 'dark', 'system']);

const COMPLETED_GUIDE_STATES = new Set(['done', 'skipped']);

/**
 * Whether a persisted storage value represents a finished or skipped first-run guide.
 * Unrecognized or partial values return `false` so setup cleanly completes once.
 * @param value - Value read from storage.
 */
export function isFirstRunGuideCompleted(value) {
  return typeof value === 'string' && COMPLETED_GUIDE_STATES.has(value);
}

/**
 * Whether the guide is due and the calls that show or end it. Installs without a completed `v2`
 * record (including upgrades from any prior `v1` release) see the Partner Pass once; recording
 * `done` or `skipped` under `v2` suppresses automatic display permanently unless reopened from
 * General settings.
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
// Physics runs internally in Lanyard.jsx's right-handed +y-up unit space (1 card height = 2.25 units),
// then converts cleanly at the render boundary via (x, -y, z) * PASS_UNIT_SCALE.
const PASS_PI = Math.PI;
const PASS_D = 1160;
const PASS_CY = 270;
const PASS_H = 422;
const PASS_W = 300;
const PASS_EDGE = 3.4;
const PASS_PIN = 13;
const PASS_REST = 116;
const PASS_UNIT_SCALE = PASS_H / 2.25;
const PASS_PHYS_W = PASS_W / PASS_UNIT_SCALE;
const PASS_PHYS_H = 2.25;
const PASS_PHYS_T = 0.032;
const PASS_PHYS_HANG_Y = PASS_PHYS_H / 2 - PASS_PIN / PASS_UNIT_SCALE;
const PASS_PHYS_REST_EQ = PASS_REST / PASS_UNIT_SCALE;
const PASS_JOINTS = 4;
const PASS_NODE_WEIGHT = 1 / 0.05;
const PASS_MAX_STEP = 1 / 960;
const PASS_SOLVER_ITERS = 2;
const PASS_SAMPLES = 50;
const PASS_FLIP_SPIN = 8.6;
const PASS_CLAMP_REACH = 35;
const PASS_CLAMP_TUCK = 11;
// Tuned against Lanyard.jsx's tension-only tanh+spring+one-sided-damping law so resting gravity
// equilibrium lands exactly at 116px, +95px downward stretch rebounds cleanly to ~46px with slack
// bow, and click flips overshoot gently to ~202° before settling squarely at 180°.
const PASS_PHYSICS = Object.freeze({
  gravity: 28,
  hold: 45,
  stiffness: 64 * PASS_JOINTS,
  spring: 72 * PASS_JOINTS,
  bandDamping: 26,
  linearDrag: 1.75,
  angularDrag: 2.1,
  air: 0.16,
  broadside: 0.5,
  spinAir: 0.035,
  nodeDrag: 2.8,
  nodeAir: 0.25,
  twist: 42,
  twistDamping: 5.2,
  grip: 48,
  gripDamping: 7.5,
  restTotalPx: 91.2,
});
const PASS_REST_SEG = PASS_PHYSICS.restTotalPx / PASS_UNIT_SCALE / PASS_JOINTS;
const PASS_MAX_PULL_DOWN = 132;
const PASS_DRAG_X_LIMIT = 240;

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
const passPos = (p, x, y, z, u, v, n) => passShift(passShift(passShift(p, u, x), v, y), n, z);
const passHere = (p, x, y, z) => passPos(p.o, x, y, z, p.u, p.v, p.n);

// Mutable 3D vector & quaternion helpers for zero-allocation substeps inside the physics loop.
const pv3 = (x = 0, y = 0, z = 0) => ({ x, y, z });
const pvCopy = (o, a) => { o.x = a.x; o.y = a.y; o.z = a.z; return o; };
const pvAddS = (o, a, s) => { o.x += a.x * s; o.y += a.y * s; o.z += a.z * s; return o; };
const pvSub = (o, a, b) => { o.x = a.x - b.x; o.y = a.y - b.y; o.z = a.z - b.z; return o; };
const pvCross = (o, a, b) => {
  const x = a.y * b.z - a.z * b.y;
  const y = a.z * b.x - a.x * b.z;
  const z = a.x * b.y - a.y * b.x;
  o.x = x; o.y = y; o.z = z;
  return o;
};
const pvDot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const pvLenSq = a => pvDot(a, a);
const pvLen = a => Math.sqrt(pvLenSq(a));
const pqCopy = (o, q) => { o.x = q.x; o.y = q.y; o.z = q.z; o.w = q.w; return o; };
const pqNorm = q => {
  const l = Math.hypot(q.x, q.y, q.z, q.w) || 1;
  q.x /= l; q.y /= l; q.z /= l; q.w /= l;
  return q;
};
const pqInv = (o, q) => { o.x = -q.x; o.y = -q.y; o.z = -q.z; o.w = q.w; return o; };
const pqMul = (o, a, b) => {
  const ax = a.x, ay = a.y, az = a.z, aw = a.w;
  const bx = b.x, by = b.y, bz = b.z, bw = b.w;
  o.x = ax * bw + aw * bx + ay * bz - az * by;
  o.y = ay * bw + aw * by + az * bx - ax * bz;
  o.z = az * bw + aw * bz + ax * by - ay * bx;
  o.w = aw * bw - ax * bx - ay * by - az * bz;
  return o;
};
const pqAxisAngle = (o, ax, ay, az, angle) => {
  const half = angle * 0.5;
  const s = Math.sin(half);
  o.x = ax * s; o.y = ay * s; o.z = az * s; o.w = Math.cos(half);
  return o;
};
const pqApply = (o, v, q) => {
  const { x, y, z } = v;
  const { x: qx, y: qy, z: qz, w: qw } = q;
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  o.x = ix * qw + iw * -qx + iy * -qz - iz * -qy;
  o.y = iy * qw + iw * -qy + iz * -qx - ix * -qz;
  o.z = iz * qw + iw * -qz + ix * -qy - iy * -qx;
  return o;
};
/** Convert a right-handed +y-up body quaternion to CSS/studio (+y-down) orthonormal columns [u, v, n]. */
function passBasisFromQuat(q) {
  const u = pqApply(pv3(), { x: 1, y: 0, z: 0 }, q);
  const v = pqApply(pv3(), { x: 0, y: -1, z: 0 }, q);
  const n = pqApply(pv3(), { x: 0, y: 0, z: 1 }, q);
  return [
    [u.x, -u.y, u.z],
    [v.x, -v.y, v.z],
    [n.x, -n.y, n.z],
  ];
}

/** Sample a smooth centripetal Catmull-Rom curve through 3D control points. */
function passSampleSpline(controls, count) {
  const n = controls.length;
  if (n < 2) return controls.map(p => [p[0], p[1], p[2]]);
  const out = [];
  const segCount = n - 1;
  const alpha = 0.5;
  const knotDelta = (a, b) => Math.max(1e-3, Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), alpha));
  const lerpPt = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const extStart = [controls[0][0] * 2 - controls[1][0], controls[0][1] * 2 - controls[1][1], controls[0][2] * 2 - controls[1][2]];
  const extEnd = [controls[n - 1][0] * 2 - controls[n - 2][0], controls[n - 1][1] * 2 - controls[n - 2][1], controls[n - 1][2] * 2 - controls[n - 2][2]];
  const get = i => (i < 0 ? extStart : i >= n ? extEnd : controls[i]);
  for (let i = 0; i < count; i++) {
    const f = (i / (count - 1)) * segCount;
    const idx = Math.min(segCount - 1, Math.floor(f));
    const localT = f - idx;
    const p0 = get(idx - 1);
    const p1 = get(idx);
    const p2 = get(idx + 1);
    const p3 = get(idx + 2);
    const t0 = 0;
    const t1 = t0 + knotDelta(p0, p1);
    const t2 = t1 + knotDelta(p1, p2);
    const t3 = t2 + knotDelta(p2, p3);
    const t = t1 + (t2 - t1) * localT;
    const a1 = lerpPt(p0, p1, (t - t0) / (t1 - t0));
    const a2 = lerpPt(p1, p2, (t - t1) / (t2 - t1));
    const a3 = lerpPt(p2, p3, (t - t2) / (t3 - t2));
    const b1 = lerpPt(a1, a2, (t - t0) / (t2 - t0));
    const b2 = lerpPt(a2, a3, (t - t1) / (t3 - t1));
    out.push(lerpPt(b1, b2, (t - t1) / (t2 - t1)));
  }
  return out;
}

/**
 * Pure physics kernel mirroring Lanyard.jsx's elastic tension-only rope chain + rigid card body.
 * Exported for deterministic unit verification in Node/JSDOM without WebGL or DOM dependencies.
 */
export function createPartnerPassSimulation() {
  const vectors = () => Array.from({ length: PASS_JOINTS + 1 }, () => pv3());
  const sim = {
    nodes: vectors(),
    previous: vectors(),
    velocities: vectors(),
    lengths: new Float64Array(PASS_JOINTS),
    impulses: new Float64Array(PASS_JOINTS),
    rest: PASS_REST_SEG,
    anchor: pv3(0, 0, 0),
    body: {
      position: pv3(),
      previous: pv3(),
      velocity: pv3(),
      quaternion: { x: 0, y: 0, z: 0, w: 1 },
      previousQuaternion: { x: 0, y: 0, z: 0, w: 1 },
      angular: pv3(),
      mass: 1,
      inverseInertia: pv3(
        12 / (PASS_PHYS_H * PASS_PHYS_H + PASS_PHYS_T * PASS_PHYS_T),
        12 / (PASS_PHYS_W * PASS_PHYS_W + PASS_PHYS_T * PASS_PHYS_T),
        12 / (PASS_PHYS_W * PASS_PHYS_W + PASS_PHYS_H * PASS_PHYS_H),
      ),
      hang: pv3(0, PASS_PHYS_HANG_Y, 0),
    },
    grab: null,
    turn: 0,
    twist: 0,
    twistRaw: 0,
    calm: 0,
  };
  const scratch = {
    a: pv3(), b: pv3(), c: pv3(), d: pv3(), e: pv3(), f: pv3(), g: pv3(), pin: pv3(),
    q: { x: 0, y: 0, z: 0, w: 1 }, r: { x: 0, y: 0, z: 0, w: 1 },
  };
  const applyInverseInertia = (body, vec, out) => {
    pqInv(scratch.r, body.quaternion);
    pqApply(out, vec, scratch.r);
    out.x *= body.inverseInertia.x;
    out.y *= body.inverseInertia.y;
    out.z *= body.inverseInertia.z;
    return pqApply(out, out, body.quaternion);
  };
  const rotateBody = (q, w) => {
    const { x: qx, y: qy, z: qz, w: qw } = q;
    q.x += 0.5 * (w.x * qw + w.y * qz - w.z * qy);
    q.y += 0.5 * (w.y * qw + w.z * qx - w.x * qz);
    q.z += 0.5 * (w.z * qw + w.x * qy - w.y * qx);
    q.w += 0.5 * (-w.x * qx - w.y * qy - w.z * qz);
    pqNorm(q);
  };
  const bodyWeight = (body, r, normal) => {
    pvCross(scratch.c, r, normal);
    return 1 / body.mass + pvDot(scratch.c, applyInverseInertia(body, scratch.c, scratch.d));
  };
  const pushBody = (body, r, impulse) => {
    pvAddS(body.position, impulse, 1 / body.mass);
    pvCross(scratch.e, r, impulse);
    rotateBody(body.quaternion, applyInverseInertia(body, scratch.e, scratch.f));
  };
  const solveSegment = (i, h) => {
    const { nodes, body } = sim;
    const a = nodes[i];
    const wa = i === 0 ? 0 : PASS_NODE_WEIGHT;
    const last = i === PASS_JOINTS - 1;
    const r = scratch.g;
    let b = nodes[i + 1];
    if (last) {
      pqApply(r, body.hang, body.quaternion);
      b = pvCopy(scratch.b, body.position);
      pvAddS(b, r, 1);
    }
    pvSub(scratch.a, b, a);
    const length = pvLen(scratch.a);
    const stretch = length - sim.rest;
    if (stretch <= 0 || length < 1e-9) return;
    scratch.a.x /= length; scratch.a.y /= length; scratch.a.z /= length;
    const wb = last ? bodyWeight(body, r, scratch.a) : PASS_NODE_WEIGHT;
    const rate = (length - sim.lengths[i]) / h;
    const tension =
      PASS_PHYSICS.hold * Math.tanh((PASS_PHYSICS.stiffness * stretch) / PASS_PHYSICS.hold)
      + PASS_PHYSICS.spring * stretch
      + PASS_PHYSICS.bandDamping * Math.max(0, rate);
    const room = tension * h * h - sim.impulses[i];
    if (room <= 0) return;
    const lambda = Math.min(stretch / (wa + wb), room);
    sim.impulses[i] += lambda;
    if (wa) pvAddS(a, scratch.a, lambda * wa);
    if (last) {
      scratch.a.x *= -lambda; scratch.a.y *= -lambda; scratch.a.z *= -lambda;
      pushBody(body, r, scratch.a);
    } else {
      pvAddS(b, scratch.a, -lambda * wb);
    }
  };
  const solvePin = (body, grab, target) => {
    const r = pqApply(scratch.g, grab.local, body.quaternion);
    pvSub(scratch.a, target, body.position);
    pvAddS(scratch.a, r, -1);
    const distance = pvLen(scratch.a);
    if (distance < 1e-9) return;
    scratch.a.x /= distance; scratch.a.y /= distance; scratch.a.z /= distance;
    const lambda = distance / bodyWeight(body, r, scratch.a);
    scratch.a.x *= lambda; scratch.a.y *= lambda; scratch.a.z *= lambda;
    pushBody(body, r, scratch.a);
  };
  const place = (reverse = false, intro = false) => {
    const { nodes, previous, velocities, body, anchor } = sim;
    nodes[0].x = anchor.x; nodes[0].y = anchor.y; nodes[0].z = anchor.z;
    const turnAngle = reverse ? PASS_PI : 0;
    if (intro) {
      const startY = -24 / PASS_UNIT_SCALE;
      const swayX = 26 / PASS_UNIT_SCALE;
      const bowX = 14 / PASS_UNIT_SCALE;
      for (let i = 1; i <= PASS_JOINTS; i++) {
        const f = i / PASS_JOINTS;
        nodes[i].x = swayX * f + bowX * Math.sin(PASS_PI * f);
        nodes[i].y = startY * f;
        nodes[i].z = 0.03 * Math.sin(PASS_PI * f);
      }
      const qZ = pqAxisAngle({ x: 0, y: 0, z: 0, w: 1 }, 0, 0, 1, 0.06);
      const qY = pqAxisAngle({ x: 0, y: 0, z: 0, w: 1 }, 0, 1, 0, -0.14);
      pqMul(body.quaternion, qZ, qY);
    } else {
      for (let i = 1; i <= PASS_JOINTS; i++) {
        nodes[i].x = 0;
        nodes[i].y = -PASS_PHYS_REST_EQ * (i / PASS_JOINTS);
        nodes[i].z = 0;
      }
      pqAxisAngle(body.quaternion, 0, 1, 0, turnAngle);
    }
    const hangOffset = pqApply(scratch.a, body.hang, body.quaternion);
    pvSub(body.position, nodes[PASS_JOINTS], hangOffset);
    pvCopy(body.previous, body.position);
    pqCopy(body.previousQuaternion, body.quaternion);
    body.velocity.x = body.velocity.y = body.velocity.z = 0;
    body.angular.x = body.angular.y = body.angular.z = 0;
    for (let i = 0; i <= PASS_JOINTS; i++) {
      pvCopy(previous[i], nodes[i]);
      velocities[i].x = velocities[i].y = velocities[i].z = 0;
    }
    for (let i = 0; i < PASS_JOINTS; i++) {
      pvSub(scratch.a, nodes[i + 1], nodes[i]);
      sim.lengths[i] = Math.max(sim.rest, pvLen(scratch.a));
    }
    sim.turn = turnAngle;
    sim.twist = intro ? -0.28 : turnAngle;
    sim.twistRaw = intro ? -0.28 : turnAngle;
    if (sim.twistRaw > PASS_PI) sim.twistRaw -= PASS_PI * 2;
    else if (sim.twistRaw < -PASS_PI) sim.twistRaw += PASS_PI * 2;
    sim.grab = null;
    sim.calm = 0;
  };
  const step = dt => {
    if (!(dt > 0)) return;
    const steps = Math.max(1, Math.ceil(dt / PASS_MAX_STEP - 1e-6));
    const h = dt / steps;
    const { nodes, previous, velocities, body } = sim;
    const nodeDrag = Math.exp(-PASS_PHYSICS.nodeDrag * h);
    const linearDrag = Math.exp(-PASS_PHYSICS.linearDrag * h);
    const angularDrag = Math.exp(-PASS_PHYSICS.angularDrag * h);
    const grab = sim.grab;
    for (let s = 0; s < steps; s++) {
      for (let i = 1; i < PASS_JOINTS; i++) {
        const v = velocities[i];
        v.y -= PASS_PHYSICS.gravity * h;
        pvCopy(previous[i], nodes[i]);
        pvAddS(nodes[i], v, h);
      }
      pvCopy(body.previous, body.position);
      pqCopy(body.previousQuaternion, body.quaternion);
      const q = body.quaternion;
      if (grab) {
        pqInv(scratch.r, q);
        pqMul(scratch.q, grab.rotation, scratch.r);
        if (scratch.q.w < 0) {
          scratch.q.x = -scratch.q.x; scratch.q.y = -scratch.q.y;
          scratch.q.z = -scratch.q.z; scratch.q.w = -scratch.q.w;
        }
        scratch.a.x = scratch.q.x * 2 * PASS_PHYSICS.grip - body.angular.x * PASS_PHYSICS.gripDamping;
        scratch.a.y = scratch.q.y * 2 * PASS_PHYSICS.grip - body.angular.y * PASS_PHYSICS.gripDamping;
        scratch.a.z = scratch.q.z * 2 * PASS_PHYSICS.grip - body.angular.z * PASS_PHYSICS.gripDamping;
        pvAddS(body.angular, applyInverseInertia(body, scratch.a, scratch.b), h);
      }
      // Track cumulative unwrapped twist around the card's vertical spindle axis relative to camera.
      const up = pqApply(scratch.a, { x: 0, y: 1, z: 0 }, q);
      scratch.b.x = -up.x * up.z; scratch.b.y = -up.y * up.z; scratch.b.z = 1 - up.z * up.z;
      if (pvLenSq(scratch.b) > 1e-3) {
        const facing = pqApply(scratch.d, { x: 0, y: 0, z: 1 }, q);
        const raw = Math.atan2(pvDot(pvCross(scratch.e, scratch.b, facing), up), pvDot(scratch.b, facing));
        let turned = raw - sim.twistRaw;
        if (turned > PASS_PI) turned -= PASS_PI * 2;
        else if (turned < -PASS_PI) turned += PASS_PI * 2;
        sim.twist += turned;
        sim.twistRaw = raw;
      }
      if (!grab) {
        const spin = pvDot(body.angular, up);
        pvAddS(body.angular, up, (PASS_PHYSICS.twist * (sim.turn - sim.twist) - PASS_PHYSICS.twistDamping * spin) * h);
      }
      body.velocity.y -= PASS_PHYSICS.gravity * h;
      pvAddS(body.position, body.velocity, h);
      scratch.f.x = body.angular.x * h;
      scratch.f.y = body.angular.y * h;
      scratch.f.z = body.angular.z * h;
      rotateBody(body.quaternion, scratch.f);

      sim.impulses.fill(0);
      if (grab) {
        const t = (s + 1) / steps;
        scratch.pin.x = grab.from.x + (grab.target.x - grab.from.x) * t;
        scratch.pin.y = grab.from.y + (grab.target.y - grab.from.y) * t;
        scratch.pin.z = grab.from.z + (grab.target.z - grab.from.z) * t;
      }
      for (let it = 0; it < PASS_SOLVER_ITERS; it++) {
        for (let i = 0; i < PASS_JOINTS; i++) solveSegment(i, h);
        if (grab) solvePin(body, grab, scratch.pin);
      }
      for (let i = 1; i < PASS_JOINTS; i++) {
        const v = pvSub(velocities[i], nodes[i], previous[i]);
        const speed = pvLen(v) / h;
        const k = (nodeDrag / h) / (1 + PASS_PHYSICS.nodeAir * speed * h);
        v.x *= k; v.y *= k; v.z *= k;
      }
      pvSub(body.velocity, body.position, body.previous);
      body.velocity.x /= h; body.velocity.y /= h; body.velocity.z /= h;
      pqInv(scratch.r, body.previousQuaternion);
      pqMul(scratch.q, body.quaternion, scratch.r);
      const sign = (2 / h) * (scratch.q.w < 0 ? -1 : 1);
      body.angular.x = scratch.q.x * sign;
      body.angular.y = scratch.q.y * sign;
      body.angular.z = scratch.q.z * sign;

      const normal = pqApply(scratch.a, { x: 0, y: 0, z: 1 }, body.quaternion);
      const across = pvDot(body.velocity, normal);
      const alX = body.velocity.x - normal.x * across;
      const alY = body.velocity.y - normal.y * across;
      const alZ = body.velocity.z - normal.z * across;
      const alK = 1 / (1 + PASS_PHYSICS.air * Math.hypot(alX, alY, alZ) * h);
      const acK = 1 / (1 + PASS_PHYSICS.broadside * Math.abs(across) * h);
      body.velocity.x = (alX * alK + normal.x * across * acK) * linearDrag;
      body.velocity.y = (alY * alK + normal.y * across * acK) * linearDrag;
      body.velocity.z = (alZ * alK + normal.z * across * acK) * linearDrag;
      const angK = angularDrag / (1 + PASS_PHYSICS.spinAir * pvLen(body.angular) * h);
      body.angular.x *= angK; body.angular.y *= angK; body.angular.z *= angK;
      if (pvLenSq(body.velocity) > 3600) {
        const k = 60 / pvLen(body.velocity);
        body.velocity.x *= k; body.velocity.y *= k; body.velocity.z *= k;
      }
      if (pvLenSq(body.angular) > 1600) {
        const k = 40 / pvLen(body.angular);
        body.angular.x *= k; body.angular.y *= k; body.angular.z *= k;
      }
      pqApply(nodes[PASS_JOINTS], body.hang, body.quaternion);
      pvAddS(nodes[PASS_JOINTS], body.position, 1);
      for (let i = 0; i < PASS_JOINTS; i++) {
        pvSub(scratch.a, nodes[i + 1], nodes[i]);
        sim.lengths[i] = pvLen(scratch.a);
      }
    }
    if (grab) pvCopy(grab.from, grab.target);
    let energy = pvLenSq(body.velocity) + pvLenSq(body.angular) * 0.3;
    for (let i = 1; i < PASS_JOINTS; i++) energy += pvLenSq(velocities[i]) * 0.05;
    const twistResidual = Math.abs(sim.turn - sim.twist);
    const hangDrift = Math.hypot(nodes[PASS_JOINTS].x, -nodes[PASS_JOINTS].y - PASS_PHYS_REST_EQ);
    sim.calm = (energy < 1.2e-3 && twistResidual < 0.008 && hangDrift < 0.008) ? sim.calm + dt : 0;
  };
  const flip = direction => {
    const body = sim.body;
    const up = pqApply(scratch.a, { x: 0, y: 1, z: 0 }, body.quaternion);
    const dir = direction < 0 ? -1 : 1;
    if (sim.turn === 0) sim.turn = PASS_PI * dir;
    else sim.turn = 0;
    const spinDir = Math.sign(sim.turn - sim.twist) || dir;
    pvAddS(body.angular, up, PASS_FLIP_SPIN * spinDir);
    // Tapping a hanging badge imparts a small upward hop and side recoil so the webbing visibly reacts.
    body.velocity.y += 0.85;
    body.velocity.x += spinDir * 0.42;
    sim.calm = 0;
    return spinDir;
  };
  place(false, false);
  return { sim, place, step, flip };
}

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

/** Generate paired front (printed) and reverse (woven slate-navy) twill lanyard tiles lazily. */
function getPassCloth(doc) {
  if (cachedPassCloth) return cachedPassCloth;
  if (!doc || typeof doc.createElement !== 'function') return null;
  const k = 4;
  const w = 44 * k;
  const h = 96 * k;
  const paintTile = isBack => {
    const tile = doc.createElement('canvas');
    tile.width = w;
    tile.height = h;
    let ctx;
    try {
      ctx = tile.getContext('2d');
    } catch (_error) {
      return null;
    }
    if (!ctx) return null;
    ctx.scale(k, k);
    const dye = ctx.createLinearGradient(0, 0, 44, 0);
    const stops = isBack
      ? [
          [0, '#04091b'], [0.04, '#24365e'], [0.09, '#0f1933'], [0.18, '#17274b'],
          [0.45, '#192d57'], [0.78, '#142344'], [0.91, '#0d1935'], [0.96, '#2b3e68'], [1, '#050b1f'],
        ]
      : [
          [0, '#071031'], [0.036, '#405b97'], [0.078, '#18264c'], [0.15, '#273c72'],
          [0.38, '#23447e'], [0.75, '#1f3566'], [0.92, '#13274f'], [0.96, '#485f97'], [1, '#08132e'],
        ];
    for (const [at, tint] of stops) dye.addColorStop(at, tint);
    ctx.fillStyle = dye;
    ctx.fillRect(0, 0, 44, 96);
    ctx.lineWidth = isBack ? 0.72 : 0.58;
    ctx.strokeStyle = isBack ? '#7c98c47a' : '#9db7e08a';
    ctx.setLineDash([1.25, 1.5]);
    ctx.beginPath();
    ctx.moveTo(4, 0);
    ctx.lineTo(4, 96);
    ctx.moveTo(40, 0);
    ctx.lineTo(40, 96);
    ctx.stroke();
    ctx.setLineDash([]);
    if (isBack) {
      // Subtle center herringbone ridge so the reverse side reads unmistakably as woven fabric.
      ctx.strokeStyle = '#334d8048';
      ctx.lineWidth = 0.7;
      for (let y = 0; y < 96; y += 6) {
        ctx.beginPath();
        ctx.moveTo(10, y);
        ctx.lineTo(22, y + 3.5);
        ctx.lineTo(34, y);
        ctx.stroke();
      }
      ctx.fillStyle = '#536f9c55';
      ctx.font = '600 9.5px -apple-system,BlinkMacSystemFont,Arial,sans-serif';
      ctx.save();
      ctx.translate(22, 16);
      ctx.rotate(PASS_PI / 2);
      ctx.scale(1, -1);
      ctx.fillText('TP—001', 12, 3.2, 46);
      ctx.restore();
    } else {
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
    }
    const pixels = ctx.getImageData(0, 0, w, h).data;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i += 4) {
        const off = (Math.floor(x / 5) % 2) * PASS_PI;
        const a = y * PASS_PI / 4;
        const b = x * PASS_PI / 3;
        const grain = 6.7 * Math.sin(a + off) + 4.6 * Math.sin(b) + 4.3 * Math.cos((x + (isBack ? -y : y)) * 0.74)
          + 3.8 * Math.cos(a * 2) + 3.6 * Math.sin(x * y * 231.87);
        for (let c = 0; c < 3; c++) pixels[i + c] += grain;
      }
    }
    return pixels;
  };
  const pixels = paintTile(false);
  const backPixels = paintTile(true);
  if (!pixels || !backPixels) return null;
  cachedPassCloth = { w, h, pixels, backPixels };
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
 * Interactive 3D lanyard Partner Pass onboarding experience, portaled to `document.body`.
 * Front: TP Cowork partner identity with waving pet portrait, holographic seal, barcode, serial,
 * woven twill lanyard, brushed steel clamp, and dual slot links.
 * Back: live preference controls for Language, Theme, and whole-window Interface zoom wired directly to DSH & desktop stores.
 * Dragging swings and twists the badge; releasing settles back to rest and stops rAF cleanly.
 */
export function createFirstRunGuide(React, primitives, _appVersion = '', _brandIcon = '', partnerPortrait = '', createPortal = null, immersiveTitlebar = null) {
  const h = React.createElement;
  const { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React;

  return function FirstRunGuide({ t, useGuide, finish, theme, locale, zoom = DEFAULT_GUIDE_ZOOM }) {
    const open = useGuide(value => value);
    const [reverse, setReverse] = useState(false);
    const [hasVisitedBack, setHasVisitedBack] = useState(false);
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
    const immersiveHandleRef = useRef(null);

    const appearance = useSyncExternalStore(theme.subscribe, theme.get);
    const language = useSyncExternalStore(locale.subscribe, locale.get);
    const zoomState = useSyncExternalStore(zoom.subscribe, zoom.get);

    const resolvedScheme = appearance?.active?.colorScheme;
    const isDark = resolvedScheme
      ? resolvedScheme === 'dark'
      : (typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme'))
        || appearance?.preference === 'dark';

    const latestRef = useRef({ t, isDark, reverse });
    latestRef.current = { t, isDark, reverse };

    // Hold the shared Windows/Linux immersive titlebar state and lock only #root while open
    // (never hiding or inerting sibling overlays such as LoginGate or ForceUpdateLockModal).
    useLayoutEffect(() => {
      if (!open) return undefined;
      const doc = rootRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
      if (!doc) return undefined;
      const immersiveHandle = immersiveTitlebar?.acquire?.(doc, { source: 'guide', dark: latestRef.current.isDark }) ?? null;
      immersiveHandleRef.current = immersiveHandle;
      const appRoot = doc.getElementById('root');
      const shouldLockRoot = Boolean(appRoot && (!rootRef.current || !appRoot.contains(rootRef.current)));
      const releaseInert = shouldLockRoot && typeof primitives?.acquireOverlayInert === 'function'
        ? primitives.acquireOverlayInert(appRoot)
        : null;
      const releaseAriaHidden = shouldLockRoot
        ? (typeof immersiveTitlebar?.acquireAriaHidden === 'function'
          ? immersiveTitlebar.acquireAriaHidden(appRoot)
          : (() => {
              const previous = appRoot.getAttribute('aria-hidden');
              appRoot.setAttribute('aria-hidden', 'true');
              return () => {
                if (previous === null) appRoot.removeAttribute('aria-hidden');
                else appRoot.setAttribute('aria-hidden', previous);
              };
            })())
        : null;
      return () => {
        if (immersiveHandleRef.current === immersiveHandle) immersiveHandleRef.current = null;
        immersiveHandle?.release();
        releaseAriaHidden?.();
        releaseInert?.();
      };
    }, [open]);

    useLayoutEffect(() => {
      if (!open) return;
      immersiveHandleRef.current?.update({ dark: isDark });
    }, [open, isDark]);

    // Reset side and two-step CTA state whenever the guide opens or closes
    // (first run or reopened from General settings).
    useEffect(() => {
      setReverse(false);
      setHasVisitedBack(false);
      setStatusAnnouncement('');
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
      let autoMotion = false;

      // Software depth buffer for the multi-node twisted twill strap, brushed clamp, and dual slot rings.
      // Sized generously so full downward elastic stretches and sideways swings never clip.
      let metalContext = null;
      let cloth = null;
      let layer = null;
      let rgba = null;
      let depth = null;
      const density = 2;
      const HW = 680;
      const HH = 360;
      const tw = HW * density;
      const th = HH * density;
      let prevDirty = { x0: 0, y0: 0, x1: tw - 1, y1: th - 1 };
      let nextDirty = { x0: tw, y0: th, x1: -1, y1: -1 };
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
      const rimW = 960;
      const rimH = 760;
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

      const clearBuffer = () => {
        const { x0, y0, x1, y1 } = prevDirty;
        if (x1 < x0 || y1 < y0) return;
        for (let y = y0; y <= y1; y++) {
          const row = y * tw;
          depth.fill(0, row + x0, row + x1 + 1);
          rgba.fill(0, row + x0, row + x1 + 1);
        }
      };

      const triangle = (a, b, c, mode) => {
        const x0 = Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0]) - 0.5));
        const x1 = Math.min(tw - 1, Math.floor(Math.max(a[0], b[0], c[0]) - 0.5));
        const y0 = Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1]) - 0.5));
        const y1 = Math.min(th - 1, Math.floor(Math.max(a[1], b[1], c[1]) - 0.5));
        if (x1 < x0 || y1 < y0) return;
        if (mode !== 0) {
          if (x0 < nextDirty.x0) nextDirty.x0 = x0;
          if (y0 < nextDirty.y0) nextDirty.y0 = y0;
          if (x1 > nextDirty.x1) nextDirty.x1 = x1;
          if (y1 > nextDirty.y1) nextDirty.y1 = y1;
        }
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
            if ((mode === 2 || mode === 3) && cloth) {
              const px = passClamp(p | 0, 0, cloth.w - 1);
              const wrappedQ = ((q % cloth.h) + cloth.h) % cloth.h;
              const py = passClamp(wrappedQ | 0, 0, cloth.h - 1);
              const offset = 4 * (px + py * cloth.w);
              const tex = mode === 3 ? cloth.backPixels : cloth.pixels;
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
            const sideOrVert = make(i / columns, j / rows, i, j);
            row[i] = sideOrVert;
            if (i && j) {
              const mode = typeof m === 'function' ? m(prev[i - 1], prev[i], row[i], row[i - 1], i, j) : m;
              quad(prev[i - 1], prev[i], row[i], row[i - 1], mode);
            }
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
        // Flip normal hemisphere toward viewer so back-facing brushed steel stays gleaming during 180° flips.
        const nz = n[2] < 0 ? -n[2] : n[2];
        const nx = n[2] < 0 ? -n[0] : n[0];
        const ny = n[2] < 0 ? -n[1] : n[1];
        const k = 2 * nz;
        const x = k * nx;
        const y = k * ny;
        const z = k * nz - 1;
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

      const clampBody = (o, u, v, n, twist, halfWidth) => {
        const center = passShift(o, v, -21.8);
        const to = (x, y, z) => passPos(center, x, y, z, u, v, n);
        const width = Math.max(21.5, halfWidth + 3);
        const height = 12.3;
        const r = 5.7;
        const profile = [
          [-2.25, -3.6, 0.92], [-1.55, -4, 0.88], [-0.4, -3.5, 0.95], [0, -2.7, 0.68],
          [0, 2.7, 0.78], [-0.4, 3.5, 0.92], [-1.55, 4, 0.91], [-2.25, 3.6, 0.98],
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
          const tiltZ = ((j - 3.5) / 3.5) * 1.15;
          const normal = passCombine(passCombine(u, Math.cos(a), v, Math.sin(a)), Math.cos(tiltZ), n, Math.sin(tiltZ));
          return steel(to(x, y, z), normal, shade);
        });
        const hInner = height - 2.2;
        const rad = r - 2.2;
        // Render both front (+3.62) and back (-3.62) brushed plates so the clamp stays solid through 180° flips.
        for (const plateZ of [3.62, -3.62]) {
          const plateShade = plateZ > 0 ? 1 : 0.94;
          grid(36, 16, (s, tVal) => {
            const y = (tVal * 2 - 1) * hInner;
            const yd = Math.max(0, Math.abs(y) - hInner + rad);
            const x = (s * 2 - 1) * (width - r + Math.sqrt(Math.max(0, rad * rad - yd * yd)));
            const a = x + twist * 16 - y * 0.17;
            let brightness = 155 + 34 * Math.cos(a * 0.29) + 15 * Math.cos(a * 0.52)
              + 29 * passClamp(1 - Math.abs(a + 16) * 0.27, 0, 1)
              + 21 * passClamp(1 - Math.abs(a - 10) * 0.21, 0, 1);
            brightness = passClamp((brightness + 18 * Math.cos(tVal * PASS_PI) + 3 * Math.cos(tVal * 253)) * plateShade, 57, 234);
            return vertex(to(x, y, plateZ), brightness * 0.955, brightness + 1, brightness + 14);
          });
        }
        link(passShift(o, v, -3.8), u, v, 6.9, 2.1, false);
      };

      const ribbon = p => {
        const O = p.o;
        const nodes = p.nodes;
        const reach = PASS_CLAMP_REACH;
        let guide = nodes.length - 2;
        while (guide > 0) {
          const gn = nodes[guide];
          if (Math.hypot(gn[0] - O[0], gn[1] - O[1], gn[2] - O[2]) >= reach * 1.1) break;
          guide--;
        }
        const rawAxis = [O[0] - nodes[guide][0], O[1] - nodes[guide][1], O[2] - nodes[guide][2]];
        const axis = passDot(rawAxis, rawAxis) > 1e-4 ? passNorm(rawAxis) : p.v;
        const mouth = passShift(O, axis, -reach);
        const tuck = passShift(O, axis, -PASS_CLAMP_TUCK);
        // Extend slightly above viewport top so aggressive sideways swings never reveal a cut top edge.
        const controls = [[0, -34, 0]];
        for (let i = 0; i <= guide; i++) controls.push(nodes[i]);
        controls.push(mouth, tuck);
        const samples = passSampleSpline(controls, PASS_SAMPLES);
        const arc = new Float64Array(PASS_SAMPLES);
        let topIdx = 0;
        for (let i = 1; i < PASS_SAMPLES; i++) {
          const dx = samples[i][0] - samples[i - 1][0];
          const dy = samples[i][1] - samples[i - 1][1];
          const dz = samples[i][2] - samples[i - 1][2];
          arc[i] = arc[i - 1] + Math.hypot(dx, dy, dz);
          if (samples[i][1] <= 0) topIdx = i;
        }
        const totalArc = arc[PASS_SAMPLES - 1] || 1;
        const topArc = arc[topIdx];
        const visibleArc = Math.max(24, totalArc - topArc);
        const held = passClamp(1 - (reach - PASS_CLAMP_TUCK) / visibleArc, 0.52, 0.88);
        // Poisson-like narrowing under downward stretch; relaxes slightly during slack rebound.
        const stretchRatio = passClamp(visibleArc / PASS_REST, 0.72, 2.3);
        const halfWidth = passClamp(22 / Math.pow(stretchRatio, 0.27), 16.5, 23.2);
        const twistTotal = p.twist;
        // Inject a subtle lateral fabric bow only when compressed below rest so straight vertical rebounds ripple naturally.
        const slackPx = Math.max(0, PASS_PHYSICS.restTotalPx - Math.hypot(O[0], O[1], O[2]));
        const slackBow = Math.min(22, slackPx * 0.65);

        const sampleNormalZ = new Float32Array(PASS_SAMPLES);
        const sampleFrames = [];
        let prevSide = [1, 0, 0];
        let endAcross = [1, 0, 0];
        let endNormal = [0, 0, 1];
        for (let i = 0; i < PASS_SAMPLES; i++) {
          const prevPt = samples[Math.max(0, i - 1)];
          const nextPt = samples[Math.min(PASS_SAMPLES - 1, i + 1)];
          const tangent = passNorm([nextPt[0] - prevPt[0], nextPt[1] - prevPt[1], nextPt[2] - prevPt[2]]);
          const rawSide = passCross([0, 0, 1], tangent);
          let side = passDot(rawSide, rawSide) > 1e-8 ? passNorm(rawSide) : prevSide;
          if (passDot(side, prevSide) < 0) side = [-side[0], -side[1], -side[2]];
          prevSide = side;
          const uVis = passClamp((arc[i] - topArc) / visibleArc, 0, 1);
          const angle = -twistTotal * Math.pow(Math.min(1, uVis / held), 1.38);
          const baseFacing = passCross(tangent, side);
          const across = passCombine(side, Math.cos(angle), baseFacing, Math.sin(angle));
          const normal = passNorm(passCross(across, tangent));
          const bowAmt = slackBow * Math.sin(PASS_PI * uVis);
          const center = bowAmt > 0.01
            ? [samples[i][0] + side[0] * bowAmt * 0.72, samples[i][1], samples[i][2] + bowAmt * 0.85]
            : samples[i];
          sampleNormalZ[i] = normal[2];
          sampleFrames.push({ center, across, tangent, normal, uVis, distFromEnd: totalArc - arc[i] });
          endAcross = across;
          endNormal = normal;
        }

        const ribbonCols = 12;
        const rows = PASS_SAMPLES - 1;
        grid(ribbonCols, rows, (s, _t, _i, j) => {
          const frame = sampleFrames[j];
          const x = s * 2 - 1;
          const edgeBend = 1 - x * x;
          const point = passShift(passShift(frame.center, frame.across, x * halfWidth), frame.normal, edgeBend * 1.15);
          const nz = frame.normal[2];
          const absNz = Math.abs(nz);
          const sign = nz >= 0 ? 1 : -1;
          const sx = x * 0.36;
          // Edge-on darkening plus satin sheen across the helical fold so 3D twist catches light unmistakably.
          const edgeHighlight = Math.abs(x) > 0.88 ? 0.14 : 0;
          const foldSheen = 0.22 * Math.exp(-Math.pow((absNz - 0.52) / 0.24, 2));
          const light = 0.62 + 0.38 * absNz + foldSheen + edgeHighlight
            + 0.10 * Math.cos(3.6 * frame.uVis + twistTotal * 2.1)
            + 0.08 * Math.sin(4.2 * s - frame.uVis - twistTotal * 2.1)
            - 0.24 * Math.abs(frame.normal[0] * sign - sx)
            - 0.14 * Math.abs(frame.normal[1]);
          // Anchor print just above the clamp mouth so the full TP emblem + wordmark stay clear of the jaws at rest
          // and tile seamlessly along the full strap when stretched downward.
          const vTex = 88 - (frame.distFromEnd - PASS_CLAMP_REACH);
          const vPix = cloth ? (vTex / 96) * cloth.h : 0;
          return vertex(point, s * ((cloth?.w ?? 1) - 1), vPix, passClamp(light, 0.42, 1.28));
        }, (_a, _b, _c, _d, _i, j) => (sampleNormalZ[j - 1] + sampleNormalZ[j] >= 0 ? 2 : 3));

        const clampAcross = passNorm(passShift(endAcross, axis, -passDot(endAcross, axis)));
        const clampFacing = passNorm(passCross(clampAcross, axis));
        clampBody(O, clampAcross, axis, clampFacing, twistTotal, halfWidth);
      };

      const renderHardware = p => {
        if (!metalContext || !layer || !rgba || !depth) return;
        clearBuffer();
        nextDirty = { x0: tw, y0: th, x1: -1, y1: -1 };
        occlude(p);
        ribbon(p);
        link(passShift(p.o, p.v, 17.5), passCombine(p.u, 0.6, p.n, 0.8), p.v, 17.5, 2.9, true);
        const rx0 = Math.max(0, Math.min(prevDirty.x0, nextDirty.x0));
        const ry0 = Math.max(0, Math.min(prevDirty.y0, nextDirty.y0));
        const rx1 = Math.min(tw - 1, Math.max(prevDirty.x1, nextDirty.x1));
        const ry1 = Math.min(th - 1, Math.max(prevDirty.y1, nextDirty.y1));
        if (rx1 >= rx0 && ry1 >= ry0) {
          metalContext.putImageData(layer, 0, 0, rx0, ry0, rx1 - rx0 + 1, ry1 - ry0 + 1);
        }
        prevDirty = nextDirty;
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

      const physics = createPartnerPassSimulation();
      const { sim } = physics;
      let hand = null;
      let frame = 0;
      let last = 0;

      const buildPose = () => {
        const [u, v, n] = passBasisFromQuat(sim.body.quaternion);
        const hang = sim.nodes[PASS_JOINTS];
        const o = [hang.x * PASS_UNIT_SCALE, -hang.y * PASS_UNIT_SCALE, hang.z * PASS_UNIT_SCALE];
        const nodes = sim.nodes.map(node => [node.x * PASS_UNIT_SCALE, -node.y * PASS_UNIT_SCALE, node.z * PASS_UNIT_SCALE]);
        const isFront = n[2] * (PASS_D - o[2]) - n[0] * o[0] + n[1] * (PASS_CY - o[1]) > 0;
        return { o, u, v, n, nodes, front: isFront, twist: sim.twist, dark: themeDark };
      };

      const draw = p => {
        const [x, y, z] = p.o;
        const { u, v, n } = p;
        const side = p.front ? 1 : -1;
        const mat = `matrix3d(${u[0].toFixed(6)},${u[1].toFixed(6)},${u[2].toFixed(6)},0,${v[0].toFixed(6)},${v[1].toFixed(6)},${v[2].toFixed(6)},0,${n[0].toFixed(6)},${n[1].toFixed(6)},${n[2].toFixed(6)},0,0,0,0,1)`;
        card.style.transform = `translate3d(${x.toFixed(2)}px,${(y + PASS_PIN).toFixed(2)}px,${z.toFixed(2)}px) ${mat}`;
        cast.style.transform = `translateY(284px) perspective(1160px) translateY(-270px) translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,${z.toFixed(2)}px) ${mat} translate(-150px,13px)`;
        cast.style.opacity = String(1 - 0.39 * Math.abs(u[2]));
        const pitch = Math.asin(passClamp(v[2], -1, 1));
        const offset = n[0] * side + pitch * 0.45 + x / 350;
        card.style.setProperty('--tpcowork-pass-light-x', `${offset * 82}px`);
        card.style.setProperty('--tpcowork-pass-holo', `${16 + offset * 275}deg`);
        card.style.setProperty('--tpcowork-pass-lines', p.dark ? '0.47' : '1');
        card.style.setProperty('--tpcowork-pass-light', String((p.dark ? 0.21 : 0.77) + 0.26 * Math.abs(u[2])));
        card.style.setProperty('--tpcowork-pass-shade1', String(passClamp(-offset * 0.19, 0, 0.23)));
        card.style.setProperty('--tpcowork-pass-shade2', String(passClamp(offset * 0.19, 0, 0.23)));
        // Extend slightly past the pivot into the cutout slot hole and ring; grip sits behind scene
        // so solid card areas keep handling drag + tap-to-flip while the gap/ring/hole grab smoothly.
        grip.style.height = `${Math.max(40, Math.hypot(x, y) + 42).toFixed(1)}px`;
        grip.style.transform = `translateX(-32px) rotate(${(-Math.atan2(x, Math.max(1, y))).toFixed(4)}rad)`;
        // Keep the moving badge layer above the CTA buttons while stretched or bouncing across them.
        const displaced = Boolean(hand) || Math.hypot(x, y - PASS_REST) > 8;
        stage.classList.toggle('tpcowork-pass-stage-elevated', displaced);
        // Expose lightweight read-only pose metrics for automated physics tests without leaking globals.
        stage.dataset.passHangX = x.toFixed(1);
        stage.dataset.passHangY = y.toFixed(1);
        stage.dataset.passStretch = (Math.hypot(x, y) - PASS_REST).toFixed(1);
        stage.dataset.passTwistDeg = ((p.twist * 180) / PASS_PI).toFixed(1);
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

      const paint = () => {
        if (disposed) return;
        draw(buildPose());
      };

      const stop = () => {
        if (frame) {
          win.cancelAnimationFrame?.(frame);
          frame = 0;
        }
        last = 0;
      };

      const STARTUP_WAIT_TIMEOUT_MS = 2500;
      let startupWaitCleanup = null;

      const clearStartupWait = () => {
        if (!startupWaitCleanup) return;
        const cleanup = startupWaitCleanup;
        startupWaitCleanup = null;
        cleanup();
      };

      const isStartupCovering = () => {
        const cover = doc.getElementById?.('dsh-startup');
        return Boolean(cover && !doc.body?.classList?.contains('dsh-startup-ready'));
      };

      const settle = () => {
        clearStartupWait();
        autoMotion = false;
        stop();
        physics.place(sideReverse, false);
        paint();
      };

      const stepFrame = now => {
        frame = 0;
        if (disposed) return;
        if (!isVisibleSurface()) {
          settle();
          return;
        }
        const elapsed = passClamp((now - last) / 1000, 1 / 240, 1 / 30);
        last = now;
        physics.step(elapsed);
        const body = sim.body;
        if (!Number.isFinite(body.position.x + body.position.y + body.position.z + body.quaternion.w)) {
          physics.place(sideReverse, false);
        }
        paint();
        if (!sim.grab && sim.calm > 0.25) {
          settle();
          return;
        }
        if (typeof win.requestAnimationFrame === 'function') {
          frame = win.requestAnimationFrame(stepFrame);
        }
      };

      const play = () => {
        if (!isVisibleSurface() || typeof win.requestAnimationFrame !== 'function') {
          settle();
          return;
        }
        sim.calm = 0;
        if (frame) return;
        last = win.performance ? win.performance.now() : Date.now();
        frame = win.requestAnimationFrame(stepFrame);
      };

      const setSide = (next, keyboard = false) => {
        sideReverse = next;
        setReverse(next);
        if (next) setHasVisitedBack(true);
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

      const startArrive = () => {
        clearStartupWait();
        arrived = true;
        stop();
        if (!reducedQuery.matches && isVisibleSurface() && typeof win.requestAnimationFrame === 'function') {
          autoMotion = true;
          physics.place(sideReverse, true);
          paint();
          play();
        } else {
          settle();
        }
      };

      const arrive = () => {
        if (disposed || arrived) return;
        // Wait for the desktop splash cover (#dsh-startup) to begin fading before playing the
        // entry drop so signed-in upgrades see the full lanyard drop-in instead of its tail.
        if (!reducedQuery.matches && isVisibleSurface() && typeof win.requestAnimationFrame === 'function' && isStartupCovering()) {
          if (startupWaitCleanup) {
            paint();
            return;
          }
          physics.place(sideReverse, true);
          paint();
          const finishWait = () => {
            clearStartupWait();
            if (disposed || arrived) return;
            if (isVisibleSurface() && layout()) startArrive();
            else paint();
          };
          const ObserverCtor = win.MutationObserver ?? globalThis.MutationObserver;
          let observer = null;
          if (typeof ObserverCtor === 'function') {
            observer = new ObserverCtor(() => {
              if (!isStartupCovering()) finishWait();
            });
            const coverParent = doc.getElementById?.('dsh-startup')?.parentNode;
            if (doc.body) {
              observer.observe(doc.body, { attributes: true, attributeFilter: ['class'], childList: true });
            }
            if (coverParent && coverParent !== doc.body) {
              observer.observe(coverParent, { childList: true });
            }
          }
          const timer = win.setTimeout(finishWait, STARTUP_WAIT_TIMEOUT_MS);
          startupWaitCleanup = () => {
            observer?.disconnect();
            win.clearTimeout?.(timer);
          };
          return;
        }
        startArrive();
      };

      const turn = (direction, keyboard = false) => {
        if (hand || disposed) return;
        clearStartupWait();
        arrived = true;
        autoMotion = false;
        const next = !sideReverse;
        setSide(next, keyboard);
        if (!isVisibleSurface() || typeof win.requestAnimationFrame !== 'function') {
          settle();
          return;
        }
        physics.flip(direction);
        play();
      };

      const toPhysTarget = (clientX, clientY, g) => {
        const dx = (clientX - g.x) / scale;
        const dy = (clientY - g.y) / scale;
        // Nonlinear rubbery resistance on extreme downward stretches so pulling feels taut and never escapes viewport.
        const maxDown = Math.min(PASS_MAX_PULL_DOWN, Math.max(82, (root.clientHeight / Math.max(0.5, scale)) - (PASS_REST + PASS_PIN + PASS_H) + 84));
        const maxX = Math.min(PASS_DRAG_X_LIMIT, Math.max(96, half - PASS_W * 0.28));
        const softDx = maxX * Math.tanh(dx / Math.max(110, maxX * 0.92));
        const softDy = dy >= 0
          ? maxDown * Math.tanh(dy / 118)
          : 78 * Math.tanh(dy / 88);
        return {
          dx,
          dy,
          x: (g.startPos.x + softDx) / PASS_UNIT_SCALE,
          y: -(g.startPos.y + softDy) / PASS_UNIT_SCALE,
          z: 0,
        };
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
        const local = tether
          ? pv3(0, PASS_PHYS_HANG_Y, 0)
          : pv3(u * PASS_PHYS_W * 0.45, PASS_PHYS_H * (0.5 - v), 0);
        const worldAnchor = pqApply(pv3(), local, sim.body.quaternion);
        pvAddS(worldAnchor, sim.body.position, 1);
        const baseQuat = pqCopy({ x: 0, y: 0, z: 0, w: 1 }, sim.body.quaternion);
        sim.grab = {
          local,
          rotation: pqCopy({ x: 0, y: 0, z: 0, w: 1 }, baseQuat),
          from: pvCopy(pv3(), worldAnchor),
          target: pvCopy(pv3(), worldAnchor),
        };
        hand = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          tether,
          u,
          v,
          baseQuat,
          startPos: { x: worldAnchor.x * PASS_UNIT_SCALE, y: -worldAnchor.y * PASS_UNIT_SCALE },
          at: event.timeStamp,
          edgeDrag: false,
          moved: false,
        };
        if (typeof stage.setPointerCapture === 'function') {
          try { stage.setPointerCapture(event.pointerId); } catch (_error) { /* Synthetic test event */ }
        }
        event.preventDefault();
        clearStartupWait();
        arrived = true;
        autoMotion = false;
        play();
      };

      const onPointerMove = event => {
        const g = hand;
        if (!g || g.id !== event.pointerId || !sim.grab) return;
        const rawDx = (event.clientX - g.x) / scale;
        const rawDy = (event.clientY - g.y) / scale;
        if (!g.moved) {
          if (Math.hypot(rawDx, rawDy) < 5.5) return;
          g.moved = true;
          root.classList.add('tpcowork-guide-dragging');
        }
        // Pulling an outer edge across the center rotates the badge around its spindle and twists the strap live.
        const crossed = !g.tether && rawDx * g.u < 0;
        const edgeWeight = crossed ? passClamp((Math.abs(g.u) - 0.48) / 0.21, 0, 1) : 0;
        g.edgeDrag = edgeWeight > 0.34;
        const target = toPhysTarget(event.clientX, event.clientY, g);
        const sideWeight = 1 - edgeWeight * 0.65;
        sim.grab.target.x = g.startPos.x / PASS_UNIT_SCALE + (target.x - g.startPos.x / PASS_UNIT_SCALE) * sideWeight;
        sim.grab.target.y = target.y;
        sim.grab.target.z = target.z;
        const spinAngle = g.edgeDrag
          ? passClamp((rawDx * PASS_PI) / 204, -PASS_PI * 0.99, PASS_PI * 0.99)
          : (g.tether ? 0.14 : 0.42) * Math.tanh(rawDx / 170);
        const qSpin = pqAxisAngle({ x: 0, y: 0, z: 0, w: 1 }, 0, 1, 0, spinAngle);
        pqMul(sim.grab.rotation, qSpin, g.baseQuat);
        event.preventDefault();
        autoMotion = false;
        play();
      };

      const onPointerRelease = event => {
        if (!hand || hand.id !== event.pointerId) return;
        const g = hand;
        const cancelled = event.type !== 'pointerup';
        if (!cancelled && g.moved && event.clientX != null && event.clientY != null) {
          onPointerMove(event);
        }
        const twistDelta = sim.twist - sim.turn;
        sim.grab = null;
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
        if (!cancelled && g.edgeDrag && Math.abs(twistDelta) > PASS_PI * 0.42) {
          const dir = Math.sign(twistDelta) || 1;
          sim.turn = sim.turn === 0 ? PASS_PI * dir : 0;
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
          clearStartupWait();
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
        if (reducedQuery.matches && startupWaitCleanup && !hand) {
          arrived = true;
          settle();
          return;
        }
        // Cancel an in-progress automatic entry drop without interrupting user-initiated drag/flip physics.
        if (reducedQuery.matches && autoMotion && !hand) settle();
      };

      const onKeyDown = event => {
        if (hand || disposed || root.closest('[inert], [hidden]')) return;
        if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
          // Keep Tab cycling strictly inside the immersive modal dialog without breaking radio-group arrows.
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
        if (!sideReverse) return;
        if (event.key === 'Escape' || (event.target === prefTitleRef.current && (event.key === 'Enter' || event.key === ' '))) {
          event.preventDefault();
          turn(-1, true);
        }
      };

      const onDragStart = event => {
        event.preventDefault();
      };

      stage.addEventListener('pointerdown', onPointerDown);
      stage.addEventListener('pointermove', onPointerMove);
      stage.addEventListener('pointerup', onPointerRelease);
      stage.addEventListener('pointercancel', onPointerRelease);
      stage.addEventListener('lostpointercapture', onPointerRelease);
      stage.addEventListener('dragstart', onDragStart);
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
        clearStartupWait();
        stop();
        sim.grab = null;
        hand = null;
        controllerRef.current = null;
        stage.classList.remove('tpcowork-pass-stage-elevated');
        root.classList.remove('tpcowork-guide-dragging');
        stage.removeEventListener('pointerdown', onPointerDown);
        stage.removeEventListener('pointermove', onPointerMove);
        stage.removeEventListener('pointerup', onPointerRelease);
        stage.removeEventListener('pointercancel', onPointerRelease);
        stage.removeEventListener('lostpointercapture', onPointerRelease);
        stage.removeEventListener('dragstart', onDragStart);
        root.removeEventListener('keydown', onKeyDown);
        win.removeEventListener('blur', onWindowBlur);
        doc.removeEventListener('visibilitychange', onVisibilityChange);
        reducedQuery.removeEventListener?.('change', onReducedChange);
        darkSchemeQuery.removeEventListener?.('change', onResize);
        if (resizeObserver) resizeObserver.disconnect();
        else win.removeEventListener('resize', onResize);
      };
    }, [open]);

    // Redraw edge wall, optical sheen, and scale smoothly when theme, zoom, or locale changes.
    useEffect(() => {
      if (!open) return;
      controllerRef.current?.syncTheme(isDark);
    }, [open, isDark, zoomState?.level, language?.active]);

    if (!open) return null;

    const selectedLanguage = language.preference ?? language.active;
    const activeTheme = appearance.preference ?? 'system';
    const zoomAvailable = zoomState?.available === true;
    const activeZoomLevel = Number.isFinite(zoomState?.level) ? zoomState.level : 0;
    const activeZoomPercent = guideZoomPercent(activeZoomLevel);
    const localeRows = Array.isArray(language.locales) ? language.locales : [];
    const languageOptions = [
      ...localeRows.map(row => ({ id: row.id, label: row.label, lang: row.id })),
      { id: 'system', label: t('guideSystem'), lang: undefined },
    ];
    const languageColumns = languageOptions.length <= 3 ? languageOptions.length : 2;

    const showCustomizeCta = !hasVisitedBack && !reverse;

    const handlePreferenceChange = action => {
      action();
      controllerRef.current?.settle();
    };

    const handleBackFocusIn = event => {
      if (reverse && event.target?.tagName === 'INPUT') {
        controllerRef.current?.settle();
      }
    };

    const dialog = h('div', {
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
      h('g', { id: 'tpcowork-pass-zoom', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('circle', { cx: 11, cy: 11, r: 7.5 }),
        h('path', { d: 'm20.5 20.5-4.2-4.2M11 8v6M8 11h6' })),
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
          h('path', { d: 'M16 19 21 28H30', stroke: '#7adcf9' }))),
      h('path', {
        id: 'tpcowork-pass-barcode-bars',
        fill: 'currentColor',
        d: 'M0 0h1v18H0zM3 0h1v18H3zM5 0h2v18H5zM9 0h1v18H9zM13 0h3v18h-3zM17 0h1v18h-1zM20 0h1v18h-1zM23 0h2v18h-2zM27 0h1v18h-1zM31 0h2v18h-2zM35 0h1v18h-1zM38 0h3v18h-3zM43 0h1v18h-1zM46 0h2v18h-2zM50 0h1v18h-1zM53 0h3v18h-3zM59 0h1v18h-1zM62 0h1v18h-1zM65 0h2v18h-2zM69 0h1v18h-1zM71 0h2v18h-2z',
      }))),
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
          h('div', { ref: gripRef, className: 'tpcowork-pass-grip', 'data-testid': 'guide-grip', 'aria-hidden': true }),
          h('div', { className: 'tpcowork-pass-scene' },
            h('div', { ref: cardRef, className: 'tpcowork-pass-card', 'data-testid': 'guide-card' },
              h('button', {
                ref: frontRef,
                type: 'button',
                draggable: false,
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
              h('span', { className: 'tpcowork-pass-credentials', 'aria-hidden': true },
                h('svg', { className: 'tpcowork-pass-barcode', viewBox: '0 0 73 18', preserveAspectRatio: 'none', fill: 'currentColor' },
                  h('use', { href: '#tpcowork-pass-barcode-bars' })),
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
              h('span', { className: 'tpcowork-pass-back-prism', 'aria-hidden': true }),
              h('svg', { 'aria-hidden': true, className: 'tpcowork-pass-back-art', viewBox: '0 0 300 422', fill: 'none' },
                h('circle', { className: 'tpcowork-pass-back-orbit', cx: 150, cy: 212, r: 126, strokeOpacity: '0.45', strokeWidth: '0.75' }),
                h('circle', { className: 'tpcowork-pass-back-orbit', cx: 150, cy: 212, r: 114, strokeOpacity: '0.65', strokeDasharray: '1 3.5', strokeLinecap: 'round', strokeWidth: '0.8' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 316 C56 354 136 334 198 292 S274 264 316 252', strokeOpacity: '0.75', strokeWidth: '0.7' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 324 C56 358 136 340 198 300 S274 274 316 262', strokeOpacity: '0.64', strokeWidth: '0.65' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 332 C56 362 136 346 198 308 S274 284 316 272', strokeOpacity: '0.54', strokeWidth: '0.6' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 340 C56 366 136 352 198 316 S274 294 316 282', strokeOpacity: '0.44', strokeWidth: '0.55' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 362 C68 386 144 374 218 344 S282 324 316 318', strokeOpacity: '0.62', strokeWidth: '0.65' }),
                h('path', { className: 'tpcowork-pass-back-wave', d: 'M-12 370 C68 392 144 380 218 352 S282 332 316 326', strokeOpacity: '0.50', strokeWidth: '0.55' })),
              h('div', { className: 'tpcowork-pass-back-content' },
                h('div', { className: 'tpcowork-pass-back-top', 'aria-hidden': true },
                  h('span', { className: 'tpcowork-pass-back-brand' }, 'TP Cowork'),
                  h('span', { className: 'tpcowork-pass-back-edition' }, 'CREW PASS', h('i', null))),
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
                zoomAvailable ? h('fieldset', null,
                  h('legend', null,
                    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true },
                      h('use', { href: '#tpcowork-pass-zoom' })),
                    h('span', null, t('guidePrefZoom')),
                    h('span', { className: 'tpcowork-pass-zoom-value', 'data-testid': 'guide-zoom-value' }, `${activeZoomPercent}%`)),
                  h('div', { className: 'tpcowork-pass-options' },
                    FIRST_RUN_ZOOM_LEVELS.map(level => {
                      const label = t(FIRST_RUN_ZOOM_KEYS[String(level)]);
                      const pct = guideZoomPercent(level);
                      return h('label', { key: level },
                        h('input', {
                          type: 'radio',
                          name: 'tpcowork-guide-zoom',
                          value: String(level),
                          checked: activeZoomLevel === level,
                          'aria-label': `${label} · ${pct}%`,
                          tabIndex: reverse ? undefined : -1,
                          onChange: () => handlePreferenceChange(() => zoom.choose(level)),
                        }),
                        h('span', null, label));
                    }))) : null),
                h('div', { className: 'tpcowork-pass-back-footer', 'aria-hidden': true },
                  h('div', { className: 'tpcowork-pass-back-code' },
                    h('svg', { className: 'tpcowork-pass-back-barcode', viewBox: '0 0 73 18', preserveAspectRatio: 'none', fill: 'currentColor' },
                      h('use', { href: '#tpcowork-pass-barcode-bars' })),
                    h('span', { className: 'tpcowork-pass-back-serial' }, 'CREW PASS · TP—001')),
                  h('div', { className: 'tpcowork-pass-back-stamp' },
                    h('span', { className: 'tpcowork-pass-back-role' }, t('guidePassBackRole')),
                    h('span', { className: 'tpcowork-pass-back-stamp-ring', 'aria-hidden': true },
                      h('svg', { viewBox: '0 0 40 40', 'aria-hidden': true },
                        h('use', { href: '#tpcowork-pass-tp', stroke: 'currentColor', opacity: '0.8' })))))),
              h('span', { className: 'tpcowork-pass-back-gloss', 'aria-hidden': true }),
              h('span', { className: 'tpcowork-pass-ink-shade', 'aria-hidden': true })))),
          h('canvas', { ref: hardwareRef, className: 'tpcowork-pass-hardware', 'data-testid': 'guide-hardware', 'aria-hidden': true }))),
      h('div', { ref: actionsRef, className: 'tpcowork-pass-actions' },
        h('button', {
          type: 'button',
          className: 'tpcowork-pass-start',
          'data-testid': 'guide-start',
          'data-guide-cta': showCustomizeCta ? 'customize' : 'start',
          onClick: event => {
            if (showCustomizeCta) {
              controllerRef.current?.turn(1, event.detail === 0);
              return;
            }
            finish('done');
          },
        },
        h('span', null, t(showCustomizeCta ? 'guideCustomizeTp' : 'guideStartWithTp')),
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

    const portalHost = typeof document !== 'undefined' ? document.body : null;
    return typeof createPortal === 'function' && portalHost
      ? createPortal(dialog, portalHost)
      : dialog;
  };
}
