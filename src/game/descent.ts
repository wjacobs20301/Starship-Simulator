// The player's way down on the hand-flown landings, kept for the results screen's debrief
// (ui/debrief.ts), and what can be told from it beside the autopilot's way down from the same start
// (landings.json: `npm run mission-starts` flies them). Pure logic, no page: tests/descent.test.ts.

import { catchPoint } from '../sim/padCollision';
import type { VehicleSnapshot } from '../sim/simulation';
import type { MissionId, MissionResult, ScoreLine } from './missions';
import made from './landings.json';

/** One moment of it: height and speed (m, m/s), where over the ground (m east and north), engines lit, heat damage 0..1. */
export type DescentSample = [h: number, v: number, e: number, n: number, lit: 0 | 1, heat: number];

/** Where it's aimed: at a tower (which is told from where it ends up), or at a place on the sea. */
export type DescentAim = 'tower' | { lat: number; lon: number };

const MOST = 4000;
const round = (x: number, k: number) => Math.round(x * k) / k;

export class DescentLog {
  samples: DescentSample[] = [];
  private top = -Infinity;

  constructor(private aim: DescentAim) {}

  /** (A sample when something has changed enough to be seen on the graph.) */
  add(v: VehicleSnapshot): void {
    if (v.status !== 'flight') return;
    const t = v.telemetry;
    // (From the highest point on: Super Heavy is still climbing when it separates.)
    if (t.altitude > this.top) {
      this.top = t.altitude;
      this.samples.length = 0;
    }
    const lit = Object.values(v.stageState).some((s) => s!.throttles.some((x) => x > 0.02)) ? 1 : 0;
    const last = this.samples[this.samples.length - 1];
    if (last && lit === last[4] && Math.abs(t.altitude - last[0]) < Math.max(1, last[0] * 0.012) && Math.abs(t.speed - last[1]) < Math.max(0.5, last[1] * 0.012)) return;
    if (this.samples.length >= MOST) return;
    let e = v.pos[0];
    let n = v.pos[1];
    if (this.aim !== 'tower') {
      const perDeg = (6371e3 * Math.PI) / 180;
      e = (((t.lon - this.aim.lon + 540) % 360) - 180) * perDeg * Math.cos((this.aim.lat * Math.PI) / 180);
      n = (t.lat - this.aim.lat) * perDeg;
    }
    this.samples.push([round(t.altitude, 10), round(t.speed, 10), round(e, 10), round(n, 10), lit, round(v.health.heat, 1000)]);
  }

  load(saved: unknown): void {
    const good = (s: unknown): s is DescentSample => Array.isArray(s) && s.length === 6 && s.every((x) => Number.isFinite(x));
    this.samples = Array.isArray(saved) && saved.every(good) ? saved : [];
    this.top = this.samples[0]?.[0] ?? -Infinity;
  }
}

/** A moment of a way down as the graph draws it: `off` is how far from where it should come down, m. */
export interface DescentPoint {
  h: number;
  v: number;
  off: number;
  lit: boolean;
  heat: number;
}

export function descentPoints(samples: readonly DescentSample[], tower: boolean): DescentPoint[] {
  const end = samples[samples.length - 1];
  let [ae, an] = [0, 0];
  if (tower && end) {
    const near = [0, 1].map((p) => catchPoint(p, 0)).sort((a, b) => Math.hypot(a[0] - end[2], a[1] - end[3]) - Math.hypot(b[0] - end[2], b[1] - end[3]));
    [ae, an] = near[0];
  }
  return samples.map(([h, v, e, n, lit, heat]) => ({ h, v, off: Math.hypot(e - ae, n - an), lit: !!lit, heat }));
}

/** The way down at a height: the last time through it. Null above the first point or under the last. */
export function atHeight(p: readonly DescentPoint[], h: number): DescentPoint | null {
  for (let i = p.length - 2; i >= 0; i--) {
    const [a, b] = [p[i], p[i + 1]];
    if (a.h < h || b.h > h) continue;
    const k = a.h === b.h ? 0 : (a.h - h) / (a.h - b.h);
    return { h, v: a.v + (b.v - a.v) * k, off: a.off + (b.off - a.off) * k, lit: a.lit, heat: a.heat };
  }
  return null;
}

/** The height the landing burn began at: the engines' first light under `below`, or null. */
export function burnStart(p: readonly DescentPoint[], below: number): number | null {
  for (let i = 0; i < p.length; i++) if (p[i].lit && p[i].h < below) return p[i].h;
  return null;
}

export const LANDINGS = made as unknown as Partial<Record<MissionId, DescentSample[]>>;

/** Points a result went without, most first; what never came up to be scored is one line of its own. */
export interface Lost {
  label: string;
  points: number;
  about?: ScoreLine['about'];
}
export function pointsLost(lines: readonly ScoreLine[]): Lost[] {
  const lost: Lost[] = lines.filter((l) => l.points < l.max).map((l) => ({ label: l.label, points: l.max - l.points, about: l.about }));
  const never = 1000 - lines.reduce((a, l) => a + l.max, 0);
  if (never > 0) lost.push({ label: 'No landing to score', points: never });
  return lost.sort((a, b) => b.points - a.points);
}

export interface Debrief {
  you: DescentPoint[];
  auto: DescentPoint[];
  /** The top of the landing itself on the graph, m. */
  landingTop: number;
  lost: Lost[];
  /** What to do about it, the most telling first. */
  advice: string[];
  /** The vehicle didn't make it. */
  wrecked: boolean;
}

export const metres = (m: number): string => (m >= 10_000 ? `${Math.round(m / 1000)} km` : m >= 1000 ? `${(m / 1000).toFixed(1)} km` : m >= 10 ? `${Math.round(m)} m` : `${m.toFixed(1)} m`);

export function debriefOf(r: MissionResult): Debrief | null {
  const ref = LANDINGS[r.mission.id];
  if (!ref || !r.descent || r.descent.length < 5) return null;
  const tower = r.mission.id === 'catch';
  const you = descentPoints(r.descent, tower);
  // (The end as it was scored, which the last sample is only near.)
  if (r.end) you.push({ ...you[you.length - 1], v: r.end.speed, off: r.end.off });
  const auto = descentPoints(ref, tower);
  // (Lit before this is some other burn: the boostback.)
  const low = 15e3;
  const autoBurn = burnStart(auto, low) ?? 1000;
  const yourBurn = burnStart(you, low);
  const nice = [500, 1000, 2000, 3000, 4000, 5000, 6000, 8000, 10000, 15000];
  const landingTop = nice.find((x) => x >= Math.max(autoBurn, Math.min(yourBurn ?? 0, autoBurn * 2)) * 1.2) ?? 20000;
  const end = you[you.length - 1];
  const wrecked = r.wrecked === true;
  const advice: string[] = [];

  const heat = end.heat;
  if (r.mission.id === 'landing' && heat > 0.05) {
    // (Where the most of it was done.)
    let worst = { d: 0, h: 0 };
    for (let i = 1; i < you.length; i++) {
      const before = you.slice(0, i).reverse().find((p) => p.h >= you[i].h * 1.1) ?? you[0];
      if (you[i].heat - before.heat > worst.d) worst = { d: you[i].heat - before.heat, h: you[i].h };
    }
    advice.push(`The heat shield took ${Math.round(heat * 100)}% damage, most of it around ${metres(worst.h)}. Keep the belly to the flow all the way down: SAS on ENT holds it there.`);
  }
  // Too fast, too late or too early, only where it came down low enough to tell.
  if (end.h < landingTop) {
    if (yourBurn === null) advice.push(`The engines never lit for the landing. The autopilot lights them at ${metres(autoBurn)}.`);
    else if (yourBurn < autoBurn * 0.85) advice.push(`Your landing burn began at ${metres(yourBurn)}, the autopilot's at ${metres(autoBurn)}. Light the engines higher up.`);
    else if (yourBurn > autoBurn * 1.3) advice.push(`Your landing burn began at ${metres(yourBurn)}, well above the autopilot's ${metres(autoBurn)}. Waiting longer saves propellant for the last few metres.`);
    let worst: { h: number; you: number; by: number } | null = null;
    for (let h = landingTop; h > Math.max(end.h, 20); h *= 0.93) {
      const a = atHeight(you, h);
      const b = atHeight(auto, h);
      if (!a || !b) continue;
      const by = a.v - b.v;
      if (by > Math.max(5, b.v * 0.15) && (!worst || by / (b.v + 20) > worst.by / (worst.you - worst.by + 20))) worst = { h, you: a.v, by };
    }
    if (worst) advice.push(`At ${metres(worst.h)} you were falling at ${Math.round(worst.you)} m/s, ${Math.round(worst.by)} m/s faster than the autopilot.`);
  }
  const miss = r.lines.find((l) => l.about === 'place' && l.max > 0 && l.points < l.max * 0.7);
  if (miss || (wrecked && tower && end.off > 15)) {
    const at = yourBurn !== null ? atHeight(you, yourBurn) : null;
    if (at && at.off > end.off * 0.6 && end.off > 5) advice.push(`Most of the miss was already there when the engines lit (${metres(at.off)} off). Steer toward the target earlier, while there is still speed to steer with.`);
    else advice.push(`You came down ${metres(end.off)} from the ${tower ? 'middle of the arms' : 'marker'}. ${tower ? 'TGT SAS leans toward the arms: let it line up before you sink the last few metres.' : 'Keep an eye on the range in the readout during the burn.'}`);
  }
  if (!advice.length) advice.push('Your way down was close to the autopilot’s all the way.');
  return { you, auto, landingTop, lost: pointsLost(r.lines), advice, wrecked };
}
