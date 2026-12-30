// Starship's own way home, on command, from wherever it is: back to a launch tower to be caught
// by the chopsticks (like the booster), or to a point in the ocean. The autopilot plans and flies
// the whole thing:
//
//   plan         what it takes: none (already falling toward the target), or a deorbit burn timed
//                for a pass over the target (searching the next day's orbits), after a
//                circularisation burn at apoapsis (from a suborbital path) or a burn at periapsis
//                lowering a long eccentric orbit. When no pass comes soon, a phasing burn first:
//                a slightly higher orbit's period moves where the ground track crosses the
//                target's latitude, sized per pass to put one right over it; the quickest way
//                home for the fuel wins. Refuses if the propellant or the orbit can't do it.
//   vent         propellant beyond what the burns and the landing need goes overboard (a heavy
//                ship comes in hotter).
//   burns        each flown as a maneuver node on the vacuum engines, warping on rails between.
//   entry        belly-first at 60 deg angle of attack, steering by banking the lift: a
//                predictor-corrector re-plans the landing point every second, choosing how far to
//                bank (less lift up = shorter range) and which way (bank reversals keep the
//                crossrange inside a narrowing deadband), like the Space Shuttle's entry guidance.
//                Or, to a Starbase tower by the approach round over the Gulf (TowerApproach, as
//                Flight 15's was published): banked right all the way, gently at first and hard
//                in a final turn, steering by the bank and the pitch together (guideGulf).
//   bellyflop    subsonic: nose toward the target, pitching the belly to glide there.
//   flip, burn   to the target: a splashdown on it, or a hover beside the tower with the whole
//                ship above the arms, then down onto them by its catch pins (one engine: three
//                can't throttle low enough to hover a nearly empty ship).
//
// All positions near the pads are in Pad 1's ENU frame (padFrame.ts).

import { SHIP_CATCH_PIN } from './config/starshipV3';
import { DEG, PAD } from './constants';
import { applyControl } from './control';
import type { Aux } from './dynamics';
import { engineThrust, throttleForThrust } from './engine';
import { airRelativeVelocity, ecefToEci, ecefToEnuMatrix, ecefToGeodetic, eciToEcef, geodeticToEcef, localBasisEci } from './frames';
import { type V3, add, clamp, cross, dot, mat3Transpose, mat3Vec, norm, normalize, qrot, scale, sub } from './math';
import { MOUNTS, TOWERS, awayFromTower, catchGapSwung, catchPoint } from './padCollision';
import { eciDirToPad, eciToPad, eciVelToPad, padDirToEci, padToEci } from './padFrame';
import { entryAlpha, entryAttitude, heatFlux } from './shipReentry';
import type { Simulation } from './simulation';
import { ARMS, type TowerArms } from './tower';
import { type EntryModel, predictTrajectory } from './trajectory';
import { type Vehicle, setThrottle, stageDry } from './vehicle';
import { workingEngines } from './engineFaults';
import { type ReturnPhase, type ReturnPlan, type ReturnTarget, greatCircleKm, targetLatLon } from './shipReturnTarget';
import {
  ENTRY_MAX_PITCH_UP, type EntryProfile, GULF_BANK, GULF_BANK_LEFT, GULF_BANK_RIGHT, GULF_GUIDE_MIN, GULF_UP,
  TURN_BANK, TURN_BANK_LEFT, TURN_BANK_MOST, TURN_BANK_RIGHT, TURN_LATE_EXTRA, TURN_LATE_SPEED, TURN_SPEED,
  TURN_UP, entryAim, entryAlphaFlown, entryControl, entryModel, gulfPlanProfile, isGulf, profileModel,
  turnBankAt,
} from './shipEntryModel';
import {
  ENTRY_BURN_ALTS, ENTRY_BURN_END, ENTRY_BURN_SETTLED, ENTRY_BURN_START, ENTRY_Q_MAX, LANDING_MARGIN_PROP,
  PARK_PHASING_MAX, PHASING_MAX, VENT_RATE, burnName, entryBurnPoint, fmt, peakQ, planReturn, rslWorking,
} from './shipReturnPlan';

export { type PlannedBurn, type ReturnPhase, type ReturnPlan, type ReturnTarget, type TowerApproach, greatCircleKm, targetLatLon } from './shipReturnTarget';
export { type EntryProfile, SHIP_ENTRY_MODEL, entryAlphaFlown, entryModel, profileModel } from './shipEntryModel';
export { maneuverDeltaV, planReturn } from './shipReturnPlan';


/** Height of the catch fittings' undersides (what rests on the rails) above the ship's base, m. */
export { SHIP_CATCH_PIN };
/** Belly-flop glide steering: largest nose-down (toward the target) / nose-up tilt from flat, rad. */
const GLIDE_TILT = 18 * DEG;
/** Belly-flop: largest nose-up tilt past flat, to brake, rad. */
const GLIDE_BRAKE = 6 * DEG;
/** The most it noses down to glide while still far (over ~4 km) from the aim point, rad. */
const GLIDE_TILT_FAR = 35 * DEG;
/** Flip and burn starts around here above the target surface (base height), m. */
const FLIP_HEIGHT = 1300;
/** Into the belly-flop by this height (m) even if still supersonic: a steep fall gets low fast. */
const BELLYFLOP_BY = 15e3;
/** Handed back below this height (m above the target) upright or burning, it goes straight to the landing burn. */
const LANDING_TAKEOVER_HEIGHT = 8000;
/** Tower approach: hover with the ship's base this far above the arms' rails, m. */
const HOVER_CLEAR = 6;
/** The catch pins must be within this of the catch point to close the arms / be caught, m. */
const CAPTURE_RADIUS = 2.5;
/** The deorbit burn is planned again this long before it starts, s. */
const TOUCH_UP_AHEAD = 600;
/** Most the hovering ship leans beside the arms (more swings its base into them). */
const TERMINAL_NEAR_TILT = 5 * DEG;
/** How far forward the flip carries the ship (m): the belly-flop aims this far short. */
const FLIP_THROW = 230;
/** Tower: only this close to the catch point (m) may it come down beside the tower to the hover. */
const APPROACH_OFF = 12;
/** Catch pins (body +-z) this far round from the line across the arms' gap: the arms close / the pins still land on the rails. */
const PIN_ROLL_CLOSE = 4 * DEG;
const PIN_ROLL_CATCH = 8 * DEG;
/** Largest landing-burn lean from vertical, rad. */
const LANDING_TILT = 25 * DEG;
/** Tower approach: moving sideways anywhere but the staging point, keep the ship's base this high (above the tower's top), m. */
const TRANSIT_BASE = 175;
/** Largest lean in the final hover beside the tower, rad. */
const TERMINAL_TILT = 15 * DEG;
const ALPHA_BELLYFLOP = 88 * DEG;
/** How fast the belly-flopping ship yaws its glide heading round, rad/s. */
const GLIDE_TURN_RATE = 8 * DEG;

/** Guides the ship home. */
export class ShipReturn {
  phase: ReturnPhase = 'coast';
  plan: ReturnPlan;
  /** What the guidance is doing now, for the HUD. */
  status = '';
  /** Predicted landing point (latest guidance prediction) and its miss, km. */
  predicted: { lat: number; lon: number; missKm: number } | null = null;
  private burnIndex = 0;
  /** Which planned burn is next. */
  get burnIndexNow(): number {
    return this.burnIndex;
  }
  private touchedUp = false;
  /**
   * Sim time the autopilot next has something to do while it waits for a burn (the deorbit
   * burn's touch-up, ten minutes ahead of it), or null: time warp comes off rails for it, then
   * carries on.
   */
  get actAt(): number | null {
    if (this.phase !== 'burn' || this.burning || this.touchedUp || this.plan.burns[this.burnIndex]?.label !== 'deorbit') return null;
    const node = this.sim.node;
    const snap = this.sim.nodeSnapshot();
    return node && snap ? node.node.t - snap.burnTime / 2 - (TOUCH_UP_AHEAD - 1) : null;
  }
  private burning = false;
  private bank = 0;
  private bankSign = 1;
  private nextGuide = 0;
  /** When the bank last reversed (sim time). */
  private reversedAt = -Infinity;
  /** Pitched up from the entry attitude (rad), to shed energy (entryControl). */
  private alphaUp = 0;
  /** The Gulf approach's profile as flown now (the bank and pitch it holds, then the turn as planned; in the turn, as flown). */
  private gulfProfile(): EntryProfile {
    const bank = this.bank * this.bankSign;
    if (this.phase !== 'entry') return gulfPlanProfile;
    const turning = norm(airRelativeVelocity(this.ship.r, this.ship.v)) < TURN_SPEED;
    return turning ? { bank, alphaUp: this.alphaUp, turnBank: bank, turnUp: this.alphaUp } : { bank, alphaUp: this.alphaUp, turnBank: TURN_BANK, turnUp: TURN_UP };
  }
  /**
   * The entry as this autopilot is flying it or means to (for the map's predicted path), or null
   * past it: the Gulf approach's whole curve from before the deorbit burn on; otherwise the
   * glide at the bank and pitch-up held now.
   */
  get entryModelNow(): EntryModel | null {
    if (isGulf(this.target)) return ['burn', 'coast', 'entry'].includes(this.phase) ? profileModel(this.gulfProfile()) : null;
    return this.phase === 'entry' ? entryModel(this.bank, this.alphaUp) : null;
  }
  private heading: V3 | null = null;
  private oneEngine = false;
  /** A burn paused, swung off its direction (it resumes once back on it). */
  private offLine = false;
  /** Sea-level engines lit in the landing burn / hover. */
  private lit = 3;
  /** Belly-flop glide heading (ECI, horizontal), turned gradually. */
  private glideHeading: V3 | null = null;
  /** Integral of the hover's position error, m s. */
  private intOff = [0, 0];
  private closing = false;
  private lastPin: V3 | null = null;
  private pinVel: V3 = [0, 0, 0];
  /** How far the catch pins are rolled off the line across the arms' gap, rad. */
  private rollErr = 0;
  /** The flight's milestones already logged (entry interface, peak heating, ...), and the peak heat flux so far. */
  private milestones = new Set<string>();
  private peakHeat = 0;
  private venting = false;
  private vented = 0;
  private ventLeft = 0;
  /** Entry burn: the fall ahead's peak dynamic pressure (predicted), and when next to predict it. */
  private qAhead = 0;
  private nextQCheck = 0;

  private milestone(key: string, text: string): void {
    if (this.milestones.has(key)) return;
    this.milestones.add(key);
    this.log(text);
  }

  constructor(
    private sim: Simulation,
    private ship: Vehicle,
    public target: ReturnTarget,
    private log: (text: string) => void,
    /** Consider phasing burns (off for a quick check of whether no burn is needed at all). */
    phasing = true,
  ) {
    const mass = sim.aux.get(ship.id)?.mp.mass ?? 2e5;
    // (A mission flying a set parking orbit, like Flight 15's, keeps to it: only a small phasing trim.)
    const phaseMax = sim.parkingAlt !== null ? PARK_PHASING_MAX : PHASING_MAX;
    this.plan = planReturn(ship, sim.t, mass, target, phasing, undefined, phaseMax);
    if (!this.plan.ok && target.kind === 'tower' && target.approach === 'gulf') {
      // (No pass the Gulf approach reaches: the plain one, straight in, if that has one.)
      const plain: ReturnTarget = { kind: 'tower', pad: target.pad, slew: target.slew };
      const p = planReturn(ship, sim.t, mass, plain, phasing, undefined, phaseMax);
      if (p.ok) {
        log(`Return: no pass for the approach over the Gulf (${this.plan.reason}); coming straight in`);
        this.target = plain;
        this.plan = p;
      }
    }
    if (!this.plan.ok) {
      this.phase = 'lost';
      this.status = `Can't return: ${this.plan.reason}`;
      log(this.status);
      return;
    }
    const where = target.kind === 'tower' ? `Pad ${target.pad + 1} tower${isGulf(this.target) ? ', round over the Gulf' : ''}` : 'the ocean target';
    const burns = this.plan.burns.map((b) => `${b.label} ${norm(b.dv).toFixed(0)} m/s`).join(', ');
    log(`Return to ${where} planned: ${burns || 'no burn needed'} (${Math.round(this.plan.dvNeeded)} of ${Math.round(this.plan.dvAvailable)} m/s)`);
    this.phase = this.plan.burns.length ? 'burn' : 'coast';
    this.setNode();
  }

  private get arms(): TowerArms | null {
    return this.target.kind === 'tower' ? this.sim.towers[this.target.pad] : null;
  }

  /**
   * The frame the end of the flight is flown in: Pad 1's ENU frame for a tower (the arms and
   * collision model live there), ENU at the target point for an ocean landing. Returns the
   * target point in it and converters.
   */
  private frame(): { target: V3; pos: (r: V3) => V3; vel: (r: V3, v: V3) => V3; dir: (d: V3) => V3; dirIn: (d: V3) => V3 } {
    const t = this.sim.t;
    if (this.target.kind === 'tower') {
      const [e, n] = catchPoint(this.target.pad, this.target.slew ?? 0);
      return { target: [e, n, 0], pos: (r) => eciToPad(r, t), vel: (r, v) => eciVelToPad(r, v, t), dir: (d) => padDirToEci(d, t), dirIn: (d) => eciDirToPad(d, t) };
    }
    const lat = this.target.lat * DEG;
    const lon = this.target.lon * DEG;
    const origin = geodeticToEcef(lat, lon, 0);
    const R = ecefToEnuMatrix(lat, lon);
    const Rt = mat3Transpose(R);
    return {
      target: [0, 0, 0],
      pos: (r) => mat3Vec(R, sub(eciToEcef(r, t), origin)),
      vel: (r, v) => mat3Vec(R, eciToEcef(airRelativeVelocity(r, v), t)),
      dir: (d) => ecefToEci(mat3Vec(Rt, d), t),
      dirIn: (d) => mat3Vec(R, eciToEcef(d, t)),
    };
  }

  /** Re-plan the remaining burns from the state now (keeping the target). */
  private replan(ship: Vehicle, aux: Aux): void {
    const b = this.plan.burns[this.burnIndex];
    const p = planReturn(ship, this.sim.t, aux.mp.mass, this.target, false, b?.label === 'deorbit' ? b.t : undefined);
    if (!p.ok || !p.burns.length) {
      if (!p.ok) this.log(`Return: re-plan failed (${p.reason}), keeping the old plan`);
      return;
    }
    const done = this.plan.burns.slice(0, this.burnIndex);
    this.plan = { ...p, burns: [...done, ...p.burns.filter((b) => b.label === 'deorbit')] };
    const d = this.plan.burns[this.burnIndex];
    if (d) this.log(`Return: re-planned deorbit ${Math.abs(d.dv[0]).toFixed(0)} m/s, predicted miss ${p.missKm.toFixed(0)} km`);
  }

  private setNode(): void {
    const b = this.plan.burns[this.burnIndex];
    // (An entry burn is flown closed-loop, not to a node.)
    this.sim.setNode(b && b.label !== 'entry burn' ? { vehicle: this.ship.id, t: b.t, dv: b.dv } : null);
    this.burning = false;
  }

  /**
   * The entry burn, flown closed-loop: coming down below ENTRY_BURN_START, engines-first on all six
   * engines whenever the fall ahead (predicted every half second) would load the airframe close to
   * ENTRY_Q_MAX, until that's comfortably below it; then the entry as usual.
   */
  private flyEntryBurn(ship: Vehicle, aux: Aux, dt: number, vHat: V3, vz: number): void {
    const t = this.sim.t;
    const retro = scale(vHat, -1);
    applyControl(ship, aux, retro, dt);
    this.sim.waitUntil = null;
    if (t >= this.nextQCheck) {
      this.nextQCheck = t + 0.5;
      this.qAhead = peakQ(ship.r, ship.v, t, aux.mp.mass);
    }
    const s = ship.stages[0];
    const reserve = (s.def.header?.mass ?? s.def.reserve) + LANDING_MARGIN_PROP * 0.5;
    const aligned = dot(normalize(qx(ship)), retro) > Math.cos(10 * DEG);
    // (Nearly stopped: retrograde means nothing any more.)
    const speed = norm(airRelativeVelocity(ship.r, ship.v));
    const inWindow = vz < 0 && aux.geo.h < ENTRY_BURN_START;
    if (!this.burning && inWindow && aligned && this.qAhead > ENTRY_Q_MAX * 0.75 && s.prop > reserve) {
      this.burning = true;
      this.milestone('entryBurn', `Entry burn startup (${(aux.geo.h / 1000).toFixed(0)} km, ${(norm(airRelativeVelocity(ship.r, ship.v)) * 3.6).toFixed(0)} km/h)`);
    } else if (this.burning && (this.qAhead < ENTRY_Q_MAX * 0.6 || s.prop <= reserve || speed < 150)) {
      this.burning = false;
    }
    setThrottle(ship, 'ship', this.burning ? 1 : 0);
    this.status = !inWindow
      ? `entry burn below ${(ENTRY_BURN_START / 1000).toFixed(0)} km on the way down (${(aux.geo.h / 1000).toFixed(0)} km)`
      : `entry burn${this.burning ? '' : ' (holding)'}: fall ahead peaks at ${(this.qAhead / 1000).toFixed(0)} kPa`;
    // Done once the fall ahead is soft enough (well down, so gravity won't speed it up much again),
    // or too low to go on.
    // (Engines-first, it falls much faster than belly-first, as the prediction assumes: once it
    // needn't burn, it turns belly-first for the entry.)
    if (vz < 0 && (aux.geo.h < ENTRY_BURN_END || (!this.burning && aux.geo.h < ENTRY_BURN_SETTLED && this.qAhead < ENTRY_Q_MAX * 0.75))) {
      this.burning = false;
      setThrottle(ship, 'ship', 0);
      this.burnIndex++;
      this.phase = 'coast';
      this.log(`Return: entry burn complete (fall ahead peaks at ${(this.qAhead / 1000).toFixed(0)} kPa)`);
    }
  }

  /**
   * The player flew the ship for a while and hands it back: pick up from the state it's in now.
   * Low down, upright or already burning, that's the landing burn (whatever phase it was in);
   * before the deorbit burn, re-plan the burns for the orbit it's on now.
   */
  resume(ship: Vehicle, aux: Aux): void {
    this.lastPin = null;
    this.pinVel = [0, 0, 0];
    this.intOff = [0, 0];
    const lit = ship.engines.filter((e) => e.place.ring === 0 && e.throttle > 0.05).length;
    this.lit = lit || 3;
    const t = this.sim.t;
    const { u: up } = localBasisEci(aux.geo, t);
    const upright = dot(normalize(qx(ship)), up) > Math.cos(45 * DEG);
    const hAbove = aux.geo.h - this.surfaceHeight();
    const descending = ['entry', 'bellyflop', 'flip', 'landing', 'terminal'].includes(this.phase);
    // (Only down low: in the entry the ship flies nose-high, belly-first at 60 deg to the flow,
    // which from its attitude alone looks "upright"; handed back up there, it carries on with
    // the entry rather than lighting up for a landing burn 100 km too early.)
    const low = hAbove < LANDING_TAKEOVER_HEIGHT;
    if (descending && this.phase !== 'terminal' && low && (upright || lit > 0 || hAbove < FLIP_HEIGHT)) {
      this.phase = upright ? 'landing' : 'flip';
      setThrottle(ship, 'ship', 1, (ring) => ring === 0);
    } else if (this.phase === 'burn') {
      this.replan(ship, aux);
    }
    this.log(`Return: autopilot back in control (${this.phase})`);
  }

  cancel(): void {
    if (this.phase === 'burn') this.sim.setNode(null);
    setThrottle(this.ship, 'ship', 0);
    this.sim.waitUntil = null;
  }

  update(ship: Vehicle, aux: Aux, dt: number): void {
    const t = this.sim.t;
    const { u: up } = localBasisEci(aux.geo, t);
    const vAir = airRelativeVelocity(ship.r, ship.v);
    const speed = norm(vAir);
    const vHat = speed > 1 ? scale(vAir, 1 / speed) : scale(up, -1);
    const vz = dot(vAir, up);
    const vh = sub(vAir, scale(up, vz));
    if (norm(vh) > 20) this.heading = normalize(vh);
    const heading = this.heading ?? normalize(cross(up, [0, 0, 1]));
    const axis = normalize(qx(ship));
    const xBase = ship.stages[0].def.xBase;
    const baseHeight = aux.geo.h - (aux.mp.xcg - xBase) * dot(axis, up);

    // The flight's milestones, as the plain entry profile logs them.
    if (aux.geo.h < 100e3 && vz < 0) this.milestone('entry', 'Entry interface (100 km)');
    const heat = heatFlux(aux.rho, speed);
    if (heat > this.peakHeat) this.peakHeat = heat;
    else if (this.peakHeat > 1e5 && heat < 0.9 * this.peakHeat) {
      this.milestone('peakHeat', `Peak heating ~${(this.peakHeat / 1e4).toFixed(0)} W/cm² at ${(aux.geo.h / 1000).toFixed(0)} km`);
    }
    if (this.phase === 'entry' && aux.q > 1e3) this.milestone('flaps', 'Flaps active');

    switch (this.phase) {
      case 'burn': {
        // Propellant beyond what the burns and the landing need goes overboard while it waits for
        // the first burn: a heavy ship comes in hotter (and the plan is re-made for the lighter
        // ship after the burn).
        const venting = this.burnIndex === 0 && !this.burning && this.ventExcess(ship, dt);
        if (venting) this.sim.waitUntil = null;
        if (this.plan.burns[this.burnIndex]?.label === 'entry burn') {
          this.flyEntryBurn(ship, aux, dt, vHat, vz);
          break;
        }
        // Fly the planned maneuver nodes on the vacuum engines.
        const node = this.sim.node;
        const snap = this.sim.nodeSnapshot();
        if (!node || !snap) {
          // This burn is done.
          setThrottle(ship, 'ship', 0);
          this.burnIndex++;
          if (this.burnIndex < this.plan.burns.length) {
            // Re-plan what's left from the orbit it actually reached (small differences grow over
            // the hours to the pass); an entry burn is just re-timed for the path it's now on.
            if (this.plan.burns[this.burnIndex].label === 'entry burn') this.retimeEntryBurn(ship, aux);
            else this.replan(ship, aux);
            this.setNode();
          } else {
            this.phase = 'coast';
            this.sim.waitUntil = null;
            this.log('Return: burns complete, coasting to entry');
          }
          break;
        }
        const dir = this.sim.pilot.maneuverDir ?? axis;
        // (Waiting for a burn while the Starlinks go out: the ship holds the deployment attitude
        // instead, and turns to the burn once they're clear; the burn waits for that.)
        const hold = this.burning ? null : this.sim.bay?.hold;
        if (hold) applyControl(ship, aux, hold.nose, dt, undefined, hold.bodyZ);
        else applyControl(ship, aux, dir, dt);
        const start = node.node.t - snap.burnTime / 2;
        const aligned = dot(axis, dir) > Math.cos(3 * DEG);
        if (!this.burning && t >= start && aligned) {
          this.burning = true;
          this.sim.waitUntil = null;
        }
        if (this.burning) {
          // Taper near the end so the cutoff lands on the plan.
          const thr = snap.remaining < 5 ? 0.4 : 1;
          // On the vacuum engines. They don't gimbal: with one out, the other two push off-centre,
          // so the sea-level engines light too and steer it. Swung well off the burn direction,
          // it holds off until it's back.
          const vacOut = workingEngines(ship, 0, (ring) => ring === 1) < 3;
          const off = Math.acos(clamp(dot(axis, dir), -1, 1));
          if (off > 15 * DEG) this.offLine = true;
          else if (off < 4 * DEG) this.offLine = false;
          const onLine = !this.offLine;
          setThrottle(ship, 'ship', 0);
          setThrottle(ship, 'ship', onLine ? thr : 0, (ring) => ring === 1 || vacOut);
          this.status = `${burnName(this.plan.burns[this.burnIndex].label)}: ${snap.remaining.toFixed(1)} m/s to go`;
        } else {
          setThrottle(ship, 'ship', 0);
          // One last touch-up of the deorbit burn about ten minutes out.
          const b = this.plan.burns[this.burnIndex];
          if (b.label === 'deorbit' && !this.touchedUp && start - t < TOUCH_UP_AHEAD) {
            this.touchedUp = true;
            this.replan(ship, aux);
            this.setNode();
            break;
          }
          // (A warp ahead runs to ten seconds before the burn, or as long before it as the ship
          // still needs to turn to it: it used to stop a minute out, and eleven minutes out of
          // the deorbit burn for the touch-up, which now happens on the way.)
          const lead = this.sim.burnLead();
          this.sim.waitUntil = !venting && start - t > lead ? start - lead : null;
          this.status = venting
            ? `venting propellant it won't need (${(this.ventLeft / 1000).toFixed(0)} t to go), ${burnName(b.label)} in ${fmt(start - t)}`
            : `${burnName(b.label)} in ${fmt(start - t)}`;
        }
        break;
      }

      case 'coast': {
        // Swing to the entry attitude and wait (on rails if far).
        setThrottle(ship, 'ship', 0);
        const att = entryAttitude(vHat, up, heading, entryAlpha(aux.mach));
        applyControl(ship, aux, att.nose, dt, undefined, att.bodyZ);
        this.sim.waitUntil = aux.geo.h > 160e3 ? t + 3600 : null;
        this.status = `coasting to entry (${(aux.geo.h / 1000).toFixed(0)} km)`;
        if (aux.geo.h < 120e3 && vz < 0) {
          this.phase = 'entry';
          this.sim.waitUntil = null;
          if (isGulf(this.target)) {
            // (As planned, until the guidance's first look.)
            this.bank = Math.abs(GULF_BANK);
            this.bankSign = Math.sign(GULF_BANK) || 1;
            this.alphaUp = GULF_UP;
          }
          this.log('Return: entry guidance active');
        }
        break;
      }

      case 'entry': {
        // Predictor-corrector bank steering.
        if (t >= this.nextGuide) {
          this.nextGuide = t + 1;
          if (isGulf(this.target)) this.guideGulf(ship, aux);
          else this.guideEntry(ship, aux);
        }
        const steer = this.bank * this.bankSign;
        const flown = isGulf(this.target) && speed < TURN_SPEED ? turnBankAt(steer, speed) : steer;
        const att = entryAttitude(vHat, up, heading, entryAlphaFlown(aux.mach, this.alphaUp), flown);
        applyControl(ship, aux, att.nose, dt, undefined, att.bodyZ);
        if ((aux.mach < 1 && aux.geo.h < 30e3) || aux.geo.h < BELLYFLOP_BY) {
          this.phase = 'bellyflop';
          this.milestone('subsonic', `${aux.mach < 1 ? 'Subsonic: belly-flop' : 'Belly-flop'} at ${(speed * 3.6).toFixed(0)} km/h`);
          this.log(`Return: belly-flop, ${this.distanceToTargetKm(aux).toFixed(1)} km to go`);
          // The tower swings its ship QD arm back out of the way for the catch.
          const arms = this.arms;
          if (arms && !arms.qdStowed) {
            arms.stowQd(true);
            this.log(`Pad ${(this.target as { pad: number }).pad + 1} ship QD arm swinging clear`);
          }
          // And brings its arms round to face the launch mount (they may have been swung aside).
          arms?.command({ slew: (this.target as { slew?: number }).slew ?? 0 });
        }
        break;
      }

      case 'bellyflop': {
        // Nose toward the target; pitch the flat-falling body to glide there.
        const fr = this.frame();
        const tgt = fr.target;
        const pos = fr.pos(ship.r);
        const vel = fr.vel(ship.r, ship.v);
        // Aim short: the flip's thrust (along the nose as it swings up) carries it forward.
        const hd0 = fr.dirIn(this.glideHeading ?? heading);
        const hn = Math.hypot(hd0[0], hd0[1]) || 1;
        const toT: V3 = [tgt[0] - (hd0[0] / hn) * FLIP_THROW - pos[0], tgt[1] - (hd0[1] / hn) * FLIP_THROW - pos[1], 0];
        const dist = Math.hypot(toT[0], toT[1]);
        const hAbove = baseHeight - this.surfaceHeight();
        const tGo = Math.max(5, (hAbove - FLIP_HEIGHT) / Math.max(20, -vel[2]));
        // Horizontal acceleration (both axes) to arrive over the target by the flip: the nose
        // points along it and tilts down by as much as it needs (never gliding backwards: past
        // flat the falling body goes unstable). Falling flat, drag takes the horizontal speed
        // off by itself (decaying with a time constant ~ speed / g): it coasts that far
        // regardless, and stops; the glide only has to make up the rest. (Taken as a plain
        // "arrive stopped" law, a fast hand-off a few km out asked for a hard brake, nosed away
        // from the target, and fell short.) x1.6: the glide answers slowly.
        const aH: V3 = [0, 0, 0];
        const tau = clamp(Math.hypot(vel[0], vel[1], vel[2]) / 9.8, 5, 60);
        const decay = 1 - Math.exp(-tGo / tau);
        const reach = tau * Math.max(1, tGo - tau * decay);
        for (const i of [0, 1] as const) aH[i] = (1.6 * (toT[i] - vel[i] * tau * decay)) / reach;
        // Heading: toward the target (turned gradually: a belly-flopping ship yaws slowly).
        // Nose along the acceleration it needs (to arrive over the aim point, stopped, by the
        // flip), not straight at the aim point: a belly-flopping ship pushes itself along its nose, so pointing at
        // the target never takes out a sideways drift. Kept within 60 deg of the target's direction.
        let wantDir = this.glideHeading ?? heading;
        if (dist > 20) {
          const gx = aH[0];
          const gy = aH[1];
          const aT = Math.atan2(toT[1], toT[0]);
          const aG = Math.hypot(gx, gy) > 1 ? Math.atan2(gy, gx) : aT;
          let d = aG - aT;
          d = Math.atan2(Math.sin(d), Math.cos(d));
          const a = aT + clamp(d, -60 * DEG, 60 * DEG);
          wantDir = normalize(fr.dir([Math.cos(a), Math.sin(a), 0]));
        }
        this.glideHeading = turnToward(this.glideHeading ?? heading, wantDir, up, GLIDE_TURN_RATE * dt);
        // Along the heading: nose down to speed toward it, flat (or a touch nose up) to let drag
        // brake it; it can't turn round to brake. Level out approaching the flip.
        const hd = fr.dirIn(this.glideHeading);
        const aAlong = aH[0] * hd[0] + aH[1] * hd[1];
        const level = clamp((hAbove - FLIP_HEIGHT) / 250, 0, 1);
        // (Steeper while still far off: a hand-off a couple of km to the side, from low and fast,
        // is more than the gentle glide can make up.)
        const tiltMax = GLIDE_TILT + (GLIDE_TILT_FAR - GLIDE_TILT) * clamp((dist - 1500) / 2500, 0, 1);
        const tilt = level * clamp(Math.atan2(aAlong, 9.8), -GLIDE_BRAKE, tiltMax);
        const att = glideAttitude(vHat, this.glideHeading, Math.PI / 2 - ALPHA_BELLYFLOP + tilt);
        applyControl(ship, aux, att.nose, dt, undefined, att.bodyZ);
        this.status = `belly-flop: ${(dist / 1000).toFixed(2)} km to target, ${(hAbove / 1000).toFixed(1)} km up`;
        if (this.shouldFlip(ship, aux, hAbove, -vel[2], Math.hypot(vel[0], vel[1], vel[2]))) {
          setThrottle(ship, 'ship', 1, (ring) => ring === 0);
          this.phase = 'flip';
          this.milestone('flip', `Landing flip and burn (${(hAbove / 1000).toFixed(2)} km, ${(speed * 3.6).toFixed(0)} km/h)`);
          this.log(`Return: flip and landing burn (${(hAbove / 1000).toFixed(2)} km up, ${(dist / 1000).toFixed(2)} km out)`);
        }
        break;
      }

      case 'flip':
      case 'landing':
      case 'terminal':
        this.landingBurn(ship, aux, dt, axis, up, baseHeight);
        break;

      default:
        setThrottle(ship, 'ship', 0);
        applyControl(ship, aux, null, dt);
        break;
    }
  }

  /**
   * Vent main-tank propellant beyond what the planned burns (with margin) and the landing need,
   * a step at a time; true while venting.
   */
  private ventExcess(ship: Vehicle, dt: number): boolean {
    const s = ship.stages[0];
    const vac = ship.engines.find((e) => e.place.ring === 1)?.place.type;
    const isp = (vac ? vac.ispVac : 370) * 9.80665;
    const dvLeft = this.plan.burns.slice(this.burnIndex).reduce((a, b) => a + norm(b.dv), 0);
    const reserve = (s.def.header?.mass ?? s.def.reserve) + LANDING_MARGIN_PROP;
    const mEnd = stageDry(s) + reserve;
    const keep = reserve + mEnd * (Math.exp((1.15 * dvLeft + 30) / isp) - 1);
    const excess = s.prop - keep;
    if (excess <= 0 || (!this.venting && excess < 5e3)) {
      if (this.venting) {
        this.venting = false;
        this.log(`Return: venting complete (${(this.vented / 1000).toFixed(0)} t overboard)`);
      }
      return false;
    }
    if (!this.venting) {
      this.venting = true;
      this.log(`Return: venting ${(excess / 1000).toFixed(0)} t of propellant it won't need (a lighter ship comes in cooler)`);
    }
    const d = Math.min(excess, VENT_RATE * dt);
    s.prop -= d;
    ship.ventUntil = this.sim.t + 0.3;
    this.vented += d;
    this.ventLeft = excess - d;
    return true;
  }

  /** Put the planned entry burn where the ship now crosses the entry burn altitude. */
  private retimeEntryBurn(ship: Vehicle, aux: Aux): void {
    const b = this.plan.burns[this.burnIndex];
    const e = entryBurnPoint(ship.r, ship.v, this.sim.t, aux.mp.mass, b.alt ?? ENTRY_BURN_ALTS[0]);
    if (e) this.plan.burns[this.burnIndex] = { ...b, t: e.t };
  }

  /** Height (above the ellipsoid) of the surface it's coming down on: the pad's ground, or the sea. */
  private surfaceHeight(): number {
    return this.target.kind === 'ocean' ? 0 : PAD.groundAlt;
  }

  private distanceToTargetKm(aux: Aux): number {
    return greatCircleKm({ lat: aux.geo.lat / DEG, lon: aux.geo.lon / DEG }, targetLatLon(this.target));
  }

  /**
   * One predictor-corrector cycle. Range: how far to bank (the vertical part of the lift, lift x
   * cos(bank), sets the range; predicted with that alone, since reversals cancel the sideways
   * part). Crossrange: the target's distance from the current flight plane; bank toward its
   * side, reversing when it outgrows a deadband. The sideways part of the lift swings the
   * crossrange steadily one way then the other, so the deadband is how far it swings: it starts
   * at ~23 km and narrows smoothly as the ship slows (and the target gets closer), so the track
   * weaves in shallow S-turns that tighten onto the target. (No sooner than 20 s apart: each
   * reversal is a roll of the whole ship.)
   */
  private guideEntry(ship: Vehicle, aux: Aux): void {
    const goal = targetLatLon(this.target);
    const goalEcef = geodeticToEcef(goal.lat * DEG, goal.lon * DEG, 0);
    const predict = (x: number) => {
      const c = entryControl(x);
      const p = predictTrajectory('guide', ship.r, ship.v, this.sim.t, entryModel(c.bank, c.alphaUp), aux.mp.mass);
      if (!p.impact || p.points.length < 3) return null;
      const P = p.impact.ecef;
      const prev = p.points[Math.max(0, p.points.length - 6)];
      const upP = normalize(P);
      let fwd = sub(P, prev);
      fwd = normalize(sub(fwd, scale(upP, dot(fwd, upP))));
      return { down: dot(sub(goalEcef, P), fwd), lat: p.impact.lat, lon: p.impact.lon };
    };
    // Range: bisection on the range control (more bank, then more pitch-up, shorter).
    const full = predict(0);
    let at = full;
    if (full && full.down > 0) {
      // Even full lift up falls short: fly lift up (the most range there is).
      this.bank = 0;
      this.alphaUp = 0;
    } else {
      let lo = 0;
      let hi = 3;
      for (let i = 0; i < 9; i++) {
        const mid = (lo + hi) / 2;
        const f = predict(mid);
        if (!f) break;
        if (f.down > 0) hi = mid;
        else lo = mid;
      }
      const x = (lo + hi) / 2;
      ({ bank: this.bank, alphaUp: this.alphaUp } = entryControl(x));
      at = predict(x);
    }
    if (!at) return;
    // Crossrange: the target's distance from the flight plane (Earth-relative), + = to the left.
    const t = this.sim.t;
    const rE = eciToEcef(ship.r, t);
    const vE = eciToEcef(airRelativeVelocity(ship.r, ship.v), t);
    const n = normalize(cross(rE, vE));
    const crossKm = Math.asin(clamp(dot(normalize(goalEcef), n), -1, 1)) * 6371;
    const speed = norm(vE);
    const deadband = 1 + 0.003 * speed; // km: ~23 km at orbital speed, ~2 km at 250 m/s
    const want = crossKm >= 0 ? 1 : -1;
    // Late in the entry the range is often sorted and needs little bank, which leaves no lift to
    // take out a crossrange error with: bank at least enough toward the target to fly it out.
    // (Tighter as it slows: the belly-flop that takes over, falling nearly straight down, can only
    // make up a few hundred metres sideways, so the hand-off has to be lined up.)
    const allow = clamp(0.0006 * speed, 0.2, 1);
    if (speed < 3000 && Math.abs(crossKm) > allow) {
      const minBank = Math.min(30 * DEG, (Math.abs(crossKm) - allow) * (speed < 1000 ? 8 : 2) * DEG);
      if (this.bank < minBank) {
        this.bank = minBank;
        if (want !== this.bankSign && Math.abs(crossKm) > 3 * allow) {
          this.bankSign = want;
          this.log(`Return: bank toward the target (${crossKm.toFixed(0)} km crossrange)`);
        }
      }
    }
    if (want !== this.bankSign && Math.abs(crossKm) > deadband && this.bank > 5 * DEG && t - this.reversedAt > 20) {
      this.bankSign = want;
      this.reversedAt = t;
      this.log(`Return: bank reversal (${crossKm.toFixed(0)} km crossrange)`);
    }
    const miss = greatCircleKm(at, goal);
    this.predicted = { lat: at.lat, lon: at.lon, missKm: Math.hypot(miss, crossKm) };
    this.status = `entry: bank ${((this.bank * this.bankSign) / DEG).toFixed(0)} deg${this.alphaUp > 0.5 * DEG ? `, pitched up ${(this.alphaUp / DEG).toFixed(0)} deg` : ''}, ${(at.down / 1000).toFixed(0)} km downrange / ${crossKm.toFixed(0)} km crossrange to go`;
  }

  /**
   * One cycle of the Gulf approach's guidance. Banked right all the way, the ship has no
   * reversals to steer with; it has the bank itself (how hard it turns, and with it how far it
   * goes) and the pitch-up (how far it goes, hardly turning it). Each second the fall ahead is
   * predicted with the two as held (and, before the final turn, that turn as planned), and again
   * with each nudged; from how the landing point moves, the pair that puts it on the aim point
   * (a Newton step, a few degrees at most each cycle). Before the turn the pair is the glide's;
   * from TURN_SPEED on, the turn's own.
   */
  private guideGulf(ship: Vehicle, aux: Aux): void {
    const t = this.sim.t;
    const aim = entryAim(this.target);
    const aimEcef = geodeticToEcef(aim.lat * DEG, aim.lon * DEG, 0);
    const R = ecefToEnuMatrix(aim.lat * DEG, aim.lon * DEG);
    const speed = norm(airRelativeVelocity(ship.r, ship.v));
    const turning = speed < TURN_SPEED;
    /** The landing point's miss (km east, north of the aim point) with this bank and pitch-up from here. */
    const miss = (bank: number, up: number): [number, number] | null => {
      const prof: EntryProfile = turning ? { bank, alphaUp: up, turnBank: bank, turnUp: up } : { bank, alphaUp: up, turnBank: TURN_BANK, turnUp: TURN_UP };
      const p = predictTrajectory('guide', ship.r, ship.v, t, profileModel(prof), aux.mp.mass);
      if (!p.impact) return null;
      const d = mat3Vec(R, sub(p.impact.ecef, aimEcef));
      return [d[0] / 1000, d[1] / 1000];
    };
    let bank = this.bank * this.bankSign;
    let up = this.alphaUp;
    const e0 = miss(bank, up);
    if (!e0) return;
    if (speed > GULF_GUIDE_MIN) {
      // (Late in the turn the bank flown is this one and TURN_LATE_EXTRA: no further than that takes it.)
      const late = speed < TURN_LATE_SPEED ? TURN_BANK_MOST - TURN_LATE_EXTRA : -Math.PI;
      const [lo, hi] = turning ? [Math.max(TURN_BANK_RIGHT, late), TURN_BANK_LEFT] : [GULF_BANK_RIGHT, GULF_BANK_LEFT];
      const db = 2 * DEG;
      const du = up + DEG > ENTRY_MAX_PITCH_UP ? -DEG : DEG;
      const eb = miss(bank + db, up);
      const eu = miss(bank, up + du);
      if (eb && eu) {
        // How the miss moves per radian of each; then the step that takes it out.
        const jb: [number, number] = [(eb[0] - e0[0]) / db, (eb[1] - e0[1]) / db];
        const ju: [number, number] = [(eu[0] - e0[0]) / du, (eu[1] - e0[1]) / du];
        const along = (j: [number, number], e: [number, number]) => {
          const jj = j[0] * j[0] + j[1] * j[1];
          return jj > 1e-6 ? -(j[0] * e[0] + j[1] * e[1]) / jj : 0;
        };
        // (Least squares, lightly damped: where one of the two no longer moves the landing
        // point, the other takes the miss out as far as it can.)
        const bb = jb[0] * jb[0] + jb[1] * jb[1];
        const uu = ju[0] * ju[0] + ju[1] * ju[1];
        const bu = jb[0] * ju[0] + jb[1] * ju[1];
        const damp = 1e-3 * (bb + uu) + 1e-9;
        const det = (bb + damp) * (uu + damp) - bu * bu;
        const rb = -(jb[0] * e0[0] + jb[1] * e0[1]);
        const ru = -(ju[0] * e0[0] + ju[1] * e0[1]);
        const stepB = (rb * (uu + damp) - ru * bu) / det;
        const stepU = (ru * (bb + damp) - rb * bu) / det;
        // Each within its limits and a few degrees a cycle; where one is held, the other does what
        // it can alone (twice round: either may be the one held).
        const maxB = 6 * DEG;
        const maxU = 3 * DEG;
        const held = (b: number) => clamp(bank + clamp(b, -maxB, maxB), lo, hi) - bank;
        const heldU = (u: number) => clamp(up + clamp(u, -maxU, maxU), 0, ENTRY_MAX_PITCH_UP) - up;
        let sb = held(stepB);
        let su = heldU(stepU);
        for (let k = 0; k < 2; k++) {
          if (Math.abs(sb - stepB) > 1e-4) su = heldU(along(ju, [e0[0] + jb[0] * sb, e0[1] + jb[1] * sb]));
          if (Math.abs(su - stepU) > 1e-4) sb = held(along(jb, [e0[0] + ju[0] * su, e0[1] + ju[1] * su]));
        }
        bank += sb;
        up += su;
      }
    }
    if (turning && !this.milestones.has('gulfTurn')) {
      this.milestones.add('gulfTurn');
      // (Into the turn at what was planned for it, unless the glide already banks harder.)
      bank = Math.min(bank, TURN_BANK);
      up = TURN_UP;
      this.log(`Return: final turn, banking ${(-bank / DEG).toFixed(0)} deg right (${this.distanceToTargetKm(aux).toFixed(0)} km to go)`);
    }
    this.bank = Math.abs(bank);
    this.bankSign = bank >= 0 ? 1 : -1;
    this.alphaUp = up;
    const missKm = Math.hypot(e0[0], e0[1]);
    const P = ecefToGeodetic(add(aimEcef, mat3Vec(mat3Transpose(R), [e0[0] * 1000, e0[1] * 1000, 0])));
    this.predicted = { lat: P.lat / DEG, lon: P.lon / DEG, missKm };
    this.status = `entry: bank ${Math.abs(bank / DEG).toFixed(0)} deg ${bank < 0 ? 'right' : 'left'}${up > 0.5 * DEG ? `, pitched up ${(up / DEG).toFixed(0)} deg` : ''}, ${turning ? 'in the final turn, ' : ''}${this.distanceToTargetKm(aux).toFixed(0)} km to go`;
  }

  /**
   * Light the engines when stopping (all of the speed, horizontal too) plus time for the flip
   * needs ~35% of 3 engines.
   */
  private shouldFlip(ship: Vehicle, aux: Aux, hAbove: number, down: number, speed: number): boolean {
    if (down < 10) return false;
    const h = hAbove - this.flipHeight(ship, aux, down, speed);
    return h <= 0 && hAbove < FLIP_HEIGHT * 3 + this.stopHeight();
  }

  /** Height above the surface to start the flip and landing burn at, at this speed. */
  private flipHeight(ship: Vehicle, aux: Aux, down: number, speed: number): number {
    const perEngine = engineThrust(ship.engines[0].place.type, 1, aux.pAmb);
    const aNet = 0.35 * ((rslWorking(ship) * perEngine) / aux.mp.mass);
    return this.stopHeight() + (speed * speed) / (2 * aNet) + down * 5;
  }

  private stopHeight(): number {
    return this.target.kind === 'tower' ? this.hoverBase() : 0;
  }

  /**
   * While the player flies it (falling, engines off): the lowest height (above the surface, m)
   * at which handing back still leaves the autopilot room to flip and make its approach.
   */
  handBackBy(ship: Vehicle, aux: Aux): number | null {
    // (Only once it's falling belly-first: during entry the speed is still bled off by the air.)
    if (this.phase !== 'bellyflop') return null;
    const vAir = airRelativeVelocity(ship.r, ship.v);
    const up = localBasisEci(aux.geo, this.sim.t).u;
    const down = -dot(vAir, up);
    return down > 10 ? this.flipHeight(ship, aux, down, norm(vAir)) : null;
  }

  /**
   * Too low and fast to stop above the tower, and too far off to come down beside it: give up the
   * catch and set down on open ground by the pad instead, where its sideways motion would carry
   * it anyway (pushed clear of the tower and the arms).
   */
  private divert(pos: V3, vel: V3): void {
    const pad = (this.target as { pad: number }).pad;
    const [me, mn] = MOUNTS[pad];
    const tw = TOWERS[pad];
    // Keep-out: the tower and the arms reaching over the mount.
    const c: V3 = [(me + tw[0]) / 2, (mn + tw[1]) / 2, 0];
    const keep = 45 + 40;
    // Where braking sideways at ~4 m/s^2 would stop it: displacement v |v| / (2 a).
    const k = Math.hypot(vel[0], vel[1]) / 8;
    let q: V3 = [pos[0] + vel[0] * k, pos[1] + vel[1] * k, 0];
    const d = Math.hypot(q[0] - c[0], q[1] - c[1]);
    if (d < keep) {
      // Out the far side from the structures (away from the tower if it's right over them).
      const dir: V3 = d > 1 ? [(q[0] - c[0]) / d, (q[1] - c[1]) / d, 0] : awayFromTower(pad);
      q = [c[0] + dir[0] * keep, c[1] + dir[1] * keep, 0];
    }
    this.arms?.command({ angle: ARMS.openDeg });
    const g = ecefToGeodetic(eciToEcef(padToEci(q, this.sim.t), this.sim.t));
    this.target = { kind: 'ground', lat: g.lat / DEG, lon: g.lon / DEG };
    this.log(`Return: too low and fast for the tower approach: diverting to land beside Pad ${pad + 1}`);
  }

  /**
   * Ship base height (above the pad ground) for the hover over the catch point: the whole ship
   * just above the arms' rails (then down between them, wide open, like the booster).
   */
  private hoverBase(): number {
    const arms = this.arms;
    return arms ? arms.top + HOVER_CLEAR : 0;
  }

  /** Flip, landing burn to the target, and (tower) the hover and descent onto the arms. */
  private landingBurn(ship: Vehicle, aux: Aux, dt: number, axis: V3, up: V3, baseHeight: number): void {
    const fr = this.frame();
    const pos = fr.pos(ship.r);
    const vel = fr.vel(ship.r, ship.v);
    const tgt = fr.target;
    const tower = this.target.kind === 'tower';
    const surface = this.surfaceHeight();
    // Base height in the pad frame (up = pad up, near enough).
    const base = baseHeight - surface;
    // Catch pins, in the frame. (Axis: the frame's up is the local vertical, near enough.)
    const axisPad = fr.dirIn(axis);
    const pinPos = add(pos, scale(axisPad, SHIP_CATCH_PIN - (aux.mp.xcg - ship.stages[0].def.xBase)));
    // Tower: the catch pins (body +-z) must point across the arms' gap to come down on the
    // rails. Roll to whichever way round is nearer, and how far off that is now.
    let rollRef: V3 | null = null;
    let rollErr = 0;
    if (tower) {
      // (The arms' gap as they are: swung round the tower for a catch beside it, it turns with them.)
      const tgt = this.target as { pad: number; slew?: number };
      const gap = catchGapSwung(tgt.pad, this.arms?.slew ?? tgt.slew ?? 0);
      const z = fr.dirIn(qrot(ship.q, [0, 0, 1]));
      const zh = Math.hypot(z[0], z[1]);
      const c = zh > 1e-6 ? (z[0] * gap[0] + z[1] * gap[1]) / zh : 0;
      rollErr = Math.acos(clamp(Math.abs(c), 0, 1));
      this.rollErr = rollErr;
      // (Only in the hover: through the flip and landing burn the gimbals are busy steering.)
      if (this.phase === 'terminal') rollRef = fr.dir(c >= 0 ? gap : scale(gap, -1));
    }
    const pinVel = this.pinVelocity(pinPos, dt);
    // Steer the centre of mass (upright, the pins sit right above it): steering by the pins, high
    // up, chases itself, as the lean swings them the other way first.
    const ref = pos;
    const refVel = vel;
    void pinVel;
    const aimAt = tgt;
    const off: V3 = [aimAt[0] - ref[0], aimAt[1] - ref[1], 0];
    const offDist = Math.hypot(off[0], off[1]);
    // Tower: only at the staging point may it come down to the approach height (hull level with
    // the arms); anywhere else it stays above everything, the tower's top included.
    // (The landing burn judges by where it's heading: the zero-effort miss at the end of the burn.)
    let arriveOff = offDist;
    if (this.phase !== 'terminal') {
      const hLeft = Math.max(0.5, base - this.hoverBase());
      const tLeft = Math.max(1, (2 * hLeft) / Math.max(0.5, -vel[2]));
      // (Plus the distance it takes to stop moving sideways, at the ~3 m/s^2 a small lean gives.)
      const vh2 = vel[0] * vel[0] + vel[1] * vel[1];
      arriveOff = Math.hypot(off[0] - vel[0] * tLeft * 0.5, off[1] - vel[1] * tLeft * 0.5) + vh2 / 6;
    }
    const stop = tower ? (arriveOff > APPROACH_OFF ? TRANSIT_BASE : this.hoverBase()) : 0;
    let aCmd: V3;
    if (this.phase !== 'terminal') {
      // Vertical: constant deceleration to arrive at the stop height at ~2 m/s. Horizontal:
      // steer onto the target over the remaining time.
      const h = Math.max(0.5, base - stop);
      const down = Math.max(0.5, -vel[2]);
      const tGo = Math.max(1, (2 * h) / down);
      // (Rising: ease off.)
      let aUp = vel[2] > 0 ? 9.8 - 1.5 * vel[2] : Math.max(0, down * down - 4) / (2 * h) + 9.8;
      // Below where it should be (e.g. told to go over the tower): climb.
      if (base < stop - 1) aUp = 9.8 + 1.2 * (clamp(0.3 * (stop - base), 0, 6) - vel[2]);
      // Horizontal: onto the target with the time left; close to the surface (ocean) the aim
      // fades and it just stops moving sideways: arriving level beats arriving on the spot.
      // Arrive there with no sideways speed left (zero-effort miss / velocity law):
      // a = 6 x / t^2 - 4 v / t.
      const aim = tower ? 1 : clamp((h - 40) / 250, 0, 1);
      // Tower: close in at a speed that shrinks with the distance left (a first-order approach,
      // with the time constant tied to the time to go): the zero-effort-miss law, re-aimed as the
      // vertical profile's time estimate changes, swings through the target and back.
      const tau = clamp(0.4 * tGo, 4, 10);
      const k = tower
        ? (x: number, v: number) => clamp(0.67 * (clamp(x / tau, -30, 30) - v), -9, 9)
        : (x: number, v: number) => clamp(aim * ((6 * x) / (tGo * tGo) - (4 * v) / tGo) - (1 - aim) * 0.8 * v, -9, 9);
      aCmd = [k(off[0], refVel[0]), k(off[1], refVel[1]), aUp];
      if (this.phase === 'flip' && dot(axis, up) > Math.cos(25 * DEG)) this.phase = 'landing';
      // (Only gently: anything faster is a crash, which the sim's ground contact deals with.)
      if (!tower && down < 6 && (base <= 0.3 || (down < 0.3 && base < 3))) {
        setThrottle(ship, 'ship', 0);
        this.phase = 'landed';
        if (this.target.kind === 'ocean') this.log(`Splashdown! (${down.toFixed(1)} m/s, ${Math.hypot(vel[0], vel[1]).toFixed(1)} m/s sideways)`);
        this.log(`Return: ${this.target.kind === 'ground' ? 'touchdown' : 'splashdown'} ${(Math.hypot(off[0], off[1])).toFixed(0)} m from the target at ${down.toFixed(1)} m/s`);
        ship.status = 'landed';
        return;
      }
      // Into the hover only once it's all but stopped sideways (next to the tower there's no room to brake).
      // Falling too fast to stop above the tower's height, and not lined up for the approach
      // beside it: divert.
      if (tower) {
        const perEngine = engineThrust(ship.engines[0].place.type, 1, aux.pAmb);
        const aMax = Math.max(1, 0.8 * ((rslWorking(ship) * perEngine) / aux.mp.mass) - 9.8);
        const baseStop = base - (vel[2] < 0 ? (vel[2] * vel[2]) / (2 * aMax) : 0);
        if (vel[2] < -10 && baseStop < TRANSIT_BASE && arriveOff > 40) {
          this.divert(pos, vel);
          return;
        }
      }
      if (tower && base - stop < 8 && Math.abs(vel[2]) < 3 && Math.hypot(vel[0], vel[1]) < 3 && offDist < APPROACH_OFF && this.phase === 'landing') {
        this.phase = 'terminal';
        // The tower opens its arms wide for the ship's arrival.
        this.arms?.command({ angle: ARMS.maxOpenDeg, slew: (this.target as { slew?: number }).slew ?? 0 });
        this.log(`Return: hovering by the tower, ${offDist.toFixed(0)} m from the catch point`);
      }
    } else {
      // Terminal (tower): hold height above the arms until the pins are lined up over the
      // catch point, then sink onto the rails.
      const arms = this.arms!;
      const pinAbove = pinPos[2] - arms.top;
      const tiltNow = Math.acos(clamp(axisPad[2], -1, 1));
      const lined = offDist < 2 && Math.hypot(refVel[0], refVel[1]) < 0.6 && tiltNow < 3 * DEG && rollErr < PIN_ROLL_CLOSE;
      // The hull goes down between the arms (wide open, they're ~16 m out: within ~6 m of the
      // catch point it clears them); outside that it stays above the rails. The last 12 m of
      // the pins' descent waits for a clean line-up, as the arms close then.
      // Height: over the catch point (within 6 m: the open arms clear the hull by ~12 m) come
      // down between the arms, pausing with the pins 10 m over the rails until lined up and the
      // arms close; once they're on the hull, onto the rails. Further off, stay above
      // everything (the tower's top too) if far, or just above the arms if near.
      const transitPin = TRANSIT_BASE + SHIP_CATCH_PIN - arms.top;
      const hoverPin = HOVER_CLEAR + SHIP_CATCH_PIN;
      let pinGoal: number;
      if (arms.contact) pinGoal = -1;
      else if (offDist < 6) pinGoal = lined || this.closing ? 10 : Math.max(10, Math.min(pinAbove, hoverPin));
      else pinGoal = offDist > 25 ? transitPin : Math.max(hoverPin, Math.min(pinAbove, transitPin));
      if (offDist < 6 && !lined && !this.closing && !arms.contact && pinAbove > 12) pinGoal = 10;
      const vzCmd = clamp(0.5 * (pinGoal - pinAbove), arms.contact ? -1.5 : -3, 3);
      // Toward the catch point at a capped speed (the lean near the arms is small, so a plain
      // position loop saturates and swings through), then hold it there. Close in, a slow
      // integral trims the steady push of two off-centre engines; only while the lean has room.
      const vMax = offDist > 8 ? 3 : 1.5;
      const horiz = (i: 0 | 1) => 0.7 * (clamp(0.25 * off[i], -vMax, vMax) - refVel[i]) + 0.05 * this.intOff[i];
      const leanRoom = Math.hypot(horiz(0), horiz(1)) < 0.8 * 9.8 * Math.tan(TERMINAL_NEAR_TILT);
      if (offDist < 3 && leanRoom) {
        this.intOff[0] = clamp(this.intOff[0] + off[0] * dt, -12, 12);
        this.intOff[1] = clamp(this.intOff[1] + off[1] * dt, -12, 12);
      }
      aCmd = [horiz(0), horiz(1), 1.4 * (vzCmd - vel[2]) + 9.8];
      this.checkCatch(ship, pinPos, pinAbove, offDist, vel, axisPad);
      if (this.phase !== 'terminal') return;
      this.status = `catch: pins ${pinAbove.toFixed(1)} m above the rails, ${offDist.toFixed(1)} m off, roll ${(rollErr / DEG).toFixed(0)}° off the rails`;
    }
    // Thrust: magnitude and direction (lean limited).
    let dirH: V3 = [aCmd[0], aCmd[1], 0];
    // Near the arms, stay almost upright: the ship is centred by its pins near the top, so a lean
    // swings its base sideways into the arms.
    const nearArms = this.phase === 'terminal' && this.arms && base < this.arms.top + 3 && offDist < 40;
    const maxH = Math.max(0.5, aCmd[2]) * Math.tan(this.phase === 'terminal' ? (nearArms ? TERMINAL_NEAR_TILT : TERMINAL_TILT) : LANDING_TILT);
    const hMag = Math.hypot(dirH[0], dirH[1]);
    if (hMag > maxH) dirH = scale(dirH, maxH / hMag);
    const want: V3 = [dirH[0], dirH[1], Math.max(0.5, aCmd[2])];
    const force = aux.mp.mass * norm(want);
    const type = ship.engines[0].place.type;
    const perEngine = engineThrust(type, 1, aux.pAmb);
    // Engines lit: as many as the thrust needs, but no more than can throttle down to it (three
    // Raptors at their minimum out-push a nearly empty ship: it would climb away).
    // With hysteresis: switching engines jolts the thrust (and, off-centre, the attitude).
    // (Only the sea-level engines that work: one out, and two do the job of three.)
    const rsl = ship.engines.filter((e) => e.place.ring === 0 && !e.failed);
    let lit = Math.min(this.lit, rsl.length);
    if (this.phase !== 'flip') {
      const minT = type.minThrottle * perEngine;
      if (lit === 3 && force < 3 * minT * 0.95) lit = 2;
      else if (lit === 2 && force > 2 * perEngine * 1.02 && rsl.length >= 3) lit = 3;
      else if (lit === 2 && force < 2 * minT * 0.8) lit = 1;
      else if (lit === 1 && force > perEngine * 0.95 && rsl.length >= 2) lit = 2;
      if (lit !== this.lit) {
        this.lit = lit;
        if (!this.oneEngine && lit < 3) {
          this.oneEngine = true;
          this.log(`Return: down to ${lit} engine${lit > 1 ? 's' : ''} for the hover`);
        }
      }
    }
    // Through the flip the thrust points sideways: low throttle until it's within ~50 deg of
    // upright, so the flip itself doesn't throw the ship sideways.
    const upright = dot(axis, up);
    const thr =
      this.phase === 'flip' && upright < Math.cos(50 * DEG)
        ? type.minThrottle
        : clamp(throttleForThrust(type, force / Math.max(1, lit), aux.pAmb), type.minThrottle, 1);
    rsl.forEach((e, i) => (e.throttleCmd = i < lit ? thr : 0));
    for (const e of ship.engines) if (e.place.ring !== 0) e.throttleCmd = 0;
    const gains = this.phase === 'terminal' ? { wn: 1.6, zeta: 1.0, rollDamp: 0.5 } : { wn: 1.2, zeta: 1.0, rollDamp: 0.5 };
    applyControl(ship, aux, fr.dir(normalize(want)), dt, gains, rollRef);
    if (this.phase !== 'terminal') this.status = `landing burn: ${(base - stop).toFixed(0)} m to go, ${offDist.toFixed(0)} m off`;
    if (ship.stages[0].prop <= 0) {
      this.phase = 'lost';
      this.log('Return: out of propellant');
    }
  }

  private pinVelocity(pin: V3, dt: number): V3 {
    const prev = this.lastPin;
    this.lastPin = pin;
    if (!prev) return [0, 0, 0];
    const raw: V3 = [(pin[0] - prev[0]) / dt, (pin[1] - prev[1]) / dt, (pin[2] - prev[2]) / dt];
    const k = Math.min(1, dt / 0.15);
    this.pinVel = add(scale(this.pinVel, 1 - k), scale(raw, k));
    return this.pinVel;
  }

  /** The tower closes its arms on a ship settling in beside them, and catches it by the pins. */
  private checkCatch(ship: Vehicle, pin: V3, pinAbove: number, off: number, vel: V3, axisPad: V3): void {
    const arms = this.arms!;
    const pad = (this.target as { pad: number }).pad;
    // Close only on a ship centred and still: a closing arm pushes whatever it meets, and an
    // off-centre ship gets pushed out of the V.
    const still = Math.hypot(vel[0], vel[1]) < 0.6 && Math.abs(vel[2]) < 1.5;
    if (!this.closing && pinAbove < 12 && pinAbove > -1 && off < 2 && still && this.rollErr < PIN_ROLL_CLOSE) {
      this.closing = true;
      arms.command({ angle: 0 });
      this.log(`Pad ${pad + 1} chopsticks closing on the ship`);
    }
    if (pinAbove <= 0.05) {
      const tilt = Math.acos(clamp(axisPad[2], -1, 1));
      // (Closed on the hull, the arms hold it: a lean of a few degrees, from one off-centre engine
      // pushing against them, still sets the pins on the rails.)
      // (Pins at the rails: arms closed on a ship that has sunk past them hold nothing.)
      if (arms.contact && pinAbove > -1.5 && off < CAPTURE_RADIUS && Math.abs(vel[2]) < 2.5 && tilt < TERMINAL_NEAR_TILT && this.rollErr < PIN_ROLL_CATCH) {
        setThrottle(ship, 'ship', 0);
        this.phase = 'caught';
        ship.status = 'caught';
        ship.caughtPad = pad;
        ship.catchPin = SHIP_CATCH_PIN;
        this.log(`Ship caught by the Pad ${pad + 1} tower! (${off.toFixed(2)} m off center, ${Math.abs(vel[2]).toFixed(1)} m/s)`);
      } else if (pinAbove < -1.5 && arms.contact) {
        // The pins went past the rails without landing on them: it slides down through the arms.
        setThrottle(ship, 'ship', 0);
        this.phase = 'lost';
        const why = this.rollErr >= PIN_ROLL_CATCH ? `rolled ${(this.rollErr / DEG).toFixed(0)}° off the rails` : `${off.toFixed(1)} m off center`;
        this.log(`Ship's catch pins missed the rails (${why})`);
      }
    }
    void pin;
  }
}

/** Turn a horizontal direction toward another about `up`, by at most `maxAngle` (rad). */
function turnToward(from: V3, to: V3, up: V3, maxAngle: number): V3 {
  const f = normalize(sub(from, scale(up, dot(from, up))));
  const t = normalize(sub(to, scale(up, dot(to, up))));
  const ang = Math.atan2(dot(cross(f, t), up), dot(f, t));
  const a = clamp(ang, -maxAngle, maxAngle);
  const side = cross(up, f);
  return normalize(add(scale(f, Math.cos(a)), scale(side, Math.sin(a))));
}

/**
 * Belly-flop attitude: belly (body +y) square into the oncoming flow, nose pointing the way to
 * glide (projected square to the flow), then tilted toward the flow by `tilt` (nose down when
 * falling): the flat body's force leans that way.
 */
function glideAttitude(vHat: V3, toward: V3, tilt: number): { nose: V3; bodyZ: V3 } {
  let n0 = sub(toward, scale(vHat, dot(toward, vHat)));
  n0 = norm(n0) > 1e-3 ? normalize(n0) : normalize(cross(vHat, [0, 0, 1]));
  const nose = normalize(add(scale(n0, Math.cos(tilt)), scale(vHat, Math.sin(tilt))));
  const bodyY = normalize(sub(vHat, scale(nose, dot(vHat, nose))));
  return { nose, bodyZ: cross(nose, bodyY) };
}

function qx(v: Vehicle): V3 {
  const q = v.q;
  return [1 - 2 * (q[2] * q[2] + q[3] * q[3]), 2 * (q[1] * q[2] + q[0] * q[3]), 2 * (q[1] * q[3] - q[0] * q[2])];
}
