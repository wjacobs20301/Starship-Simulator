import { describe, expect, it } from 'vitest';
import { fly, orbit } from './shipReturnFlights';

describe('ship return from an orbit the player flew', () => {
  it('a 45 deg orbit: phases onto a pass over the tower and is caught', { timeout: 300_000 }, () => {
    const { sim, ship } = fly({ kind: 'tower', pad: -1 }, orbit(300, 300, 45, 30, 0));
    expect(sim.events.some((e) => /Return to Pad 2 tower planned: phasing/.test(e.text))).toBe(true);
    expect(ship.status).toBe('caught');
  });

  it('a long eccentric orbit with full-ish tanks: lowers it, vents what it won\'t need, and is caught', { timeout: 300_000 }, () => {
    const { sim, ship } = fly({ kind: 'tower', pad: -1 }, orbit(160, 2500, 27, 200, 90, 250));
    expect(sim.events.some((e) => /planned: lower orbit/.test(e.text))).toBe(true);
    expect(sim.events.some((e) => /Return: venting/.test(e.text))).toBe(true);
    expect(ship.status).toBe('caught');
  });

  it('not quite in orbit and already coming down: an orbit insertion burn, then home', { timeout: 300_000 }, () => {
    const { sim, ship } = fly({ kind: 'tower', pad: -1 }, orbit(-500, 200, 26.5, 60, 190));
    expect(sim.events.some((e) => /planned: orbit insertion/.test(e.text))).toBe(true);
    expect(ship.status).toBe('caught');
  });
});
