// Playing with less motion, and with a screen reader.
//
// Reduced motion: the menus and panels come and go without sliding, the camera doesn't shake with the
// engines or circle behind the menu, and lightning lights the clouds without flashing over the whole
// screen. It follows the system's own setting unless the player says otherwise (Settings).
//
// Screen readers: the flight's display changes many times a second, which read out would be noise, so
// it's left out, and what happens (the flight log, the objectives, warnings) is said instead, by
// Announcer. The menus' switches and choices, drawn as plain buttons, say what they are and how they
// stand (describeControls).

import { onSettingsChange, settings } from '../settings';

const query = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

export function reducedMotion(): boolean {
  return settings.motion === 'reduced' || (settings.motion === 'system' && !!query?.matches);
}

/** Keeps the page's style in step with it (body.reduce-motion). Once, at load. */
export function installReducedMotion(): void {
  const apply = () => document.body.classList.toggle('reduce-motion', reducedMotion());
  onSettingsChange(apply);
  query?.addEventListener('change', apply);
}

/** A line only a screen reader has. */
export const spoken = (text: string): string => `<span class="sr-only">${text}</span>`;

/** Says things to a screen reader, one after another, each once. */
export class Announcer {
  private line: HTMLElement;
  private last = '';
  private waiting: string[] = [];
  private timer = 0;

  constructor(parent: HTMLElement) {
    this.line = document.createElement('div');
    this.line.id = 'announcer';
    this.line.className = 'sr-only';
    this.line.setAttribute('role', 'log');
    this.line.setAttribute('aria-live', 'polite');
    this.line.setAttribute('aria-label', 'What is happening in the flight');
    parent.append(this.line);
  }

  /** (The same thing twice running is said once: a warning that stays up.) */
  say(text: string): void {
    const t = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t === this.last) return;
    this.last = t;
    this.waiting.push(t);
    // (A handful in one go: a burst of events is read in order.)
    this.timer ||= window.setTimeout(() => {
      this.timer = 0;
      for (const w of this.waiting.splice(0)) {
        const p = document.createElement('p');
        p.textContent = w;
        this.line.append(p);
      }
      while (this.line.childElementCount > 20) this.line.firstElementChild!.remove();
    }, 150);
  }

  clear(): void {
    this.waiting = [];
    this.last = '';
    this.line.replaceChildren();
  }
}

/**
 * A menu page's controls, told to a screen reader: the on / off switches by their row's words, the
 * rows of choices as groups with the one chosen pressed, the sliders and boxes by their label.
 */
export function describeControls(page: HTMLElement): void {
  const words = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const labelOf = (el: Element): string => {
    const own = el.closest('.mn-row')?.querySelector(':scope > span');
    if (own && !own.contains(el)) {
      // (Its name, without the hint under it.)
      const c = own.cloneNode(true) as HTMLElement;
      c.querySelectorAll('small, kbd').forEach((x) => x.remove());
      return words(c);
    }
    return words(el.parentElement?.querySelector(':scope > .mn-label'));
  };
  page.querySelectorAll<HTMLElement>('.mn-toggle').forEach((b) => {
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-checked', String(b.classList.contains('on')));
    b.setAttribute('aria-label', labelOf(b));
  });
  page.querySelectorAll<HTMLElement>('.mn-seg, .mn-wx-grid').forEach((g) => {
    g.setAttribute('role', 'group');
    g.setAttribute('aria-label', labelOf(g));
    g.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.classList.contains('on'))));
  });
  page.querySelectorAll<HTMLInputElement>('input:not([aria-label])').forEach((i) => {
    const label = labelOf(i) || i.placeholder;
    if (label) i.setAttribute('aria-label', label);
  });
  page.querySelectorAll<HTMLElement>('.mn-card').forEach((c) => c.setAttribute('aria-pressed', String(c.classList.contains('on'))));
  page.querySelectorAll<HTMLElement>('[data-rebind]').forEach((b) => {
    b.setAttribute('aria-label', `${words(b.parentElement?.querySelector(':scope > span'))}: ${words(b)}. Change this key`);
  });
  page.querySelectorAll('.mn-title').forEach((t) => {
    t.setAttribute('role', 'heading');
    t.setAttribute('aria-level', '2');
  });
  page.querySelectorAll('.mn-keys-note').forEach((n) => n.setAttribute('role', 'status'));
}
