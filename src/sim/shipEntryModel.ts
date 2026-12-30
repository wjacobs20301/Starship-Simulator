// Starship's belly-first entry as the trajectory predictor sees it: lift and drag by angle of attack,
// Mach and bank, and the profiles the entry guidance flies (shipReturn.ts), the way round over the
// Gulf's included.

import { DEG } from './constants';
import { clamp, interp } from './math';
import { entryAlpha } from './shipReentry';
import type { EntryModel } from './trajectory';
import { type ReturnTarget, targetLatLon } from './shipReturnTarget';

/**
 * The ship's lift-to-drag ratio at its entry attitude (60 deg) against Mach, relative to
 * hypersonic: the body's own aerodynamics (aero.ts) dip through the transonic, where the axial
 * drag peaks.
 */
const LD_MACH: readonly (readonly [number, number])[] = [
  [0.8, 0.96],
  [1, 0.82],
  [1.2, 0.76],
  [1.5, 0.8],
  [2, 0.88],
  [3, 0.94],
  [4, 0.96],
  [6, 1],
];
/**
 * The ship's entry as flown (for planning and guidance): L/D 0.53 hypersonic (measured in the sim),
 * through the Mach dip and the angle-of-attack schedule's pitch up into the belly-flop (speed to
 * Mach at ~297 m/s, the sound speed 10-30 km up).
 */
export const SHIP_ENTRY_MODEL: EntryModel = {
  dragArea: 339,
  liftToDrag: (speed) => {
    const mach = speed / 297;
    if (mach >= 6) return LD_HYPERSONIC;
    return 0.53 * interp(LD_MACH, mach) * alphaLd(entryAlpha(mach));
  },
};

/**
 * The ship's lift-to-drag ratio and drag against angle of attack, each relative to 60 deg (its
 * entry attitude), as its aerodynamics give them (measured in the sim: a long body nearly
 * broadside, so roughly cot(alpha)): pitching up sheds energy much as banking does, without
 * turning the ship.
 */
const ALPHA_AERO: readonly (readonly [number, number, number])[] = [
  [55, 1.2, 0.89],
  [60, 1, 1],
  [65, 0.81, 1.09],
  [70, 0.64, 1.17],
  [75, 0.47, 1.22],
  [80, 0.32, 1.25],
  [85, 0.19, 1.24],
  [90, 0.06, 1.24],
];
/** A column of ALPHA_AERO at this angle of attack, rad: 1 the lift-to-drag ratio, 2 the drag. */
function alphaAero(alpha: number, column: 1 | 2): number {
  const a = clamp(alpha / DEG, 55, 90);
  let i = 1;
  while (i < ALPHA_AERO.length - 1 && a > ALPHA_AERO[i][0]) i++;
  const lo = ALPHA_AERO[i - 1];
  const hi = ALPHA_AERO[i];
  return lo[column] + (hi[column] - lo[column]) * ((a - lo[0]) / (hi[0] - lo[0]));
}
const alphaLd = (alpha: number) => alphaAero(alpha, 1);
const alphaDrag = (alpha: number) => alphaAero(alpha, 2);
/** The ratio at the attitude the schedule holds from Mach 6 up, where most of the glide is: worked out once. */
const LD_HYPERSONIC = 0.53 * alphaLd(entryAlpha(30));

/** Bank the entry guidance prefers to stay within, rad: past it, it pitches up first. */
const ENTRY_SOFT_BANK = 40 * DEG;
/** How far it pitches up from the entry attitude to shed energy, rad. */
export const ENTRY_MAX_PITCH_UP = 20 * DEG;

/** The entry's angle of attack: the schedule for this Mach number, pitched up by alphaUp (rad) while that's higher. */
export function entryAlphaFlown(mach: number, alphaUp: number): number {
  return Math.max(entryAlpha(mach), entryAlpha(30) + alphaUp);
}

/**
 * The glide as flown with this bank and pitch-up (for the guidance's predictions and the map):
 * the lift's vertical part, and the drag, scaled from the entry attitude's.
 */
export function entryModel(bank: number, alphaUp: number): EntryModel {
  const base = SHIP_ENTRY_MODEL.liftToDrag!;
  const a0 = entryAlpha(30);
    const cb = Math.cos(bank);
  // (Above Mach 3 the schedule holds the entry attitude: one ratio for the whole hypersonic
  // glide, worked out once; the predictor asks this every step.)
  const hyper = alphaLd(a0 + alphaUp) * cb;
  return {
    dragArea: SHIP_ENTRY_MODEL.dragArea * alphaDrag(a0 + alphaUp),
    liftToDrag: alphaUp <= 0
      ? (sp) => base(sp) * cb
      : (sp) => {
          if (sp > 900) return base(sp) * hyper;
          const sched = entryAlpha(sp / 300);
          const flown = Math.max(sched, a0 + alphaUp);
          return base(sp) * (alphaLd(flown) / alphaLd(sched)) * cb;
        },
  };
}

/**
 * The entry's one range control, 0..3, as bank and pitch-up: banking up to ENTRY_SOFT_BANK first
 * (0..1), then pitching up at that bank (1..2), and only then banking further (2..3). The less
 * bank, the less of the lift turns the ship sideways: gentler S-turns.
 */
export function entryControl(x: number): { bank: number; alphaUp: number } {
  if (x <= 1) return { bank: ENTRY_SOFT_BANK * x, alphaUp: 0 };
  if (x <= 2) return { bank: ENTRY_SOFT_BANK, alphaUp: ENTRY_MAX_PITCH_UP * (x - 1) };
  return { bank: ENTRY_SOFT_BANK + (85 * DEG - ENTRY_SOFT_BANK) * Math.min(1, x - 2), alphaUp: ENTRY_MAX_PITCH_UP };
}

/**
 * The Gulf approach (TowerApproach), as a bank and pitch-up down to TURN_SPEED and another pair
 * below it, in the final turn: all the lift's sideways part goes one way, so the track curves
 * right throughout, gently at first (a turn's radius is set by the air's density: thousands of
 * km high up) and tightly at the end. Banks rad, + = left.
 */
export interface EntryProfile {
  bank: number;
  alphaUp: number;
  turnBank: number;
  turnUp: number;
}
/**
 * Air speed the final turn starts at, m/s (Mach ~17, 60 km up, ~630 km from the tower, over
 * Coahuila): from there the ship banks hard right all the way down. Measured in the sim,
 * banked 65-75 deg: ~95 deg of turn by the time it is subsonic (from Mach 8, ~70; from Mach 5,
 * 60; from Mach 3, 50), so a ship coming in eastbound ends up heading south. Starting later
 * leaves less turn and the track cuts across South Padre Island; starting at the entry interface
 * spreads the turn out over thousands of km and does the same.
 */
export const TURN_SPEED = 5500;
/** The final turn as planned: the guidance then has bank and pitch to spare either way. */
export const TURN_BANK = -70 * DEG;
export const TURN_UP = 3 * DEG;
/**
 * The glide down to the turn as planned: a little left, which is what the guidance settles on
 * from Flight 15's orbit (the turn itself takes the ship ~150 km to the right), and pitched up
 * part-way: range to spare either way.
 */
export const GULF_BANK = 12 * DEG;
export const GULF_UP = 8 * DEG;
/**
 * Below this air speed, m/s, the turn banks this much further (rad): the dynamic pressure is past
 * its peak there, so the ship can give up what is left of its lift's vertical part, sink into
 * thicker air and turn tighter (a turn's radius goes with the air's density) where it counts:
 * the last 100 km, by the coast. Banked that hard from the start of the turn it dives at Mach 10
 * and loads the airframe to its limit (39 kPa, measured; this way ~30).
 */
export const TURN_LATE_SPEED = 3000;
export const TURN_LATE_EXTRA = -14 * DEG;
export const TURN_BANK_MOST = -88 * DEG;
/** The turn's bank as flown at this air speed, for the bank it is steered with. */
export const turnBankAt = (bank: number, speed: number) => (speed < TURN_LATE_SPEED ? Math.max(TURN_BANK_MOST, bank + TURN_LATE_EXTRA) : bank);
/** Bank limits, rad: left / right before the turn, and in it. */
export const GULF_BANK_LEFT = 60 * DEG;
export const GULF_BANK_RIGHT = -75 * DEG;
export const TURN_BANK_LEFT = 30 * DEG;
export const TURN_BANK_RIGHT = -80 * DEG;
/** The guidance leaves the bank alone below this air speed, m/s (too little flight left to steer by). */
export const GULF_GUIDE_MIN = 450;
/**
 * Where the supersonic part of the Gulf approach aims its fall, m east / north of the catch
 * point: 4 km offshore to the north-east, so the last of the turn is over the water and the
 * belly-flop glides in from the Gulf. (Further out moves the whole track north, further from
 * South Padre, but the belly-flop can only glide back 5-6 km.)
 */
const GULF_AIM: readonly [number, number] = [3000, 3000];

export const gulfPlanProfile: EntryProfile = { bank: GULF_BANK, alphaUp: GULF_UP, turnBank: TURN_BANK, turnUp: TURN_UP };

/** The glide flown to an EntryProfile, for predictions: the lift whole, banked as flown (not just its vertical part). */
export function profileModel(p: EntryProfile): EntryModel {
  const base = SHIP_ENTRY_MODEL.liftToDrag!;
  const a0 = entryAlpha(30);
  const before = { ld: alphaLd(a0 + p.alphaUp), drag: alphaDrag(a0 + p.alphaUp) };
  const turn = { ld: alphaLd(a0 + p.turnUp), drag: alphaDrag(a0 + p.turnUp) };
  return {
    dragArea: SHIP_ENTRY_MODEL.dragArea,
    dragAt: (sp) => (sp > TURN_SPEED ? before.drag : turn.drag),
    bankAt: (sp) => (sp > TURN_SPEED ? p.bank : turnBankAt(p.turnBank, sp)),
    liftToDrag: (sp) => {
      if (sp > TURN_SPEED) return base(sp) * before.ld;
      if (sp > 900 || p.turnUp <= 0) return base(sp) * (p.turnUp <= 0 ? 1 : turn.ld);
      const sched = entryAlpha(sp / 300);
      return base(sp) * (alphaLd(Math.max(sched, a0 + p.turnUp)) / alphaLd(sched));
    },
  };
}
export const GULF_PLAN_MODEL = profileModel(gulfPlanProfile);

export const isGulf = (target: ReturnTarget): boolean => target.kind === 'tower' && target.approach === 'gulf';

/** What the entry aims its fall at (lat/lon, deg): the target, or for the Gulf approach a point just offshore of it. */
export function entryAim(target: ReturnTarget): { lat: number; lon: number } {
  const g = targetLatLon(target);
  if (!isGulf(target)) return g;
  return { lat: g.lat + GULF_AIM[1] / 110_800, lon: g.lon + GULF_AIM[0] / (111_320 * Math.cos(g.lat * DEG)) };
}

/**
 * Planning glides with the lift banked 45 deg (its vertical part: cos 45): the entry guidance can
 * then stretch (less bank) or shorten (more) from there.
 */
export const PLAN_MODEL: EntryModel = { dragArea: SHIP_ENTRY_MODEL.dragArea, liftToDrag: (s) => SHIP_ENTRY_MODEL.liftToDrag!(s) * Math.SQRT1_2 };
/** Shortest glide the guidance plans on (lift banked ~70 deg). */
export const SHORT_MODEL: EntryModel = { dragArea: SHIP_ENTRY_MODEL.dragArea, liftToDrag: (s) => SHIP_ENTRY_MODEL.liftToDrag!(s) * 0.34 };
