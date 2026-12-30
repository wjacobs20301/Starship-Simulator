// Flight 15, as the Starlink tests fly it (payload*.test.ts: one file per long flight or two, so
// they run side by side; a file's own tests run one after another).

import { Simulation } from '../src/sim/simulation';

/** Flight 15 as the mission flies it: Pad 2, 26 Starlink V3 aboard, home after SECO to the Pad 2 tower. */
export function flight15() {
  const sim = new Simulation();
  sim.launchPad = 1;
  sim.configure({ payload: 'starlink', parkingAlt: 275e3 });
  sim.reset();
  sim.launch();
  while (sim.mission.phase !== 'coast') sim.step();
  sim.commandReturn({ kind: 'tower', pad: 1, slew: 0, approach: 'gulf' });
  return sim;
}

/** Run on (warping on rails where it may) until `done` or the guard. */
export function runUntil(sim: Simulation, done: () => boolean, guard = 3e6) {
  for (let i = 0; i < guard && !done(); i++) {
    const a = sim.waitUntil;
    if (a !== null && a > sim.t + 1 && sim.railsAllowed()) sim.railsStep(Math.min(60, a - sim.t));
    else sim.step();
  }
}
