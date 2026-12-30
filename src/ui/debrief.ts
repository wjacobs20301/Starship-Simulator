// The debrief beside a hand-flown landing's score: the player's way down against the autopilot's from
// the same start. Two graphs share the height: how fast, and how far from the target. Pointing at a
// height (or the arrow keys on a graph) reads both off there; the same numbers are in a table under it.
// What to draw is worked out in game/descent.ts.

import { type Debrief, type DescentPoint, atHeight, metres } from '../game/descent';

// (Told apart by the colour-blind too, on this background.)
const YOU = '#3987e5';
const AUTO = '#d95926';
const NS = 'http://www.w3.org/2000/svg';
const H = 250;
const PAD = { l: 46, r: 12, t: 24, b: 24 };

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const shape = (parent: Element, tag: string, attrs: Record<string, string | number>, text = ''): SVGElement => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (text) e.textContent = text;
  parent.append(e);
  return e;
};

/** Round steps up an axis that reaches `most`: about `n` of them. */
export function ticks(most: number, n: number): number[] {
  const raw = most / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let x = 0; x <= most * 1.0001; x += step) out.push(Math.round(x / step) * step);
  return out;
}

const speedText = (v: number) => (v < 20 ? v.toFixed(1) : String(Math.round(v)));

interface Measure {
  name: string;
  of(p: DescentPoint): number;
  /** The number on the axis, and in full. */
  tick(x: number, most: number): string;
  text(x: number): string;
  about: 'speed' | 'place';
}
const MEASURES: Measure[] = [
  { name: 'Speed at each height, m/s', of: (p) => p.v, tick: (x) => x.toLocaleString('en-US'), text: (x) => `${speedText(x)} m/s`, about: 'speed' },
  { name: 'Distance from the target', of: (p) => p.off, tick: (x, most) => (!x ? '0' : most > 3000 ? `${(+(x / 1000).toFixed(1)).toLocaleString('en-US')} km` : `${x.toLocaleString('en-US')} m`), text: metres, about: 'place' },
];

export function mountDebrief(parent: HTMLElement, d: Debrief): void {
  const root = node('section', 'db');
  root.setAttribute('aria-label', 'Debrief: your way down against the autopilot’s');
  const head = node('div', 'db-head');
  head.append(node('div', 'db-title', 'You against the autopilot'));
  const range = node('div', 'db-range');
  range.setAttribute('role', 'group');
  range.setAttribute('aria-label', 'How much to show');
  head.append(range);
  const key = node('div', 'db-key');
  for (const [name, colour] of [['You', YOU], ['Autopilot', AUTO]]) {
    const k = node('span');
    const i = node('i');
    i.style.background = colour;
    k.append(i, name);
    key.append(k);
  }
  const plots = node('div', 'db-plots');
  const read = node('div', 'db-read');
  const advice = node('ul', 'db-advice');
  for (const a of d.advice) advice.append(node('li', '', a));
  const table = node('details');
  root.append(head, key, plots, read, advice, table);
  parent.append(root);

  const whole = Math.max(d.you[0].h, d.auto[0].h);
  // (Lost before the landing: there's only the whole way down to look at.)
  const reached = d.you[d.you.length - 1].h < d.landingTop;
  let top = reached ? d.landingTop : whole;
  const RANGES: [string, number][] = [['Landing', d.landingTop], ['Whole descent', whole]];
  const buttons = RANGES.map(([name, h]) => {
    const b = node('button', '', name);
    b.disabled = h === d.landingTop && !reached;
    b.addEventListener('click', () => {
      top = h;
      draw();
    });
    range.append(b);
    return b;
  });

  let crosses: ((h: number) => void)[] = [];
  let at = 0;
  const readAt = (h: number): void => {
    at = Math.min(top, Math.max(0, h));
    crosses.forEach((c) => c(at));
    const [y, a] = [atHeight(d.you, at), atHeight(d.auto, at)];
    read.replaceChildren();
    const row = (name: string, p: DescentPoint | null) => {
      const line = node('div');
      line.append(`${name}: `);
      if (p) line.append(node('b', '', `${speedText(p.v)} m/s`), ', ', node('b', '', metres(p.off)), ` from the target${p.lit ? ', engines lit' : ''}`);
      else line.append('not at this height');
      return line;
    };
    read.append(row(`At ${metres(at)}, you`, y), row('The autopilot', a));
  };

  const draw = (): void => {
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(RANGES[i][1] === top)));
    plots.replaceChildren();
    crosses = [];
    read.textContent = 'Point at a graph to compare the two at a height.';
    for (const m of MEASURES) plot(m);
    // The same, in numbers.
    const t = node('table');
    const hr = t.createTHead().insertRow();
    for (const x of ['Height', 'Your speed', 'Autopilot', 'You, off target', 'Autopilot']) {
      const th = node('th', '', x);
      th.scope = 'col';
      hr.append(th);
    }
    const body = t.createTBody();
    for (const h of ticks(top, 8).reverse()) {
      const [y, a] = [atHeight(d.you, h), atHeight(d.auto, h)];
      if (!y && !a) continue;
      const tr = body.insertRow();
      for (const x of [metres(h), y ? `${speedText(y.v)} m/s` : '–', a ? `${speedText(a.v)} m/s` : '–', y ? metres(y.off) : '–', a ? metres(a.off) : '–']) tr.insertCell().textContent = x;
    }
    table.replaceChildren(node('summary', '', 'The numbers in a table'), t);
  };

  const plot = (m: Measure): void => {
    const svg = document.createElementNS(NS, 'svg');
    plots.append(svg);
    // (Drawn at its own size, so the text is the page's size.)
    const W = Math.max(200, svg.clientWidth || 300);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('tabindex', '0');
    const you = d.you.filter((p) => p.h <= top * 1.02);
    const auto = d.auto.filter((p) => p.h <= top * 1.02);
    const last = d.you[d.you.length - 1];
    svg.setAttribute('aria-label', `${m.name} against height. At the end you: ${m.text(m.of(last))}. The arrow keys move through the heights.`);
    const most = Math.max(...you.map(m.of), ...auto.map(m.of), 1) * 1.05;
    const x = (v: number) => PAD.l + (v / most) * (W - PAD.l - PAD.r);
    const y = (h: number) => H - PAD.b - (Math.min(h, top) / top) * (H - PAD.t - PAD.b);
    for (const h of ticks(top, 5)) {
      shape(svg, 'line', { class: 'grid', x1: PAD.l, x2: W - PAD.r, y1: y(h), y2: y(h) });
      shape(svg, 'text', { x: PAD.l - 6, y: y(h) + 4, 'text-anchor': 'end' }, !h ? '0' : top >= 3000 ? `${+(h / 1000).toFixed(1)} km` : `${h} m`);
    }
    const steps = ticks(most, W < 280 ? 2 : W < 360 ? 3 : 4);
    for (const v of steps) shape(svg, 'text', { x: x(v), y: H - PAD.b + 16, 'text-anchor': x(v) > W - PAD.r - 22 ? 'end' : 'middle' }, m.tick(v, most));
    shape(svg, 'text', { class: 'name', x: PAD.l, y: 12 }, m.name);
    for (const [pts, colour] of [[auto, AUTO], [you, YOU]] as const) {
      if (pts.length > 1) shape(svg, 'path', { class: 'line', stroke: colour, d: pts.map((p, i) => `${i ? 'L' : 'M'}${x(m.of(p)).toFixed(1)} ${y(p.h).toFixed(1)}`).join('') });
    }
    // Where it ended, and the points that cost.
    if (last.h <= top) {
      const cost = d.lost.filter((l) => l.about === m.about).reduce((a, l) => a + l.points, 0);
      const [cx, cy] = [x(m.of(last)), y(last.h)];
      shape(svg, 'circle', { class: 'dot', cx, cy, r: 5, fill: YOU });
      // (In the corner under the lines, which run in to the end from up and to the right.)
      const text = `${d.wrecked ? 'Lost at' : 'At the end'} ${m.text(m.of(last))}${cost ? ` · −${cost} points` : ''}`;
      shape(svg, 'text', { class: 'note', x: W - PAD.r, y: H - PAD.b - 8, 'text-anchor': 'end' }, text);
    }
    const cross = shape(svg, 'line', { class: 'cross', x1: PAD.l, x2: W - PAD.r, y1: 0, y2: 0, visibility: 'hidden' });
    const dots = [AUTO, YOU].map((fill) => shape(svg, 'circle', { class: 'dot', r: 4, fill, visibility: 'hidden' }));
    crosses.push((h) => {
      cross.setAttribute('visibility', 'visible');
      cross.setAttribute('y1', String(y(h)));
      cross.setAttribute('y2', String(y(h)));
      [d.auto, d.you].forEach((pts, i) => {
        const p = atHeight(pts, h);
        dots[i].setAttribute('visibility', p ? 'visible' : 'hidden');
        if (p) {
          dots[i].setAttribute('cx', String(x(m.of(p))));
          dots[i].setAttribute('cy', String(y(h)));
        }
      });
    });
    const heightAt = (e: PointerEvent) => {
      const b = svg.getBoundingClientRect();
      return ((H - PAD.b - ((e.clientY - b.top) / b.height) * H) / (H - PAD.t - PAD.b)) * top;
    };
    svg.addEventListener('pointermove', (e) => readAt(heightAt(e)));
    svg.addEventListener('pointerdown', (e) => readAt(heightAt(e)));
    svg.addEventListener('focus', () => svg.matches(':focus-visible') && readAt(at || top / 2));
    svg.addEventListener('keydown', (e) => {
      const by = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
      if (!by) return;
      // (Not the tower's arms.)
      e.preventDefault();
      e.stopPropagation();
      readAt(at + (by * top) / 40);
    });
  };
  draw();
}
