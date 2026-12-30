import { describe, expect, it } from 'vitest';
import { STARLINK_V3, STARSHIP_V3 } from '../src/sim/config/starshipV3';
import { norm, qrotInv, sub } from '../src/sim/math';
import { Simulation } from '../src/sim/simulation';
import { massProps } from '../src/sim/vehicle';
import { flight15, runUntil } from './payloadFlights';

describe('Starlink spacing and the deploy key', () => {
  it('the satellites string out: none closes on another or comes back near the ship', { timeout: 300_000 }, () => {
    const sim = flight15();
    const ship = sim.find('ship')!;
    const bay = sim.bay!;
    let pair = Infinity;
    let toShip = Infinity;
    let last = 0;
    const end = () => sim.t - sim.mission.tZero!;
    for (let i = 0; i < 3e6 && end() < 3 * 3600 && ship.status === 'flight'; i++) {
      const a = sim.waitUntil;
      if (a !== null && a > sim.t + 1 && sim.railsAllowed()) sim.railsStep(Math.min(20, a - sim.t));
      else sim.step();
      if (sim.t - last < 5) continue;
      last = sim.t;
      const s = bay.sats;
      for (let p = 0; p < s.length; p++) {
        // (Once clear of the slot: neighbours leave it ~35 m apart.)
        if (sim.t - s[p].released < 60) continue;
        // (The gap to the hull: the ship as a cylinder, base to nose, round its axis.)
        const rel = qrotInv(ship.q, sub(s[p].r, ship.r));
        const xcg = massProps(ship.stages, ship.stages.map((st) => st.prop)).xcg;
        const lo = STARSHIP_V3.xBase - xcg;
        const hi = lo + STARSHIP_V3.length;
        const along = Math.max(0, lo - rel[0], rel[0] - hi);
        const out = Math.max(0, Math.hypot(rel[1], rel[2]) - STARSHIP_V3.radius);
        toShip = Math.min(toShip, Math.hypot(along, out));
        for (let q = p + 1; q < s.length; q++) if (sim.t - s[q].released >= 60) pair = Math.min(pair, norm(sub(s[p].r, s[q].r)));
      }
    }
    expect(bay.sats).toHaveLength(26);
    expect(pair).toBeGreaterThan(25);
    expect(toShip).toBeGreaterThan(25);
  });

  it('each satellite leaves straight through the slot, clear of its edges', { timeout: 300_000 }, () => {
    const sim = flight15();
    const ship = sim.find('ship')!;
    const bay = sim.bay!;
    const start = new Map<number, number[]>();
    let along = 0;
    let across = 0;
    let seen = 0;
    runUntil(sim, () => {
      // (The satellites moved on to the ship's time first.)
      bay.fly(sim.t);
      for (const s of bay.sats) {
        if (sim.t - s.released > 12) continue;
        const rel = qrotInv(ship.q, sub(s.r, ship.r));
        if (!start.has(s.n)) start.set(s.n, rel);
        const st = start.get(s.n)!;
        // Until its inner edge is out past the hull.
        if (st[1] - rel[1] < STARSHIP_V3.radius + STARLINK_V3.width / 2 + 0.3) {
          along = Math.max(along, Math.abs(rel[0] - st[0]));
          across = Math.max(across, Math.abs(rel[2] - st[2]));
          seen++;
        }
      }
      return bay.state === 'done' || ship.status !== 'flight';
    });
    expect(start.size).toBe(26);
    expect(seen).toBeGreaterThan(1000);
    expect(along).toBeLessThan(0.02);
    expect(across).toBeLessThan(0.02);
    // (The slot runs 34.65-35.52 m up the ship; a stowed satellite spans -0.11/+0.16 m about its bus.)
    expect(STARLINK_V3.doorX - 0.11).toBeGreaterThan(34.65);
    expect(STARLINK_V3.doorX + 0.16).toBeLessThan(35.52);
    // (Its corners, centred on the ship's axis, clear the hull; the stack's top too, up in the nose.)
    expect(Math.hypot(STARLINK_V3.length / 2, STARLINK_V3.width / 2)).toBeLessThan(STARSHIP_V3.radius - 0.2);
    expect(STARLINK_V3.doorX + STARLINK_V3.count * STARLINK_V3.pitch).toBeLessThan(43.5);
  });

  it('B deploys when asked (Free Roam): not before separation, held and resumed, burned up if suborbital', { timeout: 300_000 }, () => {
    const sim = new Simulation();
    sim.configure({ payload: 'starlink', deploy: 'manual' });
    sim.reset();
    sim.launch();
    const has = (re: RegExp) => sim.events.some((e) => re.test(e.text));
    for (let i = 0; i < 2000; i++) sim.step();
    sim.requestDeploy();
    expect(has(/^Starlinks deploy from the ship, once it has separated/)).toBe(true);
    const ship = () => sim.find('ship');
    // Up past 120 km in the coast (the test-flight profile: suborbital).
    for (let i = 0; i < 60000 && !(ship() && sim.mission.phase === 'coast' && norm(ship()!.r) - 6378137 > 150e3); i++) sim.step();
    // (Engines spooled down.)
    for (let i = 0; i < 3000; i++) sim.step();
    // (Not on its own: the planned time passes without a deployment.)
    expect(sim.bay!.state).toBe('stowed');
    sim.requestDeploy();
    expect(has(/^Starlink deployment: ship turning to the deployment attitude, 26 to go/)).toBe(true);
    for (let i = 0; i < 30000 && sim.bay!.aboard > 24; i++) sim.step();
    expect(sim.bay!.aboard).toBe(24);
    sim.requestDeploy();
    expect(has(/^Starlink deployment held: 24 still aboard/)).toBe(true);
    for (let i = 0; i < 30000 && sim.bay!.state !== 'stowed'; i++) sim.step();
    expect(has(/^Payload door shut: 24 Starlinks still aboard/)).toBe(true);
    expect(has(/^Payload door closed/)).toBe(false);
    // They came out on the ship's suborbital path: down with it, they burn up.
    for (let i = 0; i < 400000 && sim.bay!.sats.length; i++) sim.step();
    expect(has(/^Starlink 1 re-entered and burned up/)).toBe(true);
  });
});
