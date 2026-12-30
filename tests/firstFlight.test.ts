import { describe, expect, it } from 'vitest';
import { FirstFlight } from '../src/game/firstFlight';
import { type MissionResult, MissionTracker, missionById } from '../src/game/missions';
import { Simulation } from '../src/sim/simulation';

/** A player who does what the prompts say and nothing else, some seconds after they come up; `overdo` holds the first lean that much longer, s; told `ignore`, they press PRO instead. */
function follow(overdo: number, { lag = 1.5, ignore = '' } = {}) {
  const sim = new Simulation();
  const tracker = new MissionTracker(missionById('ascent'));
  const guide = new FirstFlight();
  guide.start();
  sim.pilot.set({ manual: true, target: 'stack', sas: 'stability', throttle: 1, engines: 0 });
  const seen: string[] = [];
  let result: MissionResult | null = null;
  let since = 0;
  let extra = overdo;
  for (let i = 0; i < 80_000 && (!result || i % 10); i++) {
    if (i % 10 === 0) {
      const snap = sim.snapshot();
      result = tracker.update(snap);
      const step = guide.update(snap);
      if (!step) break;
      if (step.id !== seen[seen.length - 1]) {
        seen.push(step.id);
        since = sim.t;
      }
      const ready = sim.t - since >= lag;
      const holding = sim.pilot.cmd.pitch;
      const asks = (key: string) => ready && step.text.includes(`{key:${key}}`);
      if (step.id === ignore) {
        sim.pilot.set({ pitch: 0, sas: 'prograde' });
        sim.step();
        continue;
      }
      if (asks('launch')) snap.phase === 'prelaunch' ? sim.launch() : sim.stage();
      else if (asks('throttleCut')) sim.pilot.set({ throttle: 0 });
      if (asks('pitchDown')) sim.pilot.set({ pitch: 1 });
      else if (asks('pitchUp') && !step.press) sim.pilot.set({ pitch: -1 });
      else if (holding > 0 && extra > 0) extra -= 0.1;
      else if (holding) sim.pilot.set({ pitch: 0 });
      if (ready && step.press && !sim.pilot.cmd.pitch) sim.pilot.set({ sas: step.press });
    }
    sim.step();
  }
  return { result, seen, sim };
}

describe('guided first flight', () => {
  it('flown as told, it ends in space with a top grade', { timeout: 120_000 }, () => {
    const { result, seen } = follow(0);
    expect(result?.grade, seen.join(' ')).toBe('S');
    expect(seen.filter((x) => x.endsWith('!'))).toEqual([]);
    expect(seen).toEqual(['launch', 'count', 'climb', 'lean', 'prograde', 'ride', 'stage', 'burn', 'cut', 'done']);
  });

  it('leaned much too far, it says how to put it right', { timeout: 120_000 }, () => {
    const { result, seen } = follow(3);
    expect(seen).toContain('lean!');
    expect(result?.states, seen.join(' ')).toEqual(['done', 'done', 'done']);
  });

  it('flying too flat after staging, it gets the ship up there all the same', { timeout: 120_000 }, () => {
    const { result, seen } = follow(1.6, { ignore: 'lean!' });
    expect(seen).toContain('burn!');
    expect(result?.states, seen.join(' ')).toEqual(['done', 'done', 'done']);
  });

  it('goes quiet when switched off', () => {
    const g = new FirstFlight();
    expect(g.update(new Simulation().snapshot())).toBeNull();
  });
});
