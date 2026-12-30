// Planning the way home (shipReturn.ts flies the plan): which burns, when, and for which pass over the
// target, for the propellant there is.

import { DEG, MU } from './constants';
import { atmosphere } from './atmosphere';
import { airRelativeVelocity, ecefToEnuMatrix, ecefToGeodetic, eciToEcef, geodeticToEcef } from './frames';
import { orbitApsides } from './guidance';
import { type V3, add, clamp, cross, dot, mat3Vec, norm, normalize, scale, sub } from './math';
import { orbitalFrame, predictTrajectory, propagate } from './trajectory';
import { type Vehicle, stageDry } from './vehicle';
import { workingEngines } from './engineFaults';
import { type PlannedBurn, type ReturnPlan, type ReturnTarget, greatCircleKm } from './shipReturnTarget';
import { GULF_PLAN_MODEL, PLAN_MODEL, SHIP_ENTRY_MODEL, SHORT_MODEL, entryAim, isGulf } from './shipEntryModel';


/** The ship's sea-level Raptors that still work (the landing's engines; three unless one is out). */
export const rslWorking = (ship: Vehicle) => Math.max(1, workingEngines(ship, 0, (ring) => ring === 0));
/** How far the entry guidance can move the landing point, so how close the plan must get, km. */
const PLAN_ACCEPT_KM = 120;
/** Deorbit burn size to start the search from, m/s (retrograde). */
const DEORBIT_DV = 110;
/**
 * Phasing burn (prograde m/s, + raises the orbit): a slightly different period moves where the
 * ground track crosses the target's latitude, by ~100 km an orbit per 100 m/s. Sized from a trial
 * one of this size.
 */
const PHASING_TRIAL = 30;
/** Orbit insertion (from a path that won't reach a high enough apoapsis): only above this, m, this soon, s. */
const INSERT_MIN_ALT = 140e3;
const INSERT_LEAD = 90;
/** Passes this far off (km) are worth phasing onto. */
const PHASING_REACH_KM = 2500;
/** Largest phasing burn, m/s. */
export const PHASING_MAX = 300;
/** ... holding a mission's parking orbit: about 35 km up or down on the far side, m/s. */
export const PARK_PHASING_MAX = 10;
/** How far ahead to look for a pass to phase onto, s. */
const PHASING_WINDOW = 36 * 3600;
/** An orbit this eccentric (apoapsis - periapsis, m) is brought down to one this much above its periapsis first. */
const ECCENTRIC = 600e3;
const ECCENTRIC_TO = 200e3;
/** Perigee that counts as a stable parking orbit, m. */
const PARK_PERIGEE = 150e3;
/** How far ahead to look for a pass, s. */
const SEARCH_WINDOW = 26 * 3600;

/**
 * Propellant kept for the landing beyond the header tanks, kg: the flip and landing burn and the
 * slow final descent onto the arms take more than the headers hold.
 */
export const LANDING_MARGIN_PROP = 25e3;
/** Venting rate for propellant it won't need, kg/s. */
export const VENT_RATE = 40e3;

/** Delta-v the ship can spend on maneuvers: its main-tank propellant (the landing's is kept). */
export function maneuverDeltaV(ship: Vehicle): number {
  const s = ship.stages[0];
  const header = (s.def.header?.mass ?? s.def.reserve) + LANDING_MARGIN_PROP;
  const dry = stageDry(s);
  const vac = ship.engines.find((e) => e.place.ring === 1)?.place.type;
  const isp = vac ? vac.ispVac : 370;
  const m0 = dry + s.prop;
  const m1 = dry + Math.min(s.prop, header);
  return m0 > m1 ? isp * 9.80665 * Math.log(m0 / m1) : 0;
}

/**
 * Plan the way to the target from the ship's state now: which burns, when, how big, and whether
 * the propellant covers them.
 */
export function planReturn(
  ship: Vehicle,
  t: number,
  mass: number,
  target: ReturnTarget,
  options = true,
  keepPass?: number,
  /** Largest phasing burn, m/s (a mission holding its parking orbit allows only a trim). */
  phaseMax = PHASING_MAX,
): ReturnPlan {
  // Planned for the ship as it will be: propellant it won't need is vented before the first burn
  // (a full ship falls much harder). A first guess, then again for what the plan needs.
  const st = ship.stages[0];
  const vac = ship.engines.find((e) => e.place.ring === 1)?.place.type;
  const isp = (vac ? vac.ispVac : 370) * 9.80665;
  const reserve = (st.def.header?.mass ?? st.def.reserve) + LANDING_MARGIN_PROP;
  const base = stageDry(st) + reserve;
  const lightFor = (dv: number) => Math.min(mass, base * Math.exp((1.15 * dv + 30) / isp));
  let m = lightFor(2500);
  let p = planReturnAt(ship, t, m, target, options, keepPass, phaseMax);
  if (p.ok) {
    const m2 = lightFor(p.dvNeeded);
    if (Math.abs(m2 - m) > 0.05 * m) {
      m = m2;
      const p2 = planReturnAt(ship, t, m, target, options, keepPass, phaseMax);
      if (p2.ok) p = p2;
    }
  }
  return p;
}

function planReturnAt(
  ship: Vehicle,
  t: number,
  mass: number,
  target: ReturnTarget,
  /** Consider a phasing burn first (not when re-planning a deorbit burn already lined up). */
  options = true,
  /**
   * Re-planning a deorbit burn already lined up for this time: keep to that pass if it's still
   * within the entry's reach (a little over the planning limit is fine: better than a day more).
   */
  keepPass?: number,
  phaseMax = PHASING_MAX,
): ReturnPlan {
  // (The Gulf approach is planned as it will be flown: banked right all the way, to its aim point.)
  const gulf = isGulf(target);
  const goal = entryAim(target);
  const planModel = gulf ? GULF_PLAN_MODEL : PLAN_MODEL;
  const dvAvailable = maneuverDeltaV(ship);
  const land = (r: V3, v: V3, t0: number, burn?: { t: number; dv: V3 }, model = planModel) => {
    const p = predictTrajectory('plan', r, v, t0, model, mass, burn);
    return p.impact ? { lat: p.impact.lat, lon: p.impact.lon, t: t0 + p.impact.dt, ecef: p.impact.ecef } : null;
  };
  const fail = (reason: string, dvNeeded = 0): ReturnPlan => ({ ok: false, reason, burns: [], landing: null, missKm: Infinity, dvNeeded, dvAvailable });

  // Already coming down with the target inside its reach (between the longest glide, lift up,
  // and the shortest, lift banked well over): the entry guidance takes it from here.
  const aps = orbitApsides(ship.r, ship.v);
  if (aps.perigee < 90e3 && gulf) {
    const mid = land(ship.r, ship.v, t);
    if (mid && greatCircleKm(mid, goal) < PLAN_ACCEPT_KM) return { ok: true, burns: [], landing: mid, missKm: greatCircleKm(mid, goal), dvNeeded: 0, dvAvailable };
  } else if (aps.perigee < 90e3) {
    const far = land(ship.r, ship.v, t, undefined, SHIP_ENTRY_MODEL);
    const near = land(ship.r, ship.v, t, undefined, SHORT_MODEL);
    if (far && near) {
      const g = geodeticToEcef(goal.lat * DEG, goal.lon * DEG, 0);
      const seg = sub(far.ecef, near.ecef);
      const len = norm(seg);
      const along = len > 1 ? dot(sub(g, near.ecef), seg) / (len * len) : 0;
      const across = norm(sub(sub(g, near.ecef), scale(seg, along))) / 1000;
      if (along > -0.05 && along < 1.05 && across < PLAN_ACCEPT_KM) {
        const mid = land(ship.r, ship.v, t);
        return { ok: true, burns: [], landing: mid, missKm: across, dvNeeded: 0, dvAvailable };
      }
    }
  }

  // Otherwise, by way of an orbit, or (coming down) one burn now that aims the fall at the target:
  // whichever gets it home soonest for the fuel.
  const orbit = viaOrbit();
  if (aps.perigee >= 90e3 || !options) return orbit;
  const direct = directPlan(ship, t, mass, goal, dvAvailable, land);
  if (!direct) return orbit;
  const cost = (p: ReturnPlan) => (p.landing!.t - t) / 3600 + p.dvNeeded / 100 + p.missKm / 60;
  if (direct.ok && (!orbit.ok || cost(direct) < cost(orbit))) return direct;
  if (orbit.ok) return orbit;
  return direct.ok ? direct : { ...orbit, reason: `${orbit.reason}; ${direct.reason}` };

  function viaOrbit(): ReturnPlan {
    // Otherwise: a parking orbit first if it isn't in one, then a deorbit burn over a pass. If no
    // pass comes soon, a phasing burn first (a slightly higher or lower orbit: its period shifts
    // where the ground track crosses the target's latitude, orbit by orbit).
    let r = ship.r;
    let v = ship.v;
    let t1 = t;
    // circ: the first burn's horizontal speed change (dv, on top of the horizontal speed there),
    // and the velocity it starts from (so any vertical speed is taken out as well).
    let circ: { t: number; dv: number; label: PlannedBurn['label']; vReal: V3 } | null = null;
    const climbing = dot(ship.v, ship.r) > 0;
    const alt = norm(ship.r) - 6.371e6;
    if (aps.perigee < PARK_PERIGEE) {
      // Climbing to a high enough apoapsis: coast up to it, then prograde to a circular orbit there.
      // Otherwise (already coming down, or topping out low), an orbit insertion burn now, if it's
      // high enough to orbit where it is.
      const atApo = climbing && aps.apogee >= PARK_PERIGEE + 20e3;
      if (!atApo && alt < INSERT_MIN_ALT) {
        return fail(`too low for an orbit (${Math.round(alt / 1000)} km, apoapsis ${Math.round(aps.apogee / 1000)} km) and the target is out of reach from this path`);
      }
      const tApo = atApo ? timeToApoapsis(r, v, t, mass) : t + INSERT_LEAD;
      if (tApo === null) return fail('no apoapsis ahead to circularise at');
      const at = propagate(r, v, t, tApo, { dragArea: 0 }, mass);
      const rn = norm(at.r);
      const vCirc = Math.sqrt(MU / rn);
      const vh = norm(sub(at.v, scale(normalize(at.r), dot(at.v, normalize(at.r)))));
      circ = { t: tApo, dv: vCirc - vh, label: atApo ? 'circularize' : 'orbit insertion', vReal: at.v };
      r = at.r;
      v = scale(normalize(sub(at.v, scale(normalize(at.r), dot(at.v, normalize(at.r))))), vh);
      t1 = tApo;
    } else if (aps.apogee - aps.perigee > ECCENTRIC && options) {
      // A long, eccentric orbit: its landings fall wherever its periapsis is, not where the burn
      // puts them. Lower the apoapsis at periapsis first (retrograde), to a near-circular orbit.
      const tPeri = timeToPeriapsis(r, v, t, mass);
      if (tPeri === null) return fail('no periapsis ahead to lower the orbit at');
      const at = propagate(r, v, t, tPeri, { dragArea: 0 }, mass);
      const rp = norm(at.r);
      const a = rp + ECCENTRIC_TO / 2; // (apoapsis ECCENTRIC_TO above the periapsis)
      const vWant = Math.sqrt(MU * (2 / rp - 1 / a));
      const vh = norm(sub(at.v, scale(normalize(at.r), dot(at.v, normalize(at.r)))));
      circ = { t: tPeri, dv: vWant - vh, label: 'lower orbit', vReal: at.v };
      r = at.r;
      v = scale(normalize(sub(at.v, scale(normalize(at.r), dot(at.v, normalize(at.r))))), vh);
      t1 = tPeri;
    } else {
      // Already in orbit: any phasing burn a couple of minutes from now.
      t1 = options ? t + 120 : t;
      const at = propagate(r, v, t, t1, { dragArea: 0 }, mass);
      r = at.r;
      v = at.v;
    }
    // The first burn as flown (ECI), with a phasing change on top.
    const firstBurn = (phase: number): V3 => (circ ? sub(scale(normalize(v), norm(v) + circ.dv + phase), circ.vReal) : scale(normalize(v), phase));
    const circCost = circ ? norm(firstBurn(0)) : 0;
    if (circ && circCost + DEORBIT_DV > dvAvailable) {
      const dvNeeded = circCost + DEORBIT_DV;
      return fail(`needs ${Math.round(dvNeeded)} m/s (${circ.label} ${Math.round(circCost)} + deorbit) but only ${Math.round(dvAvailable)} m/s is left above the landing reserve`, dvNeeded);
    }
    // (Re-planning a deorbit burn that's close: it may be only a minute or two away.)
    const earliest = options || circ ? t1 + 300 : t + 60;

    // Options: straight to the first pass the deorbit burn reaches; or a phasing burn at t1 (on
    // top of any circularisation) sized to put a later pass right over the target. The quickest
    // home wins, counting each 100 m/s spent as an hour.
    const pro = orbitalFrame(r, v).pro;
    const orbitWith = (phase: number): V3 | null => {
      const vAfter = add(v, scale(pro, phase + (circ?.dv ?? 0)));
      if ((circ || phase) && orbitApsides(r, vAfter).perigee < PARK_PERIGEE - 10e3) return null;
      return vAfter;
    };
    type Option = PassResult & { phase: number; cost: number };
    let best: Option | null = null;
    let closest: PassResult | null = null;
    const consider = (res: PassResult | null, phase: number) => {
      if (!res) return;
      if (!closest || res.miss < closest.miss) closest = res;
      const dv = norm(firstBurn(phase)) + res.dv;
      if (res.miss > PLAN_ACCEPT_KM * (keepPass !== undefined ? 1.5 : 1) || dv > dvAvailable) return;
      // (Time home, plus fuel, plus how much the entry will have to steer: a near miss is safer.)
      const cost = (res.landing.t - t) / 3600 + dv / 100 + res.miss / 60;
      if (!best || cost < best.cost) best = { ...res, phase, cost };
    };
    const v0 = orbitWith(0)!;
    const track0 = groundPasses(r, v0, t1, t1 + SEARCH_WINDOW, mass, goal);
    consider(firstPass(track0, mass, goal, earliest, land, keepPass), 0);
    if (options) {
      // How each pass's offset from the target moves with the phasing burn (a trial one), then,
      // pass by pass, the burn that zeroes it (a secant step or two).
      const trial = orbitWith(PHASING_TRIAL);
      const track1 = trial ? groundPasses(r, trial, t1, t1 + PHASING_WINDOW + 3600, mass, goal, PHASING_REACH_KM) : null;
      const wide = track1 ? groundPasses(r, v0, t1, t1 + PHASING_WINDOW, mass, goal, PHASING_REACH_KM) : null;
      for (const p0 of wide ? wide.passes : []) {
        if (p0.t < earliest + 600) continue;
        const sofar = best as Option | null;
        if (sofar && p0.t > sofar.landing.t) break;
        let [xa, ya] = [0, p0.offset];
        const p1 = matchPass(track1!, p0.t, 1800);
        if (!p1) continue;
        let [xb, yb] = [PHASING_TRIAL, p1.offset];
        // (The pass comes a little later on a higher orbit: where to look for it.)
        const tPer = (p1.t - p0.t) / PHASING_TRIAL;
        let found: { phase: number; track: Track; pass: Pass } | null = null;
        for (let k = 0; k < 3; k++) {
          if (Math.abs(yb - ya) < 1e-3) break;
          const x = xb - (yb * (xb - xa)) / (yb - ya);
          if (!Number.isFinite(x) || Math.abs(x) > phaseMax) break;
          const vx = orbitWith(x);
          if (!vx || norm(firstBurn(x)) + 50 > dvAvailable) break;
          const tAt = p0.t + tPer * x;
          const tr = groundPasses(r, vx, t1, tAt + 3600, mass, goal, PHASING_REACH_KM);
          const px = matchPass(tr, tAt, 1200);
          if (!px) break;
          found = { phase: x, track: tr, pass: px };
          if (Math.abs(px.offset) < PLAN_ACCEPT_KM / 3) break;
          [xa, ya, xb, yb] = [xb, yb, x, px.offset];
        }
        if (found) consider(refinePass(found.track, found.pass, mass, goal, earliest, land), found.phase);
      }
    }
    if (!best) {
      const c = closest as PassResult | null;
      if (c && c.miss <= PLAN_ACCEPT_KM) {
        const dvNeeded = circCost + c.dv;
        return fail(`needs ${Math.round(dvNeeded)} m/s but only ${Math.round(dvAvailable)} m/s is left above the landing reserve`, dvNeeded);
      }
      return fail(c ? `no pass in the next day comes within reach (best misses by ${Math.round(c.miss)} km)` : 'no pass over the target in the next day');
    }
    const b = best as Option;
    const burns: PlannedBurn[] = [];
    if (circ || b.phase) {
      // (In the frame of the velocity it starts from: prograde, normal, radial.)
      const f = orbitalFrame(r, circ ? circ.vReal : v);
      const d = firstBurn(b.phase);
      burns.push({ label: circ ? circ.label : 'phasing', t: t1, dv: [dot(d, f.pro), dot(d, f.nrm), dot(d, f.rad)] });
    }
    burns.push({ label: 'deorbit', t: b.t, dv: [-b.dv, 0, 0] });
    const dvNeeded = burns.reduce((a, x) => a + norm(x.dv), 0);
    return { ok: true, burns, landing: b.landing, missKm: b.miss, dvNeeded, dvAvailable };
  }
}

/**
 * Largest dynamic pressure a planned fall may reach (the ship breaks up at LIMITS.shipQ, 40 kPa;
 * an entry from orbit peaks around 19 kPa, a fall from high up, however slow at the top, ~30), Pa.
 */
export const ENTRY_Q_MAX = 32e3;
/**
 * Altitudes an entry burn (slowing a steep fall) may be centred on, on the way down, m. Higher is
 * cooler, but gravity speeds it up again before the thick air; lower takes less.
 */
export const ENTRY_BURN_ALTS = [100e3, 80e3, 65e3];
/** The entry burn as flown: from this altitude on the way down, until this one, m. */
export const ENTRY_BURN_START = 110e3;
export const ENTRY_BURN_SETTLED = 50e3;
export const ENTRY_BURN_END = 15e3;
/** Planned entry burns get this much extra (gravity: the burn is finite, not the planned impulse). */
const ENTRY_BURN_MARGIN = 1.35;

/**
 * The single burn onto the target from a path that's coming down, with an entry burn as well if
 * the fall would be too steep and fast for the airframe (a straight-up flight falling back):
 * the smallest entry burn that keeps the fall inside the limit.
 */
function directPlan(
  ship: Vehicle,
  t: number,
  mass: number,
  goal: { lat: number; lon: number },
  dvAvailable: number,
  land: (r: V3, v: V3, t0: number, burn?: { t: number; dv: V3 }) => { lat: number; lon: number; t: number; ecef: V3 } | null,
): ReturnPlan | null {
  const tryWith = (entryDv: number, alt: number) => {
    const p = directBurn(ship, t, mass, goal, dvAvailable, land, entryDv, alt);
    if (!p || !p.after) return { p, q: Infinity };
    return { p, q: peakQ(p.after.r, p.after.v, p.after.t, mass) };
  };
  const good = (r: ReturnType<typeof tryWith>) => !!r.p?.ok && r.q <= ENTRY_Q_MAX;
  const first = tryWith(0, 0);
  if (!first.p || first.q <= ENTRY_Q_MAX) return first.p;
  // Too hard a fall: for each burn altitude, the smallest entry burn that softens it enough
  // (doubling, then halving the interval); the cheapest wins.
  let best: ReturnPlan | null = null;
  for (const alt of ENTRY_BURN_ALTS) {
    let lo = 0;
    let hi = 250;
    let found: ReturnType<typeof tryWith> | null = null;
    for (; hi <= 4000; hi *= 2) {
      const r = tryWith(hi, alt);
      if (good(r)) {
        found = r;
        break;
      }
      if (!r.p || r.p.dvNeeded > dvAvailable * 1.5) break;
      lo = hi;
    }
    if (!found) continue;
    for (let i = 0; i < 4; i++) {
      const mid = (lo + hi) / 2;
      const r = tryWith(mid, alt);
      if (good(r)) {
        found = r;
        hi = mid;
      } else lo = mid;
    }
    if (!best || found.p!.dvNeeded < best.dvNeeded) best = found.p;
  }
  if (!best) {
    return { ...first.p, ok: false, reason: `the fall from here would be too steep for the ship (${Math.round(first.q / 1000)} kPa) and there isn't the propellant to slow it` };
  }
  return best;
}

/** Coasting (with drag) from this state: where and when it comes down through `alt`, or null. */
export function entryBurnPoint(r: V3, v: V3, t: number, mass: number, alt: number): { r: V3; v: V3; t: number } | null {
  let [rr, vv, tt] = [r, v, t];
  let hPrev = ecefToGeodetic(eciToEcef(rr, tt)).h;
  for (let i = 0; i < 2000; i++) {
    const nx = propagate(rr, vv, tt, tt + 5, PLAN_MODEL, mass, 5);
    const h = ecefToGeodetic(eciToEcef(nx.r, tt + 5)).h;
    if (h <= alt && hPrev > alt) {
      const f = (hPrev - alt) / Math.max(1e-6, hPrev - h);
      return { r: add(rr, scale(sub(nx.r, rr), f)), v: add(vv, scale(sub(nx.v, vv), f)), t: tt + 5 * f };
    }
    if (h < alt && hPrev < alt && i === 0) return null; // (already below it)
    [rr, vv, tt, hPrev] = [nx.r, nx.v, tt + 5, h];
  }
  return null;
}

/** Highest dynamic pressure on the fall from this state (gliding as planned), Pa. */
export function peakQ(r: V3, v: V3, t: number, mass: number): number {
  let [rr, vv, tt] = [r, v, t];
  let q = 0;
  for (let i = 0; i < 3000; i++) {
    const h = ecefToGeodetic(eciToEcef(rr, tt)).h;
    if (h < 15e3) break;
    const dt = h > 100e3 ? 5 : 1;
    const rho = atmosphere(h).rho;
    const s = norm(airRelativeVelocity(rr, vv));
    q = Math.max(q, 0.5 * rho * s * s);
    const nx = propagate(rr, vv, tt, tt + dt, PLAN_MODEL, mass, dt);
    [rr, vv, tt] = [nx.r, nx.v, tt + dt];
  }
  return q;
}

/** Most the aim of a direct burn may be off and still count, km (the entry steers out the rest). */
const DIRECT_ACCEPT_KM = 30;
/** A direct burn lights this long after the command (time to turn to it), s. */
const DIRECT_LEAD = 60;

/**
 * Coming down (not in orbit): the single burn, a minute from now, that puts the fall onto the
 * target. Newton steps on the landing point (east / north of the target) against the burn
 * (prograde, normal, radial), each the smallest change that zeroes the miss; null if the
 * current path doesn't come down at all.
 */
function directBurn(
  ship: Vehicle,
  t: number,
  mass: number,
  goal: { lat: number; lon: number },
  dvAvailable: number,
  land: (r: V3, v: V3, t0: number, burn?: { t: number; dv: V3 }) => { lat: number; lon: number; t: number; ecef: V3 } | null,
  /** An entry burn this size (retrograde, m/s) on the way down, centred on this altitude (m). */
  entryDv = 0,
  entryAlt = ENTRY_BURN_ALTS[0],
): (ReturnPlan & { after?: { r: V3; v: V3; t: number } }) | null {
  const tb = t + DIRECT_LEAD;
  const at = propagate(ship.r, ship.v, t, tb, { dragArea: 0 }, mass);
  const f = orbitalFrame(at.r, at.v);
  const g = geodeticToEcef(goal.lat * DEG, goal.lon * DEG, 0);
  const R = ecefToEnuMatrix(goal.lat * DEG, goal.lon * DEG);
  const toEci = (d: V3): V3 => add(add(scale(f.pro, d[0]), scale(f.nrm, d[1])), scale(f.rad, d[2]));
  // The fall after the burn (and the entry burn, if any), and where it lands.
  const fallOf = (d: V3) => {
    const v1 = add(at.v, toEci(d));
    if (!entryDv) return { r: at.r, v: v1, t: tb, tEntry: null as number | null };
    const e = entryBurnPoint(at.r, v1, tb, mass, entryAlt);
    if (!e) return null;
    return { r: e.r, v: add(e.v, scale(normalize(airRelativeVelocity(e.r, e.v)), -entryDv)), t: e.t, tEntry: e.t };
  };
  const missOf = (d: V3) => {
    const s = fallOf(d);
    const l = s && land(s.r, s.v, s.t);
    if (!s || !l) return null;
    const e = mat3Vec(R, sub(l.ecef, g));
    return { e: [e[0], e[1]] as [number, number], l, s };
  };
  let dv: V3 = [0, 0, 0];
  let cur = missOf(dv);
  if (!cur) return null;
  for (let it = 0; it < 8 && Math.hypot(...cur.e) > 2e3; it++) {
    // Sensitivities (m of landing point per m/s), by finite differences.
    const J: number[][] = [[], []];
    for (let k = 0; k < 3; k++) {
      const d: V3 = [...dv];
      d[k] += 5;
      const m = missOf(d);
      if (!m) return null;
      J[0][k] = (m.e[0] - cur.e[0]) / 5;
      J[1][k] = (m.e[1] - cur.e[1]) / 5;
    }
    // Smallest step that zeroes the miss (least norm), at most 150 m/s at a time.
    const a = J[0][0] ** 2 + J[0][1] ** 2 + J[0][2] ** 2;
    const b = J[0][0] * J[1][0] + J[0][1] * J[1][1] + J[0][2] * J[1][2];
    const c = J[1][0] ** 2 + J[1][1] ** 2 + J[1][2] ** 2;
    const det = a * c - b * b;
    if (Math.abs(det) < 1e-9) break;
    const [mx, my] = [-cur.e[0], -cur.e[1]];
    const y0 = (c * mx - b * my) / det;
    const y1 = (-b * mx + a * my) / det;
    let step: V3 = [0, 1, 2].map((k) => J[0][k] * y0 + J[1][k] * y1) as V3;
    if (norm(step) > 150) step = scale(step, 150 / norm(step));
    // Halve the step until it helps (the landing point isn't linear in the burn far off).
    let next = null;
    for (let h = 0; h < 5; h++) {
      const cand = add(dv, step);
      const m = missOf(cand);
      if (m && Math.hypot(...m.e) < Math.hypot(...cur.e)) {
        next = { dv: cand, m };
        break;
      }
      step = scale(step, 0.5);
    }
    if (!next) break;
    dv = next.dv;
    cur = next.m;
    if (norm(dv) > dvAvailable * 1.5) break;
  }
  const missKm = Math.hypot(...cur.e) / 1000;
  const dvNeeded = norm(dv) + entryDv * ENTRY_BURN_MARGIN;
  const burns: PlannedBurn[] = [{ label: 'targeting', t: tb, dv }];
  if (entryDv && cur.s.tEntry !== null) burns.push({ label: 'entry burn', t: cur.s.tEntry, dv: [-entryDv * ENTRY_BURN_MARGIN, 0, 0], alt: entryAlt });
  const plan = { ok: true, burns, landing: cur.l, missKm, dvNeeded, dvAvailable, after: { r: cur.s.r, v: cur.s.v, t: cur.s.t } };
  if (missKm > DIRECT_ACCEPT_KM) return { ...plan, ok: false, reason: `no single burn from this path reaches it (best misses by ${Math.round(missKm)} km)` };
  if (dvNeeded > dvAvailable) return { ...plan, ok: false, reason: `a burn onto it needs ${Math.round(dvNeeded)} m/s but only ${Math.round(dvAvailable)} m/s is left above the landing reserve` };
  return plan;
}

interface PassResult {
  /** Deorbit burn time (sim time) and size (retrograde, m/s). */
  t: number;
  dv: number;
  miss: number;
  landing: { lat: number; lon: number; t: number };
}

type LandFn = (r: V3, v: V3, t0: number, burn?: { t: number; dv: V3 }) => { lat: number; lon: number; t: number } | null;

interface Pass {
  /** Index into the track's states, and time. */
  i: number;
  t: number;
  /** The target's distance from the ground track there, km: + to the left of the track. */
  offset: number;
}

interface Track {
  t1: number;
  states: { t: number; r: V3; v: V3; lat: number; lon: number }[];
  passes: Pass[];
}

const TRACK_STEP = 30;

/** Orbit states from t1 to `until`, and the passes over the target (closest approaches of the ground track). */
function groundPasses(r: V3, v: V3, t1: number, until: number, mass: number, goal: { lat: number; lon: number }, reachKm = 900): Track {
  const states: Track['states'] = [];
  let sr = r;
  let sv = v;
  for (let tt = t1; tt < until; tt += TRACK_STEP) {
    const g = ecefToGeodetic(eciToEcef(sr, tt));
    states.push({ t: tt, r: sr, v: sv, lat: g.lat / DEG, lon: g.lon / DEG });
    const nx = propagate(sr, sv, tt, tt + TRACK_STEP, { dragArea: 0 }, mass, 30);
    sr = nx.r;
    sv = nx.v;
  }
  const km = states.map((s) => greatCircleKm(s, goal));
  const gE = geodeticToEcef(goal.lat * DEG, goal.lon * DEG, 0);
  const passes: Pass[] = [];
  for (let i = 1; i < states.length - 1; i++) {
    if (!(km[i] <= km[i - 1] && km[i] < km[i + 1] && km[i] < reachKm)) continue;
    // Which side: the target against the track's direction there (Earth-fixed).
    const a = eciToEcef(states[i - 1].r, states[i - 1].t);
    const b = eciToEcef(states[i + 1].r, states[i + 1].t);
    const p = eciToEcef(states[i].r, states[i].t);
    const left = cross(normalize(p), normalize(sub(b, a)));
    passes.push({ i, t: states[i].t, offset: km[i] * Math.sign(dot(sub(gE, p), left) || 1) });
  }
  return { t1, states, passes };
}

/** The pass in `track` nearest in time to t (the same pass on a slightly different orbit). */
function matchPass(track: Track, t: number, within: number): Pass | null {
  let best: Pass | null = null;
  for (const p of track.passes) if (Math.abs(p.t - t) < within && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
  return best;
}

/** The first pass that a retrograde deorbit burn brings within the entry's reach, or the closest there is. */
function firstPass(track: Track, mass: number, goal: { lat: number; lon: number }, earliest: number, land: LandFn, keepPass?: number): PassResult | null {
  let best: PassResult | null = null;
  // (Keeping to a pass: the one whose deorbit burn falls nearest that time first.)
  const passes = keepPass === undefined ? track.passes : [...track.passes].sort((a, b) => Math.abs(a.t - 1800 - keepPass) - Math.abs(b.t - 1800 - keepPass));
  if (keepPass !== undefined) {
    const kept = passes[0] ? refinePass(track, passes[0], mass, goal, earliest, land) : null;
    if (kept && kept.miss < PLAN_ACCEPT_KM * 1.5) return kept;
  }
  for (const p of track.passes) {
    const cur = refinePass(track, p, mass, goal, earliest, land);
    if (!cur) continue;
    if (!best || cur.miss < best.miss) best = cur;
    if (cur.miss < PLAN_ACCEPT_KM) break;
  }
  return best;
}

/** The deorbit burn (time and size) that brings the ship down closest to the target on this pass. */
function refinePass(track: Track, pass: Pass, mass: number, goal: { lat: number; lon: number }, earliest: number, land: LandFn): PassResult | null {
  const { states, t1 } = track;
  if (pass.t - earliest < 600) return null;
  const retro = (s: { r: V3; v: V3 }, dv: number) => scale(orbitalFrame(s.r, s.v).pro, -dv);
  const stateAt = (tt: number) => {
    const i = Math.max(0, Math.min(states.length - 1, Math.floor((tt - t1) / TRACK_STEP)));
    const s = states[i];
    return tt > s.t ? { ...propagate(s.r, s.v, s.t, tt, { dragArea: 0 }, mass, 30), t: tt } : { r: s.r, v: s.v, t: s.t };
  };
  const evalAt = (tt: number, d: number) => {
    const s = stateAt(tt);
    const l = land(s.r, s.v, s.t, { t: s.t, dv: retro(s, d) });
    return l ? { miss: greatCircleKm(l, goal), l } : null;
  };
  // A burn that brings it down around the pass: the smallest of a few sizes that brings it down
  // at all there, its timing slid until the landing falls at the pass (on an eccentric orbit,
  // how long the fall takes depends on where the burn is).
  let tb = 0;
  let dv = 0;
  let cur: ReturnType<typeof evalAt> = null;
  for (const d of [DEORBIT_DV, 180, 260]) {
    let tt = Math.max(earliest, pass.t - 1800);
    let e = evalAt(tt, d);
    for (let k = 0; k < 4 && e; k++) {
      const shift = pass.t - e.l.t;
      if (Math.abs(shift) < 20) break;
      tt = Math.max(earliest, tt + shift);
      e = evalAt(tt, d);
    }
    if (e) {
      [tb, dv, cur] = [tt, d, e];
      break;
    }
  }
  if (!cur) return null;
  // Refine: burn time (along track) then size, three times, by shrinking scans.
  for (const [span, n] of [[300, 12], [60, 12], [12, 12]] as const) {
    for (let k = -n; k <= n; k++) {
      const tt = tb + (span * k) / n;
      if (tt < earliest) continue;
      const e = evalAt(tt, dv);
      if (e && e.miss < cur.miss) {
        cur = e;
        tb = tt;
      }
    }
    for (const dd of [-30, -15, -7, -3, 3, 7, 15, 30].map((x) => (x * span) / 300)) {
      const d2 = clamp(dv + dd, 50, 300);
      const e = evalAt(tb, d2);
      if (e && e.miss < cur.miss) {
        cur = e;
        dv = d2;
      }
    }
  }
  return { t: tb, dv, miss: cur.miss, landing: cur.l };
}

/** Next apoapsis time (sim time), by coasting along the orbit; null if it's falling in first. */
function timeToApoapsis(r: V3, v: V3, t: number, mass: number): number | null {
  let rr = r;
  let vv = v;
  let tt = t;
  for (let i = 0; i < 400; i++) {
    const radial = dot(vv, rr) / norm(rr);
    if (radial <= 0 && i > 0) return tt;
    if (norm(rr) < 6.371e6 + 120e3 && radial < 0) return null;
    const nx = propagate(rr, vv, tt, tt + 15, { dragArea: 0 }, mass, 15);
    const radial2 = dot(nx.v, nx.r) / norm(nx.r);
    if (radial > 0 && radial2 <= 0) {
      // Interpolate the zero crossing.
      return tt + (15 * radial) / (radial - radial2);
    }
    rr = nx.r;
    vv = nx.v;
    tt += 15;
  }
  return null;
}

/** Next periapsis time (sim time): where the radial speed turns from falling to climbing. */
function timeToPeriapsis(r: V3, v: V3, t: number, mass: number): number | null {
  let rr = r;
  let vv = v;
  let tt = t;
  for (let i = 0; i < 2000; i++) {
    const radial = dot(vv, rr) / norm(rr);
    const nx = propagate(rr, vv, tt, tt + 15, { dragArea: 0 }, mass, 15);
    const radial2 = dot(nx.v, nx.r) / norm(nx.r);
    if (radial < 0 && radial2 >= 0) return tt + (15 * -radial) / (radial2 - radial);
    rr = nx.r;
    vv = nx.v;
    tt += 15;
  }
  return null;
}

export function fmt(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
}

/** "deorbit" -> "deorbit burn" (an "entry burn" stays as it is). */
export function burnName(label: string): string {
  return label.endsWith('burn') ? label : `${label} burn`;
}
