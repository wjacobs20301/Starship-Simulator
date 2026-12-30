// The flights home the ship return tests fly (shipReturn*.test.ts: one file per few long flights,
// so they run side by side; a file's own tests run one after another).

import { MU } from '../src/sim/constants';
import type { V3 } from '../src/sim/math';
import type { ReturnTarget } from '../src/sim/shipReturn';
import { Simulation } from '../src/sim/simulation';

/** Nominal flight to a minute after SECO, then the return command; runs (auto-warping) to the end. */
export function fly(target: ReturnTarget, prep?: (sim: Simulation) => void) {
  const sim = new Simulation();
  sim.launch();
  while (sim.mission.phase !== 'coast') sim.step();
  for (let i = 0; i < 3000; i++) sim.step();
  prep?.(sim);
  sim.commandReturn(target);
  const ship = sim.find('ship')!;
  for (let guard = 0; ship.status === 'flight' && sim.mission.shipReturn && guard < 3e6; guard++) {
    const a = sim.waitUntil;
    if (a !== null && a > sim.t + 1 && sim.railsAllowed()) sim.railsStep(Math.min(60, a - sim.t));
    else sim.step();
  }
  const s = sim.snapshot().vehicles.find((v) => v.id === 'ship')!;
  return { sim, ship, at: { lat: s.telemetry.lat, lon: s.telemetry.lon } };
}

/** Put the ship on an orbit (perigee / apogee km, inclination / node / true anomaly deg), as a player might have flown it. */
export function orbit(pe: number, ap: number, inc: number, node: number, nu: number, propT?: number) {
  return (sim: Simulation) => {
    const ship = sim.find('ship')!;
    const R = 6378e3;
    const [rp, ra] = [R + pe * 1e3, R + ap * 1e3];
    const e = (ra - rp) / (ra + rp);
    const p = ((rp + ra) / 2) * (1 - e * e);
    const D = Math.PI / 180;
    const r = p / (1 + e * Math.cos(nu * D));
    const rot = ([x, y]: number[]): V3 => {
      const [ci, si, cO, sO] = [Math.cos(inc * D), Math.sin(inc * D), Math.cos(node * D), Math.sin(node * D)];
      return [x * cO - y * ci * sO, x * sO + y * ci * cO, y * si];
    };
    ship.r = rot([r * Math.cos(nu * D), r * Math.sin(nu * D)]);
    ship.v = rot([-Math.sqrt(MU / p) * Math.sin(nu * D), Math.sqrt(MU / p) * (e + Math.cos(nu * D))]);
    if (propT !== undefined) ship.stages[0].prop = propT * 1e3;
  };
}
