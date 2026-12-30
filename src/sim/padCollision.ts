// Collisions between vehicles and the launch towers: the chopsticks (as the real arm shapes, at
// their current height and opening) and the tower itself. Vehicles are cylinders along their
// axis. Everything here is in Pad 1's ENU frame (m), the frame padFrame.ts converts to.

import { type V3, add, dot, norm, scale, sub } from './math';
import { PAD, PAD2 } from './constants';
import { PAD_COLLIDERS } from './padColliders';
import { ARMS } from './tower';

/** Hull radius of Super Heavy / Starship, m. */
export const HULL_RADIUS = 4.5;
/** Half the width of an arm column (the export's cell size / 2), m. */
const COLUMN_HALF = 0.4;
/** Beyond this distance from a pad's hinge, a vehicle can't reach that pad's arms, m. */
const ARM_REACH = 48;

export type ArmSide = 'L' | 'R';
export type Structure = 'armL' | 'armR' | 'tower' | 'qd';

/** A vehicle as a cylinder from its base to its top (pad ENU). */
export interface Cylinder {
  a: V3;
  b: V3;
  r: number;
}

export interface Contact {
  pad: number;
  what: Structure;
  /** How far the vehicle is inside the structure, m. */
  depth: number;
  /** Unit direction to push the vehicle out (pad ENU). */
  normal: V3;
  /** Where they touch (pad ENU). */
  point: V3;
}

/** The state of one tower as the collision model needs it. */
export interface TowerState {
  offset: number;
  angle: number;
  broken: Record<ArmSide, boolean>;
  down: boolean;
  /** Both arms swung to one side (deg): armSwing. */
  slew: number;
  /** Ship QD arm swing (deg) and whether it's wrecked. */
  qd: number;
  qdBroken: boolean;
}

// glTF (x, y, z) -> pad ENU (e, n, u) = (x, -z, y).
const toEnu = (x: number, y: number, z: number): V3 => [x, -z, y];

/** Carriage yaw (rotation about up) from its quaternion. */
const yawOf = (q: number[]) => 2 * Math.atan2(q[1], q[3]);

/** The carriage's centre, midway between the arms' hinges (pad ENU), at its home height, per pad. */
const HINGES: V3[] = PAD_COLLIDERS.map((p) => toEnu(p.carriage.pos[0], p.carriage.pos[1], p.carriage.pos[2]));

/**
 * Columns [x, z, y0, y1] given in a hinge's frame (turning about glTF y) placed in pad ENU: flat
 * array of [e, n, uBottom, uTop] per column. The hinge stands at `hinge` [x, z] in the frame of
 * its carriage, which is at `pos` (glTF) with yaw `yaw`; the columns are swung by `th` (rad)
 * about the hinge; raised by `lift` (m).
 */
function placeColumns(cols: number[][], pos: number[], yaw: number, th: number, lift: number, hinge: number[] = [0, 0]): Float64Array {
  const [cx, cy, cz] = pos;
  const c1 = Math.cos(th), s1 = Math.sin(th);
  const c2 = Math.cos(yaw), s2 = Math.sin(yaw);
  const out = new Float64Array(cols.length * 4);
  for (let i = 0; i < cols.length; i++) {
    const [x, z, y0, y1] = cols[i];
    // Swing about the hinge, out to where the hinge is, then the carriage's turn (all about y;
    // glTF rotation sense).
    const xa = x * c1 + z * s1 + hinge[0];
    const za = -x * s1 + z * c1 + hinge[1];
    const xw = xa * c2 + za * s2 + cx;
    const zw = -xa * s2 + za * c2 + cz;
    out[i * 4] = xw;
    out[i * 4 + 1] = -zw;
    out[i * 4 + 2] = cy + lift + y0;
    out[i * 4 + 3] = cy + lift + y1;
  }
  return out;
}

/** A pad's launch mount (pad ENU, horizontal): MOUNTS below. */
const mountAt = (pad: number): [number, number] => {
  const p = pad === 0 ? PAD : PAD2;
  return [(p.lonDeg - PAD.lonDeg) * 111_320 * Math.cos((PAD.latDeg * Math.PI) / 180), (p.latDeg - PAD.latDeg) * 110_800];
};

/**
 * How far an arm's own line (through its hinge, along the arm) passes from the centre of a
 * vehicle it is shut on, m: the rail's inner edge is 1.1 m inside that line, against a 9 m hull.
 * (The model is built so: art/blender/chopsticks.py ARM_LINE.)
 */
const ARM_LINE = 5.6;

/**
 * One arm's swing on its own hinge (rad, as the model is animated: L opens by +, R by -), with
 * the pair opened by angleDeg and swung to one side by slewDeg.
 *
 * As on the real towers, the two hinges stand side by side at the tower's corner, fixed to the
 * carriage, and each arm has its own actuator: there is nothing that turns the pair as one
 * piece. Shut on a vehicle over the mount the arms are a narrow V (that is the model as built:
 * swing 0). To carry a vehicle to the side, both arms turn the same way by the same angle, at
 * the same rate: slewDeg is that angle. The V between them keeps its shape and turns with them,
 * so what they hold stays held, turning with them and shifting a little along the rails
 * (catchPoint: the two hinges being apart, the V's point moves as it turns).
 *
 * (Each arm had an angle of its own before, worked out to keep its line against a vehicle
 * carried round the carriage's middle on a circle: the two differed by a few degrees and moved
 * at different rates, and here and there on the way round one stood a hair off the hull, which
 * let go of a ship held with the arms stopped.)
 */
export function armSwing(_pad: number, side: ArmSide, angleDeg: number, slewDeg = 0): number {
  const th = ((side === 'L' ? 1 : -1) * angleDeg * Math.PI) / 180 + (clampSlew(slewDeg) * Math.PI) / 180;
  // (And no further out than square to where it stands shut: an arm opened wide and swung its
  // own way as well would fold back into the tower.)
  return side === 'L' ? Math.min(th, ARM_OUT_MAX) : Math.max(th, -ARM_OUT_MAX);
}

/** The furthest an arm turns outward on its hinge, rad. */
const ARM_OUT_MAX = Math.PI / 2;

const clampSlew = (deg: number) => Math.max(-ARMS.maxSlewDeg, Math.min(ARMS.maxSlewDeg, deg));

/**
 * One arm's columns in pad ENU at this carriage offset (m), opening (deg) and sideways swing of
 * the pair (deg): flat array of [e, n, uBottom, uTop] per column. Each arm turns on its own
 * hinge (armSwing).
 */
export function armColumns(pad: number, side: ArmSide, offset: number, angleDeg: number, slewDeg = 0): Float64Array {
  const p = PAD_COLLIDERS[pad];
  // (The columns are laid out along the arm's own line; shut, it stands p.splay out of square.)
  return placeColumns(p.arms[side], p.carriage.pos, yawOf(p.carriage.rot), p.splay[side] + armSwing(pad, side, angleDeg, slewDeg), offset, p.hinges[side]);
}

/** The ship QD arm's columns in pad ENU at this swing (deg, as the model is animated). */
export function qdColumns(pad: number, angleDeg: number): Float64Array {
  const q = PAD_COLLIDERS[pad].qd;
  return placeColumns(q.columns, q.pos, yawOf(q.rot), (angleDeg * Math.PI) / 180, 0);
}

/** Closest points between segments p0-p1 and q0-q1: returns [s, t] parameters (0..1). */
function closestParams(p0: V3, p1: V3, q0: V3, q1: V3): [number, number] {
  const d1 = sub(p1, p0);
  const d2 = sub(q1, q0);
  const r = sub(p0, q0);
  const a = dot(d1, d1);
  const e = dot(d2, d2);
  const f = dot(d2, r);
  let s: number;
  let t: number;
  if (a < 1e-12 && e < 1e-12) return [0, 0];
  if (a < 1e-12) return [0, Math.min(1, Math.max(0, f / e))];
  const c = dot(d1, r);
  if (e < 1e-12) return [Math.min(1, Math.max(0, -c / a)), 0];
  const b = dot(d1, d2);
  const denom = a * e - b * b;
  s = denom > 1e-12 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
  t = (b * s + f) / e;
  if (t < 0) {
    t = 0;
    s = Math.min(1, Math.max(0, -c / a));
  } else if (t > 1) {
    t = 1;
    s = Math.min(1, Math.max(0, (b - c) / a));
  }
  return [s, t];
}

const lerp3 = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** Whether a cylinder can reach a pad's arms at all (cheap rejection). */
function nearArms(pad: number, offset: number, cyl: Cylinder): boolean {
  const h = HINGES[pad];
  const hinge: V3 = [h[0], h[1], h[2] + offset - 10];
  const [s] = closestParams(cyl.a, cyl.b, hinge, hinge);
  const q = lerp3(cyl.a, cyl.b, s);
  return Math.hypot(q[0] - hinge[0], q[1] - hinge[1]) < ARM_REACH + cyl.r && Math.abs(q[2] - hinge[2]) < 40;
}

/** Deepest contact of a cylinder with one arm's columns (or null). */
export function armContact(pad: number, side: ArmSide, t: TowerState, cyl: Cylinder, angleDeg = t.angle): Contact | null {
  if (t.down || t.broken[side] || !nearArms(pad, t.offset, cyl)) return null;
  const cols = armColumns(pad, side, t.offset, angleDeg, t.slew);
  let best: Contact | null = null;
  const reach = cyl.r + COLUMN_HALF;
  for (let i = 0; i < cols.length; i += 4) {
    const q0: V3 = [cols[i], cols[i + 1], cols[i + 2]];
    const q1: V3 = [cols[i], cols[i + 1], cols[i + 3]];
    const [s, u] = closestParams(cyl.a, cyl.b, q0, q1);
    const pc = lerp3(cyl.a, cyl.b, s);
    const qc = lerp3(q0, q1, u);
    const d = sub(pc, qc);
    const dist = norm(d);
    const depth = reach - dist;
    if (depth <= 0 || (best && depth <= best.depth)) continue;
    // Push out sideways from the column (the arm is a thin vertical slab; its top is the catch rail).
    const horiz = Math.hypot(d[0], d[1]);
    const normal: V3 = horiz > 1e-6 ? [d[0] / horiz, d[1] / horiz, 0] : [1, 0, 0];
    best = { pad, what: side === 'L' ? 'armL' : 'armR', depth, normal, point: qc };
  }
  return best;
}

/** QD arm hinges (pad ENU) and reach, for a cheap rejection. */
const QD_HINGES: V3[] = PAD_COLLIDERS.map((p) => toEnu(p.qd.pos[0], p.qd.pos[1], p.qd.pos[2]));
const QD_REACH = 45;

/** Deepest contact of a cylinder with a tower's ship QD arm (or null). */
export function qdContact(pad: number, t: TowerState, cyl: Cylinder): Contact | null {
  if (t.down || t.qdBroken) return null;
  const h = QD_HINGES[pad];
  const [s] = closestParams(cyl.a, cyl.b, [h[0], h[1], h[2] + 5], [h[0], h[1], h[2] + 5]);
  const q = lerp3(cyl.a, cyl.b, s);
  if (Math.hypot(q[0] - h[0], q[1] - h[1]) > QD_REACH + cyl.r || Math.abs(q[2] - h[2] - 5) > 30) return null;
  const cols = qdColumns(pad, t.qd);
  let best: Contact | null = null;
  const reach = cyl.r + COLUMN_HALF;
  for (let i = 0; i < cols.length; i += 4) {
    const q0: V3 = [cols[i], cols[i + 1], cols[i + 2]];
    const q1: V3 = [cols[i], cols[i + 1], cols[i + 3]];
    const [sp, u] = closestParams(cyl.a, cyl.b, q0, q1);
    const pc = lerp3(cyl.a, cyl.b, sp);
    const qc = lerp3(q0, q1, u);
    const d = sub(pc, qc);
    const dist = norm(d);
    const depth = reach - dist;
    if (depth <= 0 || (best && depth <= best.depth)) continue;
    // A vehicle can come down onto it as well as against it: push out along the full separation.
    const normal: V3 = dist > 1e-6 ? scale(d, 1 / dist) : [0, 0, 1];
    best = { pad, what: 'qd', depth, normal, point: qc };
  }
  return best;
}

/** Deepest contact of a cylinder with a tower's lattice, base or plinth (oriented boxes; or null). */
export function towerContact(pad: number, t: TowerState, cyl: Cylinder): Contact | null {
  if (t.down) return null;
  let best: Contact | null = null;
  const len = norm(sub(cyl.b, cyl.a));
  const n = Math.max(2, Math.ceil(len / 2));
  for (const bx of PAD_COLLIDERS[pad].tower) {
    const c = Math.cos(bx.yaw);
    const s = Math.sin(bx.yaw);
    // Box frame: x along its first axis, y along its second, z up.
    const toLocal = (p: V3): V3 => {
      const de = p[0] - bx.e;
      const dn = p[1] - bx.n;
      return [de * c + dn * s, -de * s + dn * c, p[2]];
    };
    const toWorldDir = (d: V3): V3 => [d[0] * c - d[1] * s, d[0] * s + d[1] * c, d[2]];
    for (let i = 0; i <= n; i++) {
      const pw = lerp3(cyl.a, cyl.b, i / n);
      const p = toLocal(pw);
      const q: V3 = [Math.min(bx.a, Math.max(-bx.a, p[0])), Math.min(bx.b, Math.max(-bx.b, p[1])), Math.min(bx.u1, Math.max(bx.u0, p[2]))];
      const d = sub(p, q);
      const dist = norm(d);
      let depth: number;
      let normal: V3;
      if (dist > 1e-6) {
        depth = cyl.r - dist;
        normal = toWorldDir(scale(d, 1 / dist));
      } else {
        // Axis inside the box: out through the nearest side face.
        const exits: [number, V3][] = [
          [p[0] + bx.a, [-1, 0, 0]],
          [bx.a - p[0], [1, 0, 0]],
          [p[1] + bx.b, [0, -1, 0]],
          [bx.b - p[1], [0, 1, 0]],
        ];
        exits.sort((x, y) => x[0] - y[0]);
        depth = cyl.r + exits[0][0];
        normal = toWorldDir(exits[0][1]);
      }
      if (depth > 0 && (!best || depth > best.depth)) {
        const qw: V3 = [bx.e + q[0] * c - q[1] * s, bx.n + q[0] * s + q[1] * c, q[2]];
        best = { pad, what: 'tower', depth, normal, point: qw };
      }
    }
  }
  return best;
}

/** Each tower with all it reaches, as a circle on the ground round its middle and a height, m. */
const TOWER_REACH = PAD_COLLIDERS.map((p) => {
  const e = p.tower.reduce((s, b) => s + b.e, 0) / p.tower.length;
  const n = p.tower.reduce((s, b) => s + b.n, 0) / p.tower.length;
  const boxes = Math.max(...p.tower.map((b) => Math.hypot(b.e - e, b.n - n) + Math.hypot(b.a, b.b)));
  const pivots = [toEnu(p.carriage.pos[0], p.carriage.pos[1], p.carriage.pos[2]), toEnu(p.qd.pos[0], p.qd.pos[1], p.qd.pos[2])];
  const swung = Math.max(...pivots.map((h) => Math.hypot(h[0] - e, h[1] - n)));
  return { e, n, r: Math.max(boxes, swung + Math.max(ARM_REACH, QD_REACH)), top: Math.max(...p.tower.map((b) => b.u1)) + 60 };
});

/** Whether a vehicle is so far from a tower that nothing of either can touch (nearly all of a flight). */
function clearOf(pad: number, cyl: Cylinder): boolean {
  const t = TOWER_REACH[pad];
  // (By its nearer end, less its whole length: a long body can lie across.)
  const len = norm(sub(cyl.b, cyl.a)) + cyl.r;
  return Math.min(cyl.a[2], cyl.b[2]) - cyl.r > t.top || Math.min(Math.hypot(cyl.a[0] - t.e, cyl.a[1] - t.n), Math.hypot(cyl.b[0] - t.e, cyl.b[1] - t.n)) - len > t.r;
}

/** The deepest contact of a vehicle with any tower or arm. */
export function deepestContact(cyl: Cylinder, towers: TowerState[]): Contact | null {
  let best: Contact | null = null;
  towers.forEach((t, pad) => {
    if (clearOf(pad, cyl)) return;
    for (const c of [armContact(pad, 'L', t, cyl), armContact(pad, 'R', t, cyl), qdContact(pad, t, cyl), towerContact(pad, t, cyl)]) {
      if (c && (!best || c.depth > best.depth)) best = c;
    }
  });
  return best;
}

/** A vehicle's hull cylinder from its base / top positions (pad ENU). */
export function cylinder(base: V3, axis: V3, length: number, r = HULL_RADIUS): Cylinder {
  return { a: base, b: add(base, scale(axis, length)), r };
}

/**
 * Launch mount centres (Pad 1 ENU, horizontal): from the pads' positions, placed exactly as the
 * pad model is built (scripts/export-geometry.ts: flat east / north offsets from Pad 1's mount).
 */
export const MOUNTS: [number, number][] = [0, 1].map(mountAt);
/** Half-width of the launch table on top of a mount, m. */
const MOUNT_HALF = 14;

/** Whether a point (pad ENU) is over one of the launch mounts. */
export function onLaunchMount(p: V3): boolean {
  return MOUNTS.some(([e, n]) => Math.hypot(p[0] - e, p[1] - n) < MOUNT_HALF);
}

/** Tower lattice centres (Pad 1 ENU, horizontal), Pad 1 then Pad 2. */
export const TOWERS: [number, number][] = MOUNTS.map(([e, n], i) => {
  const t = (i === 0 ? PAD : PAD2).tower;
  return [e + t.e, n + t.n];
});

/**
 * The line across the gap between a pad's arms (pad ENU, horizontal unit): square to the line
 * from the tower to the mount. Catch pins / catch fittings must point along it to land on the
 * rails.
 */
export function catchGap(pad: number): V3 {
  const [me, mn] = MOUNTS[pad];
  const [te, tn] = TOWERS[pad];
  const l = Math.hypot(me - te, mn - tn);
  return [-(mn - tn) / l, (me - te) / l, 0];
}

/** A pad's arms' gap direction (catchGap), turned with the arms when they're swung round the tower (slewDeg, + counter-clockwise from above). */
export function catchGapSwung(pad: number, slewDeg: number): V3 {
  const g = catchGap(pad);
  const a = (clampSlew(slewDeg) * Math.PI) / 180;
  return [g[0] * Math.cos(a) - g[1] * Math.sin(a), g[0] * Math.sin(a) + g[1] * Math.cos(a), 0];
}

/** Away from a pad's tower, across its mount (pad ENU, horizontal unit). */
export function awayFromTower(pad: number): V3 {
  const [me, mn] = MOUNTS[pad];
  const [te, tn] = TOWERS[pad];
  const l = Math.hypot(me - te, mn - tn);
  return [(me - te) / l, (mn - tn) / l, 0];
}

/**
 * Each pad's arms shut over its mount, in plan (pad ENU): per arm, its hinge, the unit direction
 * of its line out from the hinge, and the unit normal from that line toward the vehicle. The
 * line passes ARM_LINE from the mount's centre, on the hinge's own side of it.
 */
const ARM_LINES = PAD_COLLIDERS.map((p, pad) => {
  const [me, mn] = mountAt(pad);
  const centre = HINGES[pad];
  const lines = {} as Record<ArmSide, { h: [number, number]; d: [number, number]; n: [number, number] }>;
  for (const side of ['L', 'R'] as const) {
    const at = placeColumns([[0, 0, 0, 0]], p.carriage.pos, yawOf(p.carriage.rot), 0, 0, p.hinges[side]);
    const h: [number, number] = [at[0], at[1]];
    const w = [me - h[0], mn - h[1]];
    const dist = Math.hypot(w[0], w[1]);
    // (A hinge left of the line from the carriage to the mount has its arm pass left of the vehicle.)
    const left = (me - centre[0]) * (h[1] - centre[1]) - (mn - centre[1]) * (h[0] - centre[0]) > 0 ? 1 : -1;
    const a = Math.atan2(w[1], w[0]) + left * Math.asin(Math.min(1, ARM_LINE / dist));
    const d: [number, number] = [Math.cos(a), Math.sin(a)];
    lines[side] = { h, d, n: left > 0 ? [d[1], -d[0]] : [-d[1], d[0]] };
  }
  return lines;
});

/**
 * Where the arms hold a vehicle (pad ENU, horizontal) with both swung by `slewDeg` (armSwing):
 * the point ARM_LINE from each arm's line, between them. The launch mount's centre at 0.
 */
export function catchPoint(pad: number, slewDeg: number): [number, number] {
  const [me, mn] = MOUNTS[pad];
  if (slewDeg === 0) return [me, mn];
  const a = (clampSlew(slewDeg) * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const { L, R } = ARM_LINES[pad];
  // (Each line turned about its own hinge: n . (p - h) = ARM_LINE for both.)
  const nl = [L.n[0] * c - L.n[1] * s, L.n[0] * s + L.n[1] * c];
  const nr = [R.n[0] * c - R.n[1] * s, R.n[0] * s + R.n[1] * c];
  const kl = ARM_LINE + nl[0] * L.h[0] + nl[1] * L.h[1];
  const kr = ARM_LINE + nr[0] * R.h[0] + nr[1] * R.h[1];
  const det = nl[0] * nr[1] - nl[1] * nr[0];
  return [(kl * nr[1] - kr * nl[1]) / det, (nl[0] * kr - nr[0] * kl) / det];
}

/**
 * The transport stand beside each mount: where the arms, swung as far as they go to the one side
 * (+: counter-clockwise from above), set a vehicle down, a ship or a booster (both sit on the
 * same 9 m ring). One a pad: swung as far the other way, the arms are over the mouth of the
 * flame trench, which runs out from under the mount on that side at both pads. Each: its pad,
 * where (pad ENU, horizontal), and which way its trailers lie (rad from east: along the trench,
 * so along the mount's wall beside it).
 */
export const STAND_HEIGHT = 3;
/** Half the width of a stand's top, m: a vehicle's base within this of its middle is on it. */
export const STAND_HALF = 6;
export const STANDS: { pad: number; at: [number, number]; yaw: number }[] = [0, 1].map((pad) => ({
  pad,
  at: catchPoint(pad, ARMS.maxSlewDeg),
  yaw: ((pad === 0 ? PAD : PAD2).trench.axisDeg * Math.PI) / 180,
}));

/** Height of what's under a point (pad ENU) near the pads: a launch mount, a transport stand, or the ground (0). */
export function surfaceUnder(p: V3): number {
  if (onLaunchMount(p)) return PAD.mountHeight;
  return STANDS.some((s) => Math.hypot(p[0] - s.at[0], p[1] - s.at[1]) < STAND_HALF) ? STAND_HEIGHT : 0;
}
