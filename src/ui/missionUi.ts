// Live objectives while flying, the results screen, and best scores. (Missions are picked in the
// main menu, gameMenu.ts.)

import { type Announcer, spoken } from './a11y';
import { debriefOf } from '../game/descent';
import { mountDebrief } from './debrief';
import { type MissionDef, type MissionId, type MissionResult, type ObjectiveState } from '../game/missions';

const BEST_KEY = 'starship-sim:best';
const ICON: Record<ObjectiveState, string> = { pending: '○', done: '✓', failed: '✗' };
const SAID: Record<ObjectiveState, string> = { pending: 'to do', done: 'done', failed: 'failed' };
const objectiveHtml = (label: string, state: ObjectiveState) => `<div class="ob ${state}"><i aria-hidden="true">${ICON[state]}</i>${label}${spoken(`: ${SAID[state]}`)}</div>`;

export function loadBest(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(BEST_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}

function saveBest(best: Record<string, number>): void {
  try {
    localStorage.setItem(BEST_KEY, JSON.stringify(best));
  } catch {
    // Storage unavailable (private window): best scores just aren't kept.
  }
}

export class MissionUi {
  private tracker: HTMLElement;
  private results: HTMLElement;
  private best = loadBest();
  private lastTracker = '';
  private lastStates: ObjectiveState[] = [];
  selected: MissionId = 'ift';

  constructor(
    parent: HTMLElement,
    private handlers: { select(id: MissionId): void; retry(): void; menu(): void },
    private announcer?: Announcer,
  ) {
    this.tracker = el('div', 'objectives', 'hud hidden');
    this.results = el('div', 'results', 'hidden');
    this.results.setAttribute('role', 'dialog');
    this.results.setAttribute('aria-label', 'Mission results');
    this.tracker.setAttribute('role', 'region');
    this.tracker.setAttribute('aria-label', 'Objectives');
    // (The objectives go in the left column, under the status lines.)
    (document.querySelector('#hud-left') ?? parent).append(this.tracker);
    parent.append(this.results);
    this.results.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('button')?.dataset.act;
      if (act === 'retry') handlers.retry();
      else if (act === 'menu') handlers.menu();
      else if (act === 'close') this.results.classList.add('hidden');
    });
  }

  select(id: MissionId): void {
    this.selected = id;
    this.handlers.select(id);
  }

  hideResults(): void {
    this.results.classList.add('hidden');
  }

  /** Live objective list while a mission is flying. */
  updateTracker(mission: MissionDef | null, states: ObjectiveState[], score: number): void {
    const show = !!mission && mission.objectives.length > 0;
    this.tracker.classList.toggle('hidden', !show);
    document.body.classList.toggle('mission-on', show);
    if (!show) this.lastStates = [];
    if (!show || !mission) return;
    const html =
      `<div class="ob-title">${mission.title.toUpperCase()}<span>${score}</span></div>` +
      mission.objectives.map((o, i) => objectiveHtml(o.label, states[i])).join('');
    if (html !== this.lastTracker) {
      // (What has changed, said once: an objective done or failed.)
      mission.objectives.forEach((o, i) => {
        if (this.lastStates[i] !== undefined && this.lastStates[i] !== states[i] && states[i] !== 'pending') this.announcer?.say(`Objective ${SAID[states[i]]}: ${o.label}`);
      });
      this.lastStates = [...states];
      this.tracker.innerHTML = html;
      this.lastTracker = html;
    }
  }

  showResults(r: MissionResult): void {
    const prev = this.best[r.mission.id];
    const record = prev === undefined || r.total > prev;
    if (record) {
      this.best[r.mission.id] = r.total;
      saveBest(this.best);
    }
    const objectives = r.mission.objectives
      .map((o, i) => objectiveHtml(o.label, r.states[i]))
      .join('');
    const lines = r.lines.map((l) => `<div class="rs-line"><span>${l.label}</span><b>${l.points}<small> / ${l.max}</small></b></div>`).join('');
    this.results.innerHTML =
      `<div class="rs-card"><div class="rs-cols"><div class="rs-main">` +
      `<div class="rs-title">${r.mission.title.toUpperCase()} · ${r.states.every((s) => s === 'done') ? 'MISSION COMPLETE' : 'MISSION OVER'}</div>` +
      `<div class="rs-grade g-${r.grade}">${spoken('Grade ')}${r.grade}</div>` +
      `<div class="rs-total">${r.total}<span> / 1000</span>${record ? '<em>new best</em>' : `<em>best ${prev}</em>`}</div>` +
      `<div class="rs-obj">${objectives}</div><div class="rs-lines">${lines}</div></div></div>` +
      `<div class="rs-buttons"><button data-act="retry">Retry</button><button data-act="menu">Main menu</button><button data-act="close">Keep watching</button></div>` +
      `</div>`;
    const debrief = debriefOf(r);
    const card = this.results.querySelector<HTMLElement>('.rs-card')!;
    card.classList.toggle('wide', !!debrief);
    if (debrief) mountDebrief(card.querySelector<HTMLElement>('.rs-cols')!, debrief);
    this.results.classList.remove('hidden');
    this.announcer?.say(`${r.mission.title}: grade ${r.grade}, ${r.total} out of 1000`);
  }
}

function el(tag: string, id: string, cls: string): HTMLElement {
  const e = document.createElement(tag);
  e.id = id;
  e.className = cls;
  return e;
}
