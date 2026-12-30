import { describe, expect, it, vi } from 'vitest';
import { Simulation } from '../src/sim/simulation';
import { distanceKm } from '../src/game/missions';
import { MADE_STARTS, madeStart, oceanFor, startMission } from '../src/worker/missionStart';

// Missions that start part-way through a flight: the flight is run ahead to there.
describe('mission start points', () => {
  const at = (start: Parameters<Simulation['startAt']>[0]) => {
    const sim = new Simulation();
    const t0 = performance.now();
    sim.startAt(start);
    return { sim, ms: performance.now() - t0, snap: sim.snapshot() };
  };

  it('just after stage separation, both stages flying', () => {
    const { snap } = at('separation');
    expect(snap.vehicles.map((v) => v.id).sort()).toEqual(['booster', 'ship']);
    expect(snap.vehicles.every((v) => v.status === 'flight')).toBe(true);
  });

  it('the booster falling toward its landing burn', () => {
    const { snap } = at('boosterLanding');
    const b = snap.vehicles.find((v) => v.id === 'booster')!;
    expect(snap.vehicles.length).toBe(1);
    expect(b.status).toBe('flight');
    expect(b.telemetry.altitude).toBeGreaterThan(8e3);
    expect(b.telemetry.altitude).toBeLessThan(30e3);
    expect(b.telemetry.verticalSpeed).toBeLessThan(0);
  }, 300_000);

  it('the ship at the edge of the atmosphere, coming down', () => {
    const { snap, ms } = at('entry');
    const s = snap.vehicles.find((v) => v.id === 'ship')!;
    expect(snap.vehicles.length).toBe(1);
    expect(s.telemetry.altitude).toBeGreaterThan(105e3);
    expect(s.telemetry.altitude).toBeLessThan(120e3);
    expect(s.telemetry.speed).toBeGreaterThan(6500);
    expect(ms).toBeLessThan(15000); // (typically ~2.5 s; generous for a busy machine)
  }, 300_000);
  it('handed back to the autopilot high in the entry, it flies the entry down to the target', { timeout: 300_000 }, () => {
    // (It used to take the nose-high entry attitude for "upright" and light up for a landing burn
    // at 114 km, flying off into a high orbit.)
    const { sim } = at('entry');
    const target = { lat: -15.2, lon: 111.9 };
    sim.pilot.set({ manual: true, target: 'ship', throttle: 0, engines: 1, sas: 'entry' });
    for (let i = 0; i < 300; i++) sim.step();
    sim.pilot.set({ manual: false });
    const ship = sim.find('ship')!;
    let top = 0;
    for (let i = 0; i < 200_000 && ship.status === 'flight'; i++) {
      sim.step();
      if (i % 100 === 0) top = Math.max(top, sim.snapshot().vehicles.find((v) => v.id === 'ship')!.telemetry.altitude);
    }
    const s = sim.snapshot().vehicles.find((v) => v.id === 'ship')!;
    expect(top).toBeLessThan(120e3);
    expect(ship.status).toBe('landed');
    expect(distanceKm(s.telemetry, target)).toBeLessThan(50);
  });
});

// The same starts as the game takes them: loaded from flights made beforehand (worker/missionStart.ts).
describe('mission starts made beforehand', () => {
  const ready = (start: (typeof MADE_STARTS)[number], pad: number, options = {}) => {
    const sim = new Simulation();
    sim.launchPad = pad;
    sim.boosterOcean = oceanFor(start);
    sim.configure(options);
    sim.reset();
    return sim;
  };

  // If this fails after a change to the simulation, the flights are out of date: npm run mission-starts.
  it.each(MADE_STARTS)('%s: where flying there still gets to', { timeout: 300_000 }, (start) => {
    const flown = ready(start, 0);
    flown.startAt(start);
    const loaded = ready(start, 0);
    startMission(loaded, start);
    expect(loaded.mission.phase).toBe(flown.mission.phase);
    expect(loaded.vehicles.map((v) => v.id)).toEqual(flown.vehicles.map((v) => v.id));
    expect(Math.abs(loaded.t - flown.t)).toBeLessThan(5);
    const [a, b] = [flown.snapshot(), loaded.snapshot()];
    a.vehicles.forEach((v, i) => {
      const w = b.vehicles[i];
      expect(distanceKm(v.telemetry, w.telemetry)).toBeLessThan(start === 'entry' ? 50 : 2);
      expect(Math.abs(v.telemetry.altitude - w.telemetry.altitude)).toBeLessThan(1000);
      expect(Math.abs(v.telemetry.speed - w.telemetry.speed)).toBeLessThan(15);
      expect(w.telemetry.mass / v.telemetry.mass).toBeCloseTo(1, 1);
    });
  });

  it('there is one for each start and pad, and it loads and flies on', () => {
    for (const start of MADE_STARTS) {
      for (const pad of [0, 1]) {
        const sim = ready(start, pad, { faultSeed: 5, deploy: 'manual' });
        const flying = vi.spyOn(sim, 'startAt');
        startMission(sim, start);
        expect(flying).not.toHaveBeenCalled();
        expect(sim.launchPad).toBe(pad);
        expect(sim.options.faultSeed).toBe(5);
        const t = sim.t;
        for (let i = 0; i < 200; i++) sim.step();
        expect(sim.t).toBeCloseTo(t + 2, 3);
        expect(sim.vehicles.every((v) => v.status === 'flight')).toBe(true);
      }
    }
  });

  it('is not used for a flight with anything unusual about it', () => {
    expect(madeStart('entry', 0, null, {})).not.toBeNull();
    expect(madeStart('entry', 0, null, { faults: 'random' })).toBeNull();
    expect(madeStart('entry', 0, null, { tiles: 'random' })).toBeNull();
    expect(madeStart('entry', 0, null, { payload: 'starlink' })).toBeNull();
    expect(madeStart('separation', 0, null, {})).toBeNull();
    expect(madeStart('rollout', 0, null, {})).toBeNull();
  });
});
