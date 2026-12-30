// The guided first flight: the Hand-Flown Ascent mission with a prompt for each thing to do, from the
// pad to engine cutoff. Which prompt is up is told from the flight itself, so a player who does
// something early, or not at all, isn't left behind. Flown as told it ends the mission with a top
// grade: tests/firstFlight.test.ts does just that. Pure logic: ui/guidePanel.ts shows it.

import type { Snapshot, VehicleSnapshot } from '../sim/simulation';

/** Lean this far from upright (deg), then let the path take over. */
export const LEAN = { from: 7, to: 15 };
/** Stage with this little of the booster's propellant left. */
const STAGE_AT = 0.13;
/** Cut the engines with the apoapsis here, m. */
const CUT_AT = 225e3;

export interface GuideStep {
  id: string;
  title: string;
  /** What to do ({key:action}: the player's key for it). */
  text: string;
  /** Something has gone off the plan: how to put it right. */
  warn?: boolean;
  /** The mode button to press (SAS), lit up while it's asked for. */
  press?: 'prograde' | 'stability';
}

/** The steps as counted for the player ("3 of 8"). */
export const STEPS = ['launch', 'count', 'climb', 'lean', 'prograde', 'ride', 'stage', 'burn', 'cut', 'done'] as const;
export type StepId = (typeof STEPS)[number];

const nosePitch = (v: VehicleSnapshot) => (Math.asin(Math.max(-1, Math.min(1, v.telemetry.rotLocal[6]))) * 180) / Math.PI;
const km = (m: number) => `${Math.max(0, Math.round(m / 1000))} km`;

/** What to tell the player now, and which step of the flight that is; null once there's nothing left to fly (it broke up). */
export function guideStep(s: Snapshot): { step: StepId; say: GuideStep } | null {
  const at = (step: StepId, title: string, text: string, more: Partial<GuideStep> = {}) => ({ step, say: { id: step + (more.warn ? '!' : ''), title, text, ...more } });
  if (s.phase === 'aborted') return null;
  if (s.phase === 'prelaunch') return at('launch', 'Start the countdown', 'You’re on the pad, and this rocket is yours. Press {key:launch} to start the countdown.');
  if (s.phase === 'countdown' || (s.missionTime ?? -1) < 0) return at('count', 'Have a look round', 'Drag to look round, scroll to zoom. {key:camera} changes the camera.');

  const stack = s.vehicles.find((v) => v.id === 'stack' && v.status === 'flight');
  const ship = s.vehicles.find((v) => v.id === 'ship' && v.status === 'flight');
  const flown = stack ?? ship;
  if (!flown) return null;
  const { altitude, apogee, verticalSpeed } = flown.telemetry;
  const pitch = nosePitch(flown);
  if (!s.pilot.manual && s.phase !== 'coast') return at(stack ? 'climb' : 'burn', 'The autopilot has it', 'Press {key:manual} to take the controls back.', { warn: true });

  if (stack) {
    const prop = stack.stageState.booster?.propFrac ?? 1;
    if (prop < STAGE_AT) return at('stage', 'Let the booster go', 'The booster is nearly empty. Press {key:launch} to separate: the ship lights its engines and flies on, and the booster goes home by itself.');
    if (altitude < 500) return at('climb', 'Liftoff', 'All 33 engines are lit and the ship holds itself upright. Leave it be until it’s clear of the tower.');
    const lean = 90 - pitch;
    if (s.pilot.sas !== 'prograde') {
      if (altitude > 4000 && lean < LEAN.from) return at('lean', 'Lean it over', 'You’re going straight up. Hold {key:pitchDown} now, until PITCH reads 80°, then let go.', { warn: true });
      if (lean < LEAN.from) return at('lean', 'Lean it over', 'Orbit is sideways, not up. Hold {key:pitchDown} for about two seconds, until PITCH reads 80°, then let go.');
      // (Leaning on the way up is right later on: the path itself is over by then.)
      if (lean > LEAN.to && altitude < 8000) return at('lean', 'Too far over', 'It will run flat into thick air like this. Hold {key:pitchUp} until PITCH is back to 80°.', { warn: true });
      return at('prograde', 'Follow the path', 'Now press PRO beside the navball. The nose follows the way you’re going, and gravity tips the path over for you.', { press: 'prograde' });
    }
    return at('ride', 'Hands off', altitude < 15e3
      ? 'That’s a gravity turn. The air pushes hardest about a minute up: turning hard now would break the ship.'
      : `Through the worst of the air. Next, let the booster go when it’s nearly empty: ${Math.round(prop * 100)}% left.`);
  }

  if (s.phase === 'coast') return at('done', 'You’re in space', '{key:map} opens the map, {key:vehicle} goes to the booster on its way home. Next, try catching one yourself: Missions, Catch the Booster.');
  if (s.phase === 'hotstaging') return at('burn', 'Hot staging', 'The ship lights its engines while still on the booster. Hold on.');
  if (apogee >= CUT_AT) return at('cut', 'Cut the engines', 'The top of your path is at 230 km. Press {key:throttleCut} now.');
  // Too flat to get there: it has started down, or is about to, a long way short.
  if (apogee < 200e3 && verticalSpeed < 150) {
    if (pitch < 25) return at('burn', 'You’re flying too flat', `Press ⊙ beside the navball to hold the nose where you put it, then hold {key:pitchUp} until PITCH reads 30°. Top of the path: ${km(apogee)}.`, { warn: true, press: s.pilot.sas === 'stability' ? undefined : 'stability' });
    return at('burn', 'Nose up, and hold it', `Good. Stay like this while the path climbs. Top of the path: ${km(apogee)} of 230.`, { warn: true });
  }
  return at('burn', 'To space', `The ship is yours now. Let it burn until the top of the path (the apoapsis) is at 230 km. Now: ${km(apogee)}.`);
}

/** The guide over one flight: goes on step by step, never back to one that's done. */
export class FirstFlight {
  private reached = 0;
  active = false;

  start(): void {
    this.active = true;
    this.reached = 0;
  }

  stop(): void {
    this.active = false;
  }

  /** The prompt for this moment and its place in the flight, or null for none. */
  update(s: Snapshot): (GuideStep & { n: number; of: number }) | null {
    if (!this.active) return null;
    // (Back on the pad for another go.)
    if (s.phase === 'prelaunch') this.reached = 0;
    const now = guideStep(s);
    if (!now) return null;
    this.reached = Math.max(this.reached, STEPS.indexOf(now.step));
    return { ...now.say, n: this.reached + 1, of: STEPS.length };
  }
}
