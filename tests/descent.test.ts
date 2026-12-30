import { describe, expect, it } from 'vitest';
import { type DescentSample, LANDINGS, atHeight, burnStart, debriefOf, descentPoints, pointsLost } from '../src/game/descent';
import { MISSIONS, type MissionId, type MissionResult, MissionTracker, emptyRecord, missionById } from '../src/game/missions';

const ids: MissionId[] = ['boosterocean', 'catch', 'landing'];
const flown = (id: MissionId, descent: DescentSample[], more: Partial<MissionResult> = {}): MissionResult => {
  const mission = missionById(id);
  return { mission, states: [], lines: mission.score(emptyRecord()), total: 0, grade: 'D', descent, ...more };
};

describe('landing debrief', () => {
  it('has the autopilot down gently on the target from every hand-flown start', () => {
    expect(Object.keys(LANDINGS).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const p = descentPoints(LANDINGS[id]!, id === 'catch');
      const end = p[p.length - 1];
      expect(end.v, id).toBeLessThan(8);
      expect(end.off, id).toBeLessThan(id === 'catch' ? 2.5 : id === 'landing' ? 50e3 : 3000);
      expect(burnStart(p, 15e3), id).toBeGreaterThan(300);
    }
  });

  it('every mission’s score lines add up to 1000 at most, and none is over its own most', () => {
    const best = { ...emptyRecord(), liftoff: true, separated: true, seco: { perigee: 0, apogee: 230e3 }, caught: { off: 0, speed: 0 }, shipCaught: { pad: 1, off: 0, speed: 0 }, maxAlt: 2e5, entrySurvived: true, orbited: true, relit: true, deployed: 26, payloadTotal: 26, doorClosed: true, shipOrbit: { perigee: 2e5, apogee: 2e5 }, shipDeltaV: 5000, boosterSplash: { speed: 0, km: 0 }, splash: { speed: 0, km: 0 } };
    for (const m of MISSIONS.filter((x) => x.objectives.length)) {
      const lines = m.score(best);
      expect(lines.reduce((a, l) => a + l.max, 0), m.id).toBe(1000);
      for (const l of lines) expect(l.points, `${m.id}: ${l.label}`).toBeLessThanOrEqual(l.max);
      expect(pointsLost(m.score(emptyRecord())).reduce((a, l) => a + l.points, 0), m.id).toBeGreaterThan(0);
    }
  });

  it('says so when the player flew as the autopilot does', () => {
    const d = debriefOf(flown('catch', LANDINGS.catch!))!;
    expect(d.advice).toEqual([expect.stringMatching(/close to the autopilot/)]);
  });

  it('tells a late burn and too much speed', () => {
    const late = LANDINGS.catch!.map((s): DescentSample => [s[0], s[0] < 4000 ? s[1] + 60 : s[1], s[2], s[3], s[0] < 300 ? s[4] : 0, 0]);
    const said = debriefOf(flown('catch', late))!.advice.join(' ');
    expect(said).toMatch(/Light the engines higher up/);
    expect(said).toMatch(/faster than the autopilot/);
  });

  it('tells engines that never lit, and a burnt heat shield', () => {
    const dead = LANDINGS.landing!.map((s, i): DescentSample => [s[0], s[1], s[2], s[3], 0, i > 40 ? 0.4 : 0]);
    const said = debriefOf(flown('landing', dead))!.advice.join(' ');
    expect(said).toMatch(/never lit/);
    expect(said).toMatch(/40% damage/);
  });

  it('is there for the hand-flown landings only', () => {
    expect(debriefOf(flown('ift', LANDINGS.catch!))).toBeNull();
    expect(debriefOf(flown('catch', []))).toBeNull();
  });

  it('reads a height off on the last way through it', () => {
    const p = descentPoints([[100, 50, 0, 0, 0, 0], [40, 10, 0, 0, 1, 0], [60, 5, 0, 0, 1, 0], [0, 2, 0, 0, 1, 0]], false);
    expect(atHeight(p, 50)!.v).toBeCloseTo(4.5);
    expect(atHeight(p, 200)).toBeNull();
  });

  it('keeps the way down in a saved flight', () => {
    const t = new MissionTracker(missionById('catch'));
    t.loadState({ record: {}, descent: LANDINGS.catch });
    expect((t.saveState() as { descent: unknown[] }).descent).toEqual(LANDINGS.catch);
    t.loadState({ record: {}, descent: ['no'] });
    expect((t.saveState() as { descent: unknown[] }).descent).toEqual([]);
  });
});
