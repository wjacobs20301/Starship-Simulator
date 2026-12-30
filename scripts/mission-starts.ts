// Flies to where the part-way missions start, from each pad, and saves the flights as they stand
// there: src/worker/missionStarts.json, which the game loads instead of flying them (missionStart.ts).
// Then has the autopilot fly each hand-flown landing from its start: src/game/landings.json, which the
// results screen draws the player's own way down against (src/game/descent.ts).
//
//   npm run mission-starts      (~1 min)
//
// Run it again when a change to the simulation makes tests/missionStarts.test.ts say so.

import { writeFileSync } from 'node:fs';
import { DescentLog, type DescentSample } from '../src/game/descent';
import { MISSIONS } from '../src/game/missions';
import { Simulation } from '../src/sim/simulation';
import { MADE_STARTS, oceanFor, startKey } from '../src/worker/missionStart';

const lines: string[] = [];
for (const start of MADE_STARTS) {
  for (const pad of [0, 1]) {
    const sim = new Simulation();
    sim.launchPad = pad;
    sim.boosterOcean = oceanFor(start);
    sim.reset();
    sim.startAt(start);
    lines.push(`${JSON.stringify(startKey(start, pad))}:${JSON.stringify(sim.save())}`);
    console.log(startKey(start, pad), 'at', sim.t.toFixed(1), 's');
  }
}
writeFileSync(new URL('../src/worker/missionStarts.json', import.meta.url), `{\n${lines.join(',\n')}\n}\n`);

const landings: string[] = [];
for (const m of MISSIONS) {
  const { start, fly } = m.setup;
  if (!start || !fly || fly === 'stack') continue;
  const sim = new Simulation();
  sim.boosterOcean = oceanFor(start as (typeof MADE_STARTS)[number]);
  sim.reset();
  sim.startAt(start);
  const v = sim.find(fly)!;
  const log = new DescentLog(m.target ?? 'tower');
  for (let i = 0; v.status === 'flight' && i < 4e5; i++) {
    if (i % 5 === 0) log.add(sim.snapshot().vehicles.find((x) => x.id === fly)!);
    sim.step();
  }
  // (Thinned: a point only where the line between those either side would miss it.)
  const kept: DescentSample[] = [];
  log.samples.forEach((s, i) => {
    const [a, b] = [kept[kept.length - 1], log.samples[i + 1]];
    if (a && b && a[4] === s[4] && s[4] === b[4] && a[0] !== b[0]) {
      const k = (a[0] - s[0]) / (a[0] - b[0]);
      const near = (j: number, rel: number, min: number) => Math.abs(a[j] + (b[j] - a[j]) * k - s[j]) < Math.max(min, Math.abs(s[j]) * rel);
      if (near(1, 0.004, 0.3) && near(2, 0.004, 0.5) && near(3, 0.004, 0.5) && a[0] - b[0] < Math.max(30, a[0] * 0.05)) return;
    }
    kept.push(s);
  });
  landings.push(`${JSON.stringify(m.id)}:${JSON.stringify(kept)}`);
  console.log(m.id, v.status, kept.length, 'points of', log.samples.length);
}
writeFileSync(new URL('../src/game/landings.json', import.meta.url), `{\n${landings.join(',\n')}\n}\n`);
