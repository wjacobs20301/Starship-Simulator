// Flies to where the part-way missions start, from each pad, and saves the flights as they stand
// there: src/worker/missionStarts.json, which the game loads instead of flying them (missionStart.ts).
//
//   npm run mission-starts      (~15 s)
//
// Run it again when a change to the simulation makes tests/missionStarts.test.ts say so.

import { writeFileSync } from 'node:fs';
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
