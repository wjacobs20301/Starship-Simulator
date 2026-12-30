import { describe, expect, it } from 'vitest';
import { Simulation, type Snapshot } from '../src/sim/simulation';
import { SnapshotStore } from '../src/ui/snapshotStore';

describe('snapshots kept small for the replay', () => {
  it('come back exactly as they were, through staging and changes of layout, in a fraction of the space', () => {
    const sim = new Simulation();
    sim.configure({ payload: 'starlink' });
    sim.reset();
    sim.launch();
    const store = new SnapshotStore<Snapshot>(100_000);
    const kept: Snapshot[] = [];
    let json = 0;
    for (let i = 0; sim.t < 170; i++) {
      sim.step();
      if (i % 4) continue;
      const s = { ...sim.snapshot(), events: [] };
      // (As the page gets it: a copy, from the worker.)
      kept.push(structuredClone(s));
      json += JSON.stringify(s).length;
      store.push(s);
    }
    expect(store.length).toBe(kept.length);
    expect(kept[0].vehicles.length).toBe(1);
    expect(kept.at(-1)!.vehicles.length).toBe(2);
    kept.forEach((s, i) => {
      expect(store.number(i, 't')).toBe(s.t);
      expect(store.get(i)).toStrictEqual(s);
    });
    expect(store.bytes).toBeLessThan(json * 0.3);
  }, 60_000);

  it('drops the oldest past its capacity, and keeps what plain numbers cannot say', () => {
    type S = { t: number; a: number | null; b?: string; l: { on: boolean }[] };
    const store = new SnapshotStore<S>(400);
    const make = (i: number): S => ({ t: i, a: i % 7 ? i / 3 : null, l: i % 11 ? [{ on: i % 2 === 0 }] : [], ...(i % 5 ? {} : { b: `n${i}` }) });
    for (let i = 0; i < 1000; i++) store.push(make(i));
    expect(store.length).toBeGreaterThanOrEqual(400);
    expect(store.length).toBeLessThanOrEqual(550);
    for (let i = 0; i < store.length; i++) expect(store.get(i)).toStrictEqual(make(1000 - store.length + i));
    store.clear();
    store.push({ t: 0, a: Infinity, l: [] });
    store.push({ t: 1, a: NaN, l: [] });
    store.push({ t: 2, a: -0, l: [] });
    expect([0, 1, 2].map((i) => store.get(i).a)).toEqual([Infinity, NaN, -0]);
  });
});
