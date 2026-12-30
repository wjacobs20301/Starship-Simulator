// Where Starship can be sent home to, and what a plan to get there is (shipReturn.ts flies it,
// shipReturnPlan.ts makes it).

import { DEG, PAD } from './constants';
import type { V3 } from './math';
import { MOUNTS, catchPoint } from './padCollision';


export type ReturnTarget =
  /**
   * slew: given, this tower is made ready for the ship whatever it holds (it sets a booster on its
   * arms down on the launch mount first: Simulation.turnaround), with its arms swung this far to
   * the side for the catch (deg; 0, over the mount, is how a ship is caught).
   */
  | { kind: 'tower'; pad: number; slew?: number; approach?: TowerApproach }
  | { kind: 'ocean'; lat: number; lon: number }
  /** A patch of open ground by the pads (a diverted tower approach sets down there). */
  | { kind: 'ground'; lat: number; lon: number };

/**
 * How a ship from orbit comes in to a Starbase tower. 'gulf': as Flight 15's was published: in
 * from the west over northern Mexico and south Texas, north of the Rio Grande Valley's cities,
 * across Padre Island north of South Padre, and round to the south over the Gulf, banked right
 * all the way (gulfProfile). Without it: straight in along the ground track, in S-turns.
 */
export type TowerApproach = 'gulf';

export type ReturnPhase =
  | 'burn'
  | 'coast'
  | 'entry'
  | 'bellyflop'
  | 'flip'
  | 'landing'
  | 'terminal'
  | 'caught'
  | 'landed'
  | 'lost';

/** A planned burn: sim time and delta-v along prograde / normal / radial (m/s). */
export interface PlannedBurn {
  label: 'circularize' | 'orbit insertion' | 'lower orbit' | 'phasing' | 'targeting' | 'deorbit' | 'entry burn';
  t: number;
  dv: V3;
  /** (An entry burn: the altitude it's centred on on the way down, m.) */
  alt?: number;
}

export interface ReturnPlan {
  ok: boolean;
  reason?: string;
  burns: PlannedBurn[];
  /** Predicted landing point before guidance, and when (sim time). */
  landing: { lat: number; lon: number; t: number } | null;
  /** Its miss before the entry guidance steers, km. */
  missKm: number;
  dvNeeded: number;
  dvAvailable: number;
}

/** Great-circle distance between two lat/lon points (deg), km. */
export function greatCircleKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** The target's surface point (lat/lon, deg): the ocean point, or the tower's launch mount. */
export function targetLatLon(target: ReturnTarget): { lat: number; lon: number } {
  if (target.kind !== 'tower') return { lat: target.lat, lon: target.lon };
  // Mount centres are in Pad 1's ENU frame; a few hundred metres apart, flat-Earth is fine.
  const [e, n] = MOUNTS[target.pad] ? catchPoint(target.pad, target.slew ?? 0) : [0, 0];
  return { lat: PAD.latDeg + n / 110_800, lon: PAD.lonDeg + e / (111_320 * Math.cos(PAD.latDeg * DEG)) };
}
