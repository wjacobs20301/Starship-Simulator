// Missions that begin part-way through a flight (at stage separation, falling to the landing burn, at
// the edge of the atmosphere). The simulation can fly there itself (Simulation.startAt), which takes a
// few seconds; for a flight with nothing unusual about it that was done beforehand, and the flight as
// it stood is loaded instead, at once (missionStarts.json, a saved flight for each start and pad:
// `npm run mission-starts` makes it, and tests/missionStarts.test.ts says when it needs making again).
//
// They were flown in still air: the day's wind takes hold where the mission starts.

import { BOOSTER_OCEAN_ENU } from '../game/missions';
import type { SavedSimulation } from '../sim/saveFlight';
import type { FlightOptions, MissionStart, Simulation } from '../sim/simulation';
import made from './missionStarts.json';

/** The starts made beforehand (the only ones flown to: a rollout and the pad begin where they are). */
export const MADE_STARTS = ['separation', 'boosterLanding', 'entry'] as const;
type MadeStart = (typeof MADE_STARTS)[number];

/** The booster's target on the way to a start: on the water after separation (the mission that starts there), or the tower. */
export const oceanFor = (start: MadeStart): [number, number] | null => (start === 'separation' ? [BOOSTER_OCEAN_ENU[0], BOOSTER_OCEAN_ENU[1]] : null);

export const startKey = (start: MissionStart, pad: number) => `${start}/${pad + 1}`;

/** The flight made beforehand for this start, or null if it must be flown to. */
export function madeStart(start: MissionStart, pad: number, ocean: readonly [number, number] | null, o: FlightOptions): SavedSimulation | null {
  if (!(MADE_STARTS as readonly string[]).includes(start)) return null;
  const plain = !o.payload && (o.parkingAlt ?? null) === null && (o.faults ?? 'off') === 'off' && (o.tiles ?? 'off') === 'off';
  const to = oceanFor(start as MadeStart);
  if (!plain || (ocean ? !to || to[0] !== ocean[0] || to[1] !== ocean[1] : !!to)) return null;
  return (made as unknown as Record<string, SavedSimulation | undefined>)[startKey(start, pad)] ?? null;
}

/** Take a simulation just reset to a mission's start. */
export function startMission(sim: Simulation, start: MissionStart): void {
  const options = sim.options;
  const saved = madeStart(start, sim.launchPad, sim.boosterOcean, options);
  if (saved) {
    try {
      // (A copy: what's loaded is the flight's own from then on.)
      sim.load(JSON.parse(JSON.stringify(saved)) as SavedSimulation);
      sim.configure(options);
      return;
    } catch (err) {
      console.error('the mission start made beforehand would not load: flying there', err);
    }
  }
  sim.startAt(start);
}
