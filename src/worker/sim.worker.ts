// Runs the simulation off the main thread at a fixed 100 Hz physics rate
// (times warp), and posts a snapshot ~60 times a second.

import { AutoStack } from '../sim/autoStack';
import { DEFAULT_ENV } from '../sim/dynamics';
import { DT, PHYSICS_WARP_MAX, Simulation } from '../sim/simulation';
import { Land } from '../weather/model';
import { startMission } from './missionStart';
import type { FromWorker, SaveReply, ToWorker, WarpTarget } from './protocol';
import { type FlightWeather, flightWeather, loadFlight, saveFlight } from './savedFlight';

const sim = new Simulation({ ...DEFAULT_ENV });
let land: Land | null = null;
/** The weather whose wind is on the vehicles (null: still air): saved with a flight. */
let weather: FlightWeather | null = null;
let warp = 1;
let sceneId = 0;
let cuts = 0;
/** A ship being stacked without hands (the 'autoStack' message), or null. */
let stacker: AutoStack | null = null;
let paused = false;
let accumulator = 0;
let last = performance.now();
const MAX_STEPS_PER_TICK = 2000;
/** Real time between trajectory predictions, ms. */
const PREDICT_EVERY = 400;
let lastPredict = -Infinity;
/** Warping ahead to a point in the flight (the player asked), or null. */
let warpTo: WarpTarget | null = null;

/** Sim time a warp-to should stop at, or null if there's nothing to go to. */
function warpToTime(target: WarpTarget): number | null {
  if (target === 'next') return sim.waitUntil;
  const n = sim.nodeSnapshot();
  if (!n) return null;
  // (Ten seconds before the burn starts; earlier if the ship still has to turn to it.)
  return n.t - (Number.isFinite(n.burnTime) ? n.burnTime / 2 : 0) - sim.burnLead();
}

/**
 * Warp for the time left: whatever leaves ~1.5 s of real time to get there (on a 1-2-5 scale),
 * so it closes in smoothly and gets anywhere in ~10-15 s.
 */
function warpFor(remaining: number): number {
  const want = Math.min(1e5, remaining / 1.5);
  let w = 1;
  for (let decade = 1; decade <= 1e5; decade *= 10) for (const m of [1, 2, 5]) if (m * decade <= want) w = m * decade;
  return w;
}

const reply = (m: SaveReply) => self.postMessage(m);

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'launch':
      sim.launch();
      break;
    case 'reset':
    case 'scene':
      if (msg.type === 'scene') {
        sim.scene(msg.kind, msg.pad ?? 0);
        sceneId++;
      }
      else {
        if (msg.pad !== undefined) sim.launchPad = msg.pad;
        sim.boosterOcean = msg.boosterOcean ?? null;
        sim.configure(msg.options ?? {});
        sim.reset();
        if (msg.start && msg.start !== 'pad') startMission(sim, msg.start);
        sceneId++;
      }
      warpTo = null;
      accumulator = 0;
      lastPredict = -Infinity;
      stacker = null;
      break;
    case 'warp':
      warp = msg.value;
      warpTo = null;
      break;
    case 'rolloutSkip':
      sim.skipRollout(msg.gone);
      cuts++;
      break;
    case 'warpTo':
      warpTo = msg.target;
      break;
    case 'pause':
      paused = msg.value;
      break;
    case 'arms':
      // (The player's hand on the arms: they're the player's.)
      if (stacker && (msg.lift || msg.swing || msg.slew)) stacker = null;
      sim.commandArms(msg.pad, msg.lift, msg.swing, msg.slew ?? null);
      break;
    case 'autoStack':
      stacker = new AutoStack(sim, msg.pad);
      break;
    case 'pilot':
      sim.pilot.set(msg.cmd);
      break;
    case 'stage':
      sim.stage();
      break;
    case 'deploy':
      sim.requestDeploy();
      break;
    case 'node':
      sim.setNode(msg.node);
      lastPredict = -Infinity;
      break;
    case 'return':
      sim.commandReturn(msg.target);
      lastPredict = -Infinity;
      break;
    case 'weather':
      if (msg.land && !land) land = new Land(msg.land);
      weather = flightWeather(msg.cfg, land);
      sim.env.wind = weather?.wind;
      break;
    case 'save':
      reply({ type: 'saved', data: saveFlight(sim, weather) });
      break;
    case 'load':
      if (msg.land && !land) land = new Land(msg.land);
      try {
        weather = loadFlight(sim, msg.data, land);
        // A flight picked up again runs at 1x, with nothing left over from the one it replaces.
        warp = 1;
        warpTo = null;
        accumulator = 0;
        lastPredict = -Infinity;
        stacker = null;
        reply({ type: 'loaded', events: sim.events, weather: weather?.cfg ?? null });
      } catch (err) {
        reply({ type: 'loadFailed', reason: err instanceof Error ? err.message : String(err) });
      }
      sceneId++;
      break;
  }
};

setInterval(() => {
  const now = performance.now();
  const real = Math.min((now - last) / 1000, 0.25);
  last = now;
  // Warping ahead: as fast as the time left allows, slowing on the way in, then back to 1x.
  let warpAt: number | null = null;
  if (warpTo && !paused) {
    warpAt = warpToTime(warpTo);
    if (warpAt === null || warpAt - sim.t <= 2) {
      warpTo = null;
      warpAt = null;
      warp = 1;
    } else warp = warpFor(warpAt - sim.t);
  }
  let effectiveWarp = warp;
  let rails = false;
  if (!paused && warp > PHYSICS_WARP_MAX && sim.railsAllowed()) {
    // On rails: coast along the orbits in big steps.
    rails = true;
    accumulator = 0;
    sim.railsStep(real * warp);
  } else if (!paused) {
    effectiveWarp = Math.min(warp, PHYSICS_WARP_MAX);
    accumulator += real * effectiveWarp;
    let n = 0;
    while (accumulator >= DT && n < MAX_STEPS_PER_TICK) {
      stacker?.step();
      sim.step(DT);
      accumulator -= DT;
      n++;
    }
    if (n === MAX_STEPS_PER_TICK) accumulator = 0; // can't keep up: drop time rather than spiral
  }
  if (stacker && !stacker.stage) stacker = null;
  const out: FromWorker = { type: 'snapshot', snapshot: sim.snapshot(), warp, effectiveWarp, rails, paused, sceneId, cuts, stacking: stacker?.stage ?? null, warpTo: warpTo && warpAt !== null ? { target: warpTo, at: warpAt } : null };
  if (now - lastPredict >= PREDICT_EVERY) {
    lastPredict = now;
    out.trajectories = sim.predictTrajectories();
  }
  self.postMessage(out);
}, 1000 / 60);
